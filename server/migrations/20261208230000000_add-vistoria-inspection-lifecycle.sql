-- Up Migration
--
-- P1.4.4.4 (etapa 1) — proteção do modelo de dados das vistorias no
-- PostgreSQL, ANTES de qualquer rota de escrita (edição, arquivamento,
-- desarquivamento, exclusão lógica). Ver docs/backend-business-data.md.
--
-- Não altera a migration da P1.4.4.3: substitui a função de UPDATE
-- (CREATE OR REPLACE), troca políticas e CHECKs e acrescenta gatilhos.
--
-- Decisões (aprovadas na auditoria P1.4.4.4):
-- - Atualização classificada pelo estado ANTERIOR; qualquer transição fora da
--   lista abaixo é recusada pelo banco (não depende só da API):
--     * DRAFT     → edição de conteúdo (continua DRAFT) | arquivar | excluir;
--     * ARCHIVED  → desarquivar | excluir (só se arquivada a partir de DRAFT);
--     * COMPLETED → arquivar;
--     * excluída  → nada (terminal; uma futura restauração exigirá nova migration).
--   Uma instrução faz UMA operação: nada de editar e arquivar juntos.
--   UPDATE sem nenhuma mudança também é recusado (cada versão é uma operação).
-- - Identidade, empresa, número, criador, created_at e RESPONSÁVEL imutáveis.
-- - Arquivar: status_before_archive = OLD.status (não se forja o status
--   anterior); archived_at obrigatório, gravado com o relógio do banco.
-- - Desarquivar: volta EXATAMENTE a OLD.status_before_archive e limpa os
--   metadados. É o único caminho para COMPLETED nesta fase (só para quem já
--   era COMPLETED antes de arquivar); a conclusão continua exclusiva da futura
--   emissão oficial do laudo. O CHECK de completude continua valendo.
-- - Exclusão lógica: só deleted_at/deleted_by (gravado com o relógio do banco),
--   sem mudar status; DRAFT ou ARCHIVED-de-DRAFT (o CHECK existente também).
-- - Exclusão física: gatilho BEFORE DELETE sempre recusa, e nenhuma política
--   concede DELETE (FOR ALL separado em SELECT/INSERT/UPDATE).
-- - TRUNCATE (que ignora a RLS) recusado nas três tabelas.
-- - Eventos: created, updated, archived, unarchived, deleted. CHECK de formato
--   com ELSE false e COALESCE(..., false) (NULL nunca passa). Coerência com a
--   vistoria: o evento descreve o estado ATUAL (mesma row_version e status) e
--   há no máximo um evento por versão.

