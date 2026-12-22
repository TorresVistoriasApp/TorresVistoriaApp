-- Up Migration
--
-- P1.6.7 — fotos da vistoria (metadados). Os arquivos ficam no Cloudflare R2, em bucket PRIVADO; aqui fica o
-- registro de cada um. Ver docs/backend-business-data.md ("Fotos da vistoria").
--
-- Decisões:
-- - Uma linha por foto, ligada à vistoria da MESMA empresa (FK composta). Categoria do catálogo oficial, conferida
--   pela API (server/src/modules/vistoria/photos/photo-catalog.ts); aqui só o formato.
-- - Chave do objeto DETERMINADA pelos identificadores: tenants/<empresa>/inspections/<vistoria>/photos/<foto>, com
--   o id da foto aleatório (gerado pela API). Uma linha nunca aponta para arquivo de outra empresa ou vistoria.
-- - Ciclo de vida, só para frente e com o relógio do banco:
--     criada (stored_at NULL: envio em andamento) → armazenada (stored_at) → excluída (deleted_at + quem)
--     → removida do armazenamento (purged_at).
--   O registro é gravado ANTES do arquivo: todo objeto do bucket tem linha, e a limpeza encontra o que sobrou
--   (pendentes antigos e excluídas sem purged_at) pelo índice parcial abaixo.
-- - Só rascunho (DRAFT, não excluído) recebe foto, confirma o envio ou exclui foto armazenada: conferido pela API,
--   com a vistoria bloqueada, e também aqui. Descartar um envio que falhou e marcar a remoção do arquivo valem em
--   qualquer estado (são limpeza).
-- - Identidade e conteúdo imutáveis; sem exclusão física (gatilho e nenhuma política de DELETE); TRUNCATE recusado.
-- - RLS ENABLE + FORCE, políticas por comando, pela empresa do contexto da transação.

