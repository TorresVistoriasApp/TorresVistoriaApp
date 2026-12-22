-- Up Migration
--
-- P1.6.8 — manutenção do armazenamento de fotos (limpeza e recuperação). Ver docs/backend-business-data.md
-- ("Limpeza do armazenamento de fotos") e docs/backend-database-roles.md (torres_maintenance).
--
-- Reaproveita o ciclo de vida da P1.6.7 (sem segunda fila): a sobra a limpar continua sendo a linha com
-- purged_at NULL e (stored_at NULL ou deleted_at preenchido), já coberta por inspection_photos_cleanup_idx.
-- Esta migration acrescenta só:
-- - controle de nova tentativa na própria linha: purge_attempts (só cresce), purge_next_at (próxima tentativa
--   ou fim da reserva da execução em andamento) e purge_failure (código da última falha, sem texto livre);
-- - descarte de ENVIO PENDENTE abandonado sem autor (deleted_by_account_id NULL): quem descarta é a rotina,
--   não uma pessoa. Foto armazenada continua exigindo autor na exclusão;
-- - o papel técnico torres_maintenance (grupo NOLOGIN, provisionado FORA das migrations, como torres_runtime),
--   com o mínimo: ler as colunas de controle das fotos e os ids das empresas, e marcar descarte/remoção/falha.
--   Sem INSERT, sem DELETE, sem acesso a vistorias, contas ou sessões. RLS ENABLE + FORCE continua valendo: a
--   rotina trabalha empresa por empresa, com o contexto app.tenant_id da transação.
--
-- Pré-requisito: torres_maintenance precisa existir ANTES desta migration, NOLOGIN, sem atributos
-- administrativos e sem ser membro de outro papel. Senão a migration falha sem alterar nada.

DO $$
DECLARE
  maintenance_role pg_catalog.pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO maintenance_role FROM pg_catalog.pg_roles WHERE rolname = 'torres_maintenance';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'P1.6.8: o papel torres_maintenance não existe. Provisione-o antes das migrations (docs/backend-database-roles.md). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
  IF maintenance_role.rolcanlogin OR maintenance_role.rolsuper OR maintenance_role.rolbypassrls OR maintenance_role.rolcreatedb
     OR maintenance_role.rolcreaterole OR maintenance_role.rolreplication THEN
    RAISE EXCEPTION 'P1.6.8: torres_maintenance precisa ser NOLOGIN e sem atributos administrativos. Nada foi alterado.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = maintenance_role.oid) THEN
    RAISE EXCEPTION 'P1.6.8: torres_maintenance não pode ser membro de outro papel. Nada foi alterado.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
END
$$;

ALTER TABLE vistoria.inspection_photos
  ADD COLUMN purge_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN purge_next_at  timestamptz,
  ADD COLUMN purge_failure  text;

ALTER TABLE vistoria.inspection_photos
  ADD CONSTRAINT inspection_photos_purge_attempts_check CHECK (purge_attempts BETWEEN 0 AND 1000),
  ADD CONSTRAINT inspection_photos_purge_failure_check CHECK (
    purge_failure IS NULL OR purge_failure IN ('unavailable', 'rejected', 'integrity', 'unexpected', 'invalid_key')
  ),
  -- Controle de limpeza só existe em linha que é (ou foi) sobra: nunca numa foto armazenada e vigente.
  ADD CONSTRAINT inspection_photos_purge_control_check CHECK (
    (purge_attempts = 0 AND purge_next_at IS NULL AND purge_failure IS NULL) OR stored_at IS NULL OR deleted_at IS NOT NULL
  ),
  DROP CONSTRAINT inspection_photos_deleted_pair_check,
  -- Autor só com exclusão; exclusão sem autor só de envio pendente (descarte pela rotina).
  ADD CONSTRAINT inspection_photos_deleted_by_check CHECK (deleted_by_account_id IS NULL OR deleted_at IS NOT NULL),
  ADD CONSTRAINT inspection_photos_deleted_author_check CHECK (deleted_at IS NULL OR deleted_by_account_id IS NOT NULL OR stored_at IS NULL);