-- ---------------------------------------------------------------------------
-- Atualização: regras de integridade e transições
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION vistoria.inspections_before_update() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  content_changed boolean;
  status_changed  boolean;
  archive_changed boolean;
  delete_changed  boolean;
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.created_by_account_id IS DISTINCT FROM OLD.created_by_account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.responsible_account_id IS DISTINCT FROM OLD.responsible_account_id THEN
    RAISE EXCEPTION 'Identificação e responsável da vistoria são imutáveis.' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.deleted_at IS NOT NULL THEN
    RAISE EXCEPTION 'Vistoria excluída não pode ser alterada.' USING ERRCODE = 'check_violation';
  END IF;

  content_changed := (
    NEW.inspection_type_id, NEW.inspection_date, NEW.inspection_time, NEW.location,
    NEW.client_name, NEW.client_document, NEW.client_phone, NEW.client_email,
    NEW.plate, NEW.chassis, NEW.renavam, NEW.brand, NEW.model, NEW.version, NEW.color, NEW.fuel,
    NEW.manufacture_year, NEW.model_year, NEW.mileage, NEW.situation
  ) IS DISTINCT FROM (
    OLD.inspection_type_id, OLD.inspection_date, OLD.inspection_time, OLD.location,
    OLD.client_name, OLD.client_document, OLD.client_phone, OLD.client_email,
    OLD.plate, OLD.chassis, OLD.renavam, OLD.brand, OLD.model, OLD.version, OLD.color, OLD.fuel,
    OLD.manufacture_year, OLD.model_year, OLD.mileage, OLD.situation
  );
  status_changed := NEW.status IS DISTINCT FROM OLD.status;
  archive_changed := (NEW.status_before_archive, NEW.archived_at) IS DISTINCT FROM (OLD.status_before_archive, OLD.archived_at);
  delete_changed := (NEW.deleted_at, NEW.deleted_by_account_id) IS DISTINCT FROM (OLD.deleted_at, OLD.deleted_by_account_id);

  IF delete_changed THEN
    -- Exclusão lógica: só os campos de exclusão, sem mudar status, arquivamento ou conteúdo.
    IF content_changed OR status_changed OR archive_changed
       OR NEW.deleted_at IS NULL OR NEW.deleted_by_account_id IS NULL
       OR NOT (OLD.status = 'DRAFT' OR (OLD.status = 'ARCHIVED' AND OLD.status_before_archive = 'DRAFT')) THEN
      RAISE EXCEPTION 'Exclusão lógica não permitida neste estado.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.deleted_at := now();

  ELSIF status_changed THEN
    IF content_changed THEN
      RAISE EXCEPTION 'Mudança de status não pode alterar o conteúdo.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.status = 'ARCHIVED' AND OLD.status IN ('DRAFT', 'COMPLETED') THEN
      -- Arquivar: o status anterior é o REAL; data obrigatória (relógio do banco).
      IF NEW.status_before_archive IS DISTINCT FROM OLD.status OR NEW.archived_at IS NULL THEN
        RAISE EXCEPTION 'Arquivamento inválido.' USING ERRCODE = 'check_violation';
      END IF;
      NEW.archived_at := now();
    ELSIF OLD.status = 'ARCHIVED' THEN
      -- Desarquivar: volta exatamente ao status anterior e limpa os metadados.
      IF NEW.status IS DISTINCT FROM OLD.status_before_archive
         OR NEW.status_before_archive IS NOT NULL OR NEW.archived_at IS NOT NULL THEN
        RAISE EXCEPTION 'Desarquivamento inválido.' USING ERRCODE = 'check_violation';
      END IF;
    ELSE
      -- Inclui qualquer outra ida para COMPLETED: só a futura emissão do laudo a habilitará.
      RAISE EXCEPTION 'Transição de status não permitida.' USING ERRCODE = 'check_violation';
    END IF;

  ELSIF archive_changed THEN
    RAISE EXCEPTION 'Metadados de arquivamento só mudam ao arquivar ou desarquivar.' USING ERRCODE = 'check_violation';

  ELSIF content_changed THEN
    IF OLD.status IS DISTINCT FROM 'DRAFT' THEN
      RAISE EXCEPTION 'Só rascunho (DRAFT) pode ser editado.' USING ERRCODE = 'check_violation';
    END IF;

  ELSE
    RAISE EXCEPTION 'Atualização sem alteração.' USING ERRCODE = 'check_violation';
  END IF;

  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Exclusão física e TRUNCATE: sempre recusados
-- ---------------------------------------------------------------------------
CREATE FUNCTION vistoria.reject_physical_delete() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Exclusão física de vistoria não é permitida (use a exclusão lógica).' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER inspections_before_delete
  BEFORE DELETE ON vistoria.inspections
  FOR EACH ROW EXECUTE FUNCTION vistoria.reject_physical_delete();

CREATE FUNCTION vistoria.reject_truncate() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'TRUNCATE não é permitido em vistoria.%.', TG_TABLE_NAME USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER inspections_before_truncate
  BEFORE TRUNCATE ON vistoria.inspections
  FOR EACH STATEMENT EXECUTE FUNCTION vistoria.reject_truncate();
CREATE TRIGGER inspection_counters_before_truncate
  BEFORE TRUNCATE ON vistoria.inspection_counters
  FOR EACH STATEMENT EXECUTE FUNCTION vistoria.reject_truncate();
CREATE TRIGGER inspection_events_before_truncate
  BEFORE TRUNCATE ON vistoria.inspection_events
  FOR EACH STATEMENT EXECUTE FUNCTION vistoria.reject_truncate();