CREATE TABLE vistoria.inspection_photos (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid        NOT NULL,
  inspection_id         uuid        NOT NULL,
  category              text        NOT NULL,
  object_key            text        NOT NULL,
  mime_type             text        NOT NULL,
  size_bytes            integer     NOT NULL,
  width                 integer     NOT NULL,
  height                integer     NOT NULL,
  sha256                text        NOT NULL,
  created_by_account_id uuid        NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  stored_at             timestamptz,
  deleted_at            timestamptz,
  deleted_by_account_id uuid,
  purged_at             timestamptz,

  CONSTRAINT inspection_photos_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT inspection_photos_object_key_key UNIQUE (object_key),
  -- Vistoria da MESMA empresa.
  CONSTRAINT inspection_photos_inspection_fkey
    FOREIGN KEY (tenant_id, inspection_id) REFERENCES vistoria.inspections (tenant_id, id) ON DELETE RESTRICT,
  -- Contas com vínculo na MESMA empresa.
  CONSTRAINT inspection_photos_created_by_membership_fkey
    FOREIGN KEY (created_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT inspection_photos_deleted_by_membership_fkey
    FOREIGN KEY (deleted_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,

  CONSTRAINT inspection_photos_object_key_check CHECK (
    object_key = 'tenants/' || tenant_id::text || '/inspections/' || inspection_id::text || '/photos/' || id::text
  ),
  CONSTRAINT inspection_photos_category_check CHECK (category ~ '^[A-Z0-9_]{1,40}$'),
  CONSTRAINT inspection_photos_mime_type_check CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  -- Até 2 MiB, o mesmo limite da API e do frontend.
  CONSTRAINT inspection_photos_size_check CHECK (size_bytes BETWEEN 1 AND 2097152),
  CONSTRAINT inspection_photos_dimensions_check CHECK (width BETWEEN 1 AND 8192 AND height BETWEEN 1 AND 8192),
  CONSTRAINT inspection_photos_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  CONSTRAINT inspection_photos_deleted_pair_check CHECK ((deleted_at IS NULL) = (deleted_by_account_id IS NULL)),
  CONSTRAINT inspection_photos_purged_check CHECK (purged_at IS NULL OR deleted_at IS NOT NULL),
  CONSTRAINT inspection_photos_order_check CHECK (
    (stored_at IS NULL OR stored_at >= created_at)
    AND (deleted_at IS NULL OR deleted_at >= created_at)
    AND (purged_at IS NULL OR purged_at >= deleted_at)
  )
);

-- Fotos vigentes de uma vistoria (listagem, contagem por categoria).
CREATE INDEX inspection_photos_inspection_idx
  ON vistoria.inspection_photos (tenant_id, inspection_id, category) WHERE deleted_at IS NULL;
-- Arquivos que podem ter sobrado no armazenamento: envio sem confirmação ou excluída sem remoção do arquivo.
CREATE INDEX inspection_photos_cleanup_idx
  ON vistoria.inspection_photos (tenant_id, created_at) WHERE purged_at IS NULL AND (stored_at IS NULL OR deleted_at IS NOT NULL);

-- ---------------------------------------------------------------------------
-- Integridade: ciclo de vida só para frente, identidade e conteúdo imutáveis, rascunho
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER: a leitura da vistoria passa pela RLS da empresa do contexto.
CREATE FUNCTION vistoria.inspection_photos_before_write() RETURNS trigger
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
    -- Marcos só para frente: uma vez definidos, não mudam nem voltam a NULL.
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

CREATE TRIGGER inspection_photos_before_write
  BEFORE INSERT OR UPDATE ON vistoria.inspection_photos
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_photos_before_write();

CREATE FUNCTION vistoria.inspection_photos_reject_delete() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Exclusão física de foto não é permitida: use deleted_at.' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER inspection_photos_before_delete
  BEFORE DELETE ON vistoria.inspection_photos
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_photos_reject_delete();
CREATE TRIGGER inspection_photos_before_truncate
  BEFORE TRUNCATE ON vistoria.inspection_photos
  FOR EACH STATEMENT EXECUTE FUNCTION vistoria.reject_truncate();

-- ---------------------------------------------------------------------------
-- RLS: políticas por comando (sem DELETE)
-- ---------------------------------------------------------------------------
ALTER TABLE vistoria.inspection_photos ENABLE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_photos FORCE ROW LEVEL SECURITY;
CREATE POLICY inspection_photos_tenant_select ON vistoria.inspection_photos
  FOR SELECT
  USING (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_photos_tenant_insert ON vistoria.inspection_photos
  FOR INSERT
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_photos_tenant_update ON vistoria.inspection_photos
  FOR UPDATE
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

COMMENT ON TABLE vistoria.inspection_photos IS
  'Metadados das fotos da vistoria; arquivos no R2 privado, chave determinada por empresa, vistoria e foto. Ciclo de vida só para frente (pendente, armazenada, excluída, removida); sem exclusão física.';

-- Papel de execução da API: lê, registra e marca fotos. RLS e gatilhos continuam valendo.
GRANT SELECT, INSERT, UPDATE ON vistoria.inspection_photos TO torres_runtime;

-- Down Migration
--
-- Recusa se houver fotos registradas (não apaga dados de empresa em silêncio, e os arquivos do R2 ficariam sem
-- registro). NO FORCE só para a verificação (o dono não veria as linhas sem contexto de empresa).

ALTER TABLE vistoria.inspection_photos NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vistoria.inspection_photos) THEN
    RAISE EXCEPTION 'Rollback de create-vistoria-inspection-photos interrompido: existem fotos registradas. Decisão manual necessária; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

REVOKE SELECT, INSERT, UPDATE ON vistoria.inspection_photos FROM torres_runtime;
DROP POLICY inspection_photos_tenant_update ON vistoria.inspection_photos;
DROP POLICY inspection_photos_tenant_insert ON vistoria.inspection_photos;
DROP POLICY inspection_photos_tenant_select ON vistoria.inspection_photos;
DROP TRIGGER inspection_photos_before_truncate ON vistoria.inspection_photos;
DROP TRIGGER inspection_photos_before_delete ON vistoria.inspection_photos;
DROP TRIGGER inspection_photos_before_write ON vistoria.inspection_photos;
DROP TABLE vistoria.inspection_photos;
DROP FUNCTION vistoria.inspection_photos_reject_delete();
DROP FUNCTION vistoria.inspection_photos_before_write();