-- Mesmo gatilho da P1.6.7, com as colunas de controle: mudam só antes da remoção do arquivo, as tentativas
-- nunca diminuem, e uma atualização que não muda nada continua recusada.
CREATE OR REPLACE FUNCTION vistoria.inspection_photos_before_write() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  inspection_status text;
  inspection_deleted boolean;
  needs_draft boolean := false;
  control_changed boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.stored_at IS NOT NULL OR NEW.deleted_at IS NOT NULL OR NEW.deleted_by_account_id IS NOT NULL OR NEW.purged_at IS NOT NULL THEN
      RAISE EXCEPTION 'Foto nasce pendente (sem armazenamento, exclusão ou remoção).' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.purge_attempts <> 0 OR NEW.purge_next_at IS NOT NULL OR NEW.purge_failure IS NOT NULL THEN
      RAISE EXCEPTION 'Foto nasce sem controle de limpeza.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := now();
    needs_draft := true;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.inspection_id IS DISTINCT FROM OLD.inspection_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.object_key IS DISTINCT FROM OLD.object_key
       OR NEW.mime_type IS DISTINCT FROM OLD.mime_type
       OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
       OR NEW.width IS DISTINCT FROM OLD.width
       OR NEW.height IS DISTINCT FROM OLD.height
       OR NEW.sha256 IS DISTINCT FROM OLD.sha256
       OR NEW.created_by_account_id IS DISTINCT FROM OLD.created_by_account_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Identificação e conteúdo da foto são imutáveis.' USING ERRCODE = 'check_violation';
    END IF;
    -- Marcos só para frente: uma vez definidos, não mudam nem voltam a NULL.
    IF (OLD.stored_at IS NOT NULL AND NEW.stored_at IS DISTINCT FROM OLD.stored_at)
       OR (OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS DISTINCT FROM OLD.deleted_at OR NEW.deleted_by_account_id IS DISTINCT FROM OLD.deleted_by_account_id))
       OR (OLD.purged_at IS NOT NULL AND NEW.purged_at IS DISTINCT FROM OLD.purged_at) THEN
      RAISE EXCEPTION 'Marcos da foto não podem ser alterados.' USING ERRCODE = 'check_violation';
    END IF;
    -- Controle de limpeza (P1.6.8): só antes da remoção do arquivo; tentativas nunca diminuem.
    IF NEW.purge_attempts IS DISTINCT FROM OLD.purge_attempts
       OR NEW.purge_next_at IS DISTINCT FROM OLD.purge_next_at
       OR NEW.purge_failure IS DISTINCT FROM OLD.purge_failure THEN
      IF OLD.purged_at IS NOT NULL THEN
        RAISE EXCEPTION 'Controle de limpeza de foto já removida não muda.' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.purge_attempts < OLD.purge_attempts THEN
        RAISE EXCEPTION 'Tentativas de limpeza não diminuem.' USING ERRCODE = 'check_violation';
      END IF;
      control_changed := true;
    END IF;
    IF NEW.stored_at IS NOT DISTINCT FROM OLD.stored_at
       AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at
       AND NEW.purged_at IS NOT DISTINCT FROM OLD.purged_at
       AND NOT control_changed THEN
      RAISE EXCEPTION 'Atualização sem alteração.' USING ERRCODE = 'check_violation';
    END IF;
    -- Confirmar o envio: só de foto pendente e não excluída, em rascunho.
    IF OLD.stored_at IS NULL AND NEW.stored_at IS NOT NULL THEN
      IF OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NOT NULL THEN
        RAISE EXCEPTION 'Foto excluída não pode ser confirmada.' USING ERRCODE = 'check_violation';
      END IF;
      NEW.stored_at := now();
      needs_draft := true;
    END IF;
    -- Excluir: foto armazenada só em rascunho; envio pendente (descarte) em qualquer estado.
    IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
      NEW.deleted_at := now();
      IF OLD.stored_at IS NOT NULL THEN
        needs_draft := true;
      END IF;
    END IF;
    IF OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL THEN
      NEW.purged_at := now();
    END IF;
  END IF;

  IF needs_draft THEN
    SELECT i.status, i.deleted_at IS NOT NULL
      INTO inspection_status, inspection_deleted
      FROM vistoria.inspections i
     WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.inspection_id;
    IF NOT FOUND OR inspection_deleted OR inspection_status IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION 'Só rascunho (DRAFT) recebe, confirma ou exclui fotos.' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

COMMENT ON COLUMN vistoria.inspection_photos.purge_attempts IS
  'Tentativas de remover o arquivo que falharam (P1.6.8). Só cresce; a rotina desiste ao atingir o limite configurado.';
COMMENT ON COLUMN vistoria.inspection_photos.purge_next_at IS
  'Próxima tentativa de remoção do arquivo (intervalo progressivo) ou fim da reserva da execução em andamento.';
COMMENT ON COLUMN vistoria.inspection_photos.purge_failure IS
  'Código da última falha de remoção (unavailable, rejected, integrity, unexpected, invalid_key). Nunca texto livre.';

-- Papel técnico da limpeza: só o necessário. RLS e gatilhos continuam valendo.
GRANT USAGE ON SCHEMA tenancy, vistoria TO torres_maintenance;
GRANT SELECT (id) ON tenancy.tenants TO torres_maintenance;
GRANT SELECT (id, tenant_id, inspection_id, object_key, created_at, stored_at, deleted_at, purged_at, purge_attempts, purge_next_at, purge_failure) ON vistoria.inspection_photos TO torres_maintenance;
GRANT UPDATE (deleted_at, purged_at, purge_attempts, purge_next_at, purge_failure) ON vistoria.inspection_photos TO torres_maintenance;

-- Down Migration
--
-- Recusa se a limpeza já deixou marcas (tentativas, falhas, reservas ou descartes sem autor): voltar ao modelo
-- anterior apagaria esse histórico ou violaria a regra de autor. NO FORCE só para a verificação (o dono não
-- veria as linhas sem contexto de empresa); FORCE é restaurado logo depois.