-- ---------------------------------------------------------------------------
-- RLS: políticas por comando (sem FOR ALL, sem DELETE). ENABLE + FORCE seguem.
-- ---------------------------------------------------------------------------
DROP POLICY inspections_tenant_isolation ON vistoria.inspections;
CREATE POLICY inspections_tenant_select ON vistoria.inspections
  FOR SELECT
  USING (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspections_tenant_insert ON vistoria.inspections
  FOR INSERT
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspections_tenant_update ON vistoria.inspections
  FOR UPDATE
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

-- Contador: INSERT ... ON CONFLICT DO UPDATE ... RETURNING usa SELECT, INSERT e UPDATE.
DROP POLICY inspection_counters_tenant_isolation ON vistoria.inspection_counters;
CREATE POLICY inspection_counters_tenant_select ON vistoria.inspection_counters
  FOR SELECT
  USING (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_counters_tenant_insert ON vistoria.inspection_counters
  FOR INSERT
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_counters_tenant_update ON vistoria.inspection_counters
  FOR UPDATE
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

-- ---------------------------------------------------------------------------
-- Eventos
-- ---------------------------------------------------------------------------
ALTER TABLE vistoria.inspection_events
  DROP CONSTRAINT inspection_events_event_check,
  DROP CONSTRAINT inspection_events_shape_check;

ALTER TABLE vistoria.inspection_events
  ADD CONSTRAINT inspection_events_event_check
    CHECK (event IN ('created', 'updated', 'archived', 'unarchived', 'deleted')),
  -- ELSE false: evento fora da lista nunca passa por resultado NULL; COALESCE
  -- cobre comparações com from_status NULL (que também dariam NULL).
  ADD CONSTRAINT inspection_events_shape_check CHECK (
    COALESCE(
      CASE event
        WHEN 'created' THEN
          from_status IS NULL AND to_status = 'DRAFT' AND row_version = 1
        WHEN 'updated' THEN
          from_status = 'DRAFT' AND to_status = 'DRAFT' AND cardinality(changed_fields) > 0 AND row_version > 1
        WHEN 'archived' THEN
          from_status IN ('DRAFT', 'COMPLETED') AND to_status = 'ARCHIVED' AND cardinality(changed_fields) = 0 AND row_version > 1
        WHEN 'unarchived' THEN
          from_status = 'ARCHIVED' AND to_status IN ('DRAFT', 'COMPLETED') AND cardinality(changed_fields) = 0 AND row_version > 1
        WHEN 'deleted' THEN
          from_status IN ('DRAFT', 'ARCHIVED') AND to_status = from_status AND cardinality(changed_fields) = 0 AND row_version > 1
        ELSE false
      END,
      false
    )
  ),
  -- No máximo um evento por versão da vistoria (cada UPDATE gera uma versão).
  ADD CONSTRAINT inspection_events_inspection_version_key UNIQUE (tenant_id, inspection_id, row_version);

-- Coerência com a vistoria: o evento descreve o estado ATUAL dela (versão,
-- status e exclusão), na mesma transação da operação. SECURITY INVOKER: a
-- leitura passa pela RLS da empresa do contexto.
CREATE FUNCTION vistoria.inspection_events_before_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  current_version integer;
  current_status  text;
  is_deleted      boolean;
BEGIN
  SELECT i.row_version, i.status, i.deleted_at IS NOT NULL
    INTO current_version, current_status, is_deleted
    FROM vistoria.inspections i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.inspection_id;
  IF NOT FOUND
     OR NEW.row_version IS DISTINCT FROM current_version
     OR NEW.to_status IS DISTINCT FROM current_status
     OR (NEW.event = 'deleted') IS DISTINCT FROM is_deleted THEN
    RAISE EXCEPTION 'Evento incoerente com o estado atual da vistoria.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER inspection_events_before_insert
  BEFORE INSERT ON vistoria.inspection_events
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_events_before_insert();

COMMENT ON TABLE vistoria.inspection_events IS
  'Trilha de auditoria das vistorias (somente acréscimo; sem UPDATE, DELETE ou TRUNCATE). changed_fields guarda NOMES de campos, nunca valores. Um evento por versão, coerente com o estado atual da vistoria, gravado na mesma transação da operação.';

-- Down Migration
--
-- Recusa se houver dados que o modelo anterior não representa: eventos de
-- tipos novos, vistorias arquivadas ou excluídas. Nenhum dado é apagado nem
-- alterado para viabilizar o rollback. NO FORCE só para a verificação (o dono
-- não veria as linhas sem contexto de empresa); FORCE volta ao final, na mesma
-- transação.

ALTER TABLE vistoria.inspection_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspections NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vistoria.inspection_events WHERE event <> 'created')
     OR EXISTS (SELECT 1 FROM vistoria.inspections WHERE status = 'ARCHIVED' OR deleted_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Rollback de add-vistoria-inspection-lifecycle interrompido: existem eventos de edição/ciclo de vida, vistorias arquivadas ou excluídas, que o modelo anterior não representa. Decisão manual necessária; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

ALTER TABLE vistoria.inspection_events FORCE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspections FORCE ROW LEVEL SECURITY;

-- Eventos: CHECKs e comentário da P1.4.4.3.
DROP TRIGGER inspection_events_before_insert ON vistoria.inspection_events;
DROP FUNCTION vistoria.inspection_events_before_insert();

ALTER TABLE vistoria.inspection_events
  DROP CONSTRAINT inspection_events_inspection_version_key,
  DROP CONSTRAINT inspection_events_shape_check,
  DROP CONSTRAINT inspection_events_event_check;

ALTER TABLE vistoria.inspection_events
  ADD CONSTRAINT inspection_events_event_check CHECK (event IN ('created')),
  ADD CONSTRAINT inspection_events_shape_check CHECK (
    CASE event
      WHEN 'created' THEN from_status IS NULL AND to_status = 'DRAFT' AND row_version = 1
    END
  );

COMMENT ON TABLE vistoria.inspection_events IS
  'Trilha de auditoria das vistorias (somente acréscimo). changed_fields guarda NOMES de campos, nunca valores. Gravado na mesma transação da operação.';

-- Políticas FOR ALL da P1.4.4.3.
DROP POLICY inspection_counters_tenant_update ON vistoria.inspection_counters;
DROP POLICY inspection_counters_tenant_insert ON vistoria.inspection_counters;
DROP POLICY inspection_counters_tenant_select ON vistoria.inspection_counters;
CREATE POLICY inspection_counters_tenant_isolation ON vistoria.inspection_counters
  FOR ALL
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

DROP POLICY inspections_tenant_update ON vistoria.inspections;
DROP POLICY inspections_tenant_insert ON vistoria.inspections;
DROP POLICY inspections_tenant_select ON vistoria.inspections;
CREATE POLICY inspections_tenant_isolation ON vistoria.inspections
  FOR ALL
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

-- Gatilhos de DELETE e TRUNCATE.
DROP TRIGGER inspection_events_before_truncate ON vistoria.inspection_events;
DROP TRIGGER inspection_counters_before_truncate ON vistoria.inspection_counters;
DROP TRIGGER inspections_before_truncate ON vistoria.inspections;
DROP FUNCTION vistoria.reject_truncate();
DROP TRIGGER inspections_before_delete ON vistoria.inspections;
DROP FUNCTION vistoria.reject_physical_delete();

-- Função de UPDATE da P1.4.4.3 (corpo original).
CREATE OR REPLACE FUNCTION vistoria.inspections_before_update() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.number IS DISTINCT FROM OLD.number
     OR NEW.created_by_account_id IS DISTINCT FROM OLD.created_by_account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'Identificação da vistoria é imutável.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.status = 'COMPLETED' AND OLD.status IS DISTINCT FROM 'COMPLETED' THEN
    RAISE EXCEPTION 'Conclusão só pela emissão oficial do laudo.' USING ERRCODE = 'check_violation';
  END IF;
  NEW.row_version := OLD.row_version + 1;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