ALTER TABLE vistoria.inspection_photos NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM vistoria.inspection_photos
     WHERE purge_attempts <> 0 OR purge_next_at IS NOT NULL OR purge_failure IS NOT NULL
        OR (deleted_at IS NOT NULL AND deleted_by_account_id IS NULL)
  ) THEN
    RAISE EXCEPTION 'Rollback de add-vistoria-photo-maintenance interrompido: a limpeza de fotos já registrou tentativas ou descartes. Decisão manual necessária; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

ALTER TABLE vistoria.inspection_photos FORCE ROW LEVEL SECURITY;

REVOKE UPDATE (deleted_at, purged_at, purge_attempts, purge_next_at, purge_failure) ON vistoria.inspection_photos FROM torres_maintenance;
REVOKE SELECT (id, tenant_id, inspection_id, object_key, created_at, stored_at, deleted_at, purged_at, purge_attempts, purge_next_at, purge_failure) ON vistoria.inspection_photos FROM torres_maintenance;
REVOKE SELECT (id) ON tenancy.tenants FROM torres_maintenance;
REVOKE USAGE ON SCHEMA tenancy, vistoria FROM torres_maintenance;

CREATE OR REPLACE FUNCTION vistoria.inspection_photos_before_write() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  inspection_status text;
  inspection_deleted boolean;
  needs_draft boolean := false;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.stored_at IS NOT NULL OR NEW.deleted_at IS NOT NULL OR NEW.deleted_by_account_id IS NOT NULL OR NEW.purged_at IS NOT NULL THEN
      RAISE EXCEPTION 'Foto nasce pendente (sem armazenamento, exclusão ou remoção).' USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := now();
    needs_draft := true;
  ELSE
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.inspection_id IS DISTINCT FROM OLD.inspection_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.object_key IS DISTINCT FROM OLD.object_key
       OR NEW.mime_type IS DISTINCT FROM OLD.mime_type
       OR NEW.size_bytes IS DISTINCT FROM OLD.size_bytes
       OR NEW.width IS DISTINCT FROM OLD.width
       OR NEW.height IS DISTINCT FROM OLD.height
       OR NEW.sha256 IS DISTINCT FROM OLD.sha256
       OR NEW.created_by_account_id IS DISTINCT FROM OLD.created_by_account_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Identificação e conteúdo da foto são imutáveis.' USING ERRCODE = 'check_violation';
    END IF;
    IF (OLD.stored_at IS NOT NULL AND NEW.stored_at IS DISTINCT FROM OLD.stored_at)
       OR (OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS DISTINCT FROM OLD.deleted_at OR NEW.deleted_by_account_id IS DISTINCT FROM OLD.deleted_by_account_id))
       OR (OLD.purged_at IS NOT NULL AND NEW.purged_at IS DISTINCT FROM OLD.purged_at) THEN
      RAISE EXCEPTION 'Marcos da foto não podem ser alterados.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.stored_at IS NOT DISTINCT FROM OLD.stored_at
       AND NEW.deleted_at IS NOT DISTINCT FROM OLD.deleted_at
       AND NEW.purged_at IS NOT DISTINCT FROM OLD.purged_at THEN
      RAISE EXCEPTION 'Atualização sem alteração.' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.stored_at IS NULL AND NEW.stored_at IS NOT NULL THEN
      IF OLD.deleted_at IS NOT NULL OR NEW.deleted_at IS NOT NULL THEN
        RAISE EXCEPTION 'Foto excluída não pode ser confirmada.' USING ERRCODE = 'check_violation';
      END IF;
      NEW.stored_at := now();
      needs_draft := true;
    END IF;
    IF OLD.deleted_at IS NULL AND NEW.deleted_at IS NOT NULL THEN
      NEW.deleted_at := now();
      IF OLD.stored_at IS NOT NULL THEN
        needs_draft := true;
      END IF;
    END IF;
    IF OLD.purged_at IS NULL AND NEW.purged_at IS NOT NULL THEN
      NEW.purged_at := now();
    END IF;
  END IF;

  IF needs_draft THEN
    SELECT i.status, i.deleted_at IS NOT NULL
      INTO inspection_status, inspection_deleted
      FROM vistoria.inspections i
     WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.inspection_id;
    IF NOT FOUND OR inspection_deleted OR inspection_status IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION 'Só rascunho (DRAFT) recebe, confirma ou exclui fotos.' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE vistoria.inspection_photos
  DROP CONSTRAINT inspection_photos_deleted_author_check,
  DROP CONSTRAINT inspection_photos_deleted_by_check,
  ADD CONSTRAINT inspection_photos_deleted_pair_check CHECK ((deleted_at IS NULL) = (deleted_by_account_id IS NULL)),
  DROP CONSTRAINT inspection_photos_purge_control_check,
  DROP CONSTRAINT inspection_photos_purge_failure_check,
  DROP CONSTRAINT inspection_photos_purge_attempts_check;

ALTER TABLE vistoria.inspection_photos
  DROP COLUMN purge_failure,
  DROP COLUMN purge_next_at,
  DROP COLUMN purge_attempts;
