-- Up Migration
--
-- P1.6.10 — laudo e conclusão da vistoria. Ver docs/backend-business-data.md ("Laudo e conclusão da vistoria").
--
-- Decisões (aprovadas na P1.6.10):
-- - Avaliação técnica (parecer + observações técnicas), como no legado: tabela própria 1:1 com a vistoria, editável
--   só no rascunho, com versão própria (mesmo padrão do checklist). Parecer: APROVADO, APROVADO_COM_OBSERVACOES ou
--   REPROVADO; observações até 5000 caracteres (pelo menos 10 para concluir).
-- - Laudo oficial: UM por vistoria, emitido pela API na conclusão. O PDF fica no armazenamento privado (chave
--   determinada por empresa, vistoria e laudo); aqui ficam o número público, o código de verificação (opaco, sem
--   ordem), o digest do conteúdo, o SHA-256 e o tamanho do arquivo, quem emitiu e quando. Imutável: sem UPDATE, sem
--   exclusão física, sem TRUNCATE. Sem validação pública nesta etapa.
-- - Conclusão (DRAFT → COMPLETED): o gatilho da vistoria passa a aceitá-la SÓ com o laudo emitido na mesma
--   transação, a avaliação técnica completa e ao menos uma foto armazenada; os campos obrigatórios continuam no
--   CHECK inspections_completed_fields_check. Nenhuma outra ida para COMPLETED.
-- - Evento `completed` (DRAFT → COMPLETED) na trilha da vistoria.
-- - RLS ENABLE + FORCE nas duas tabelas, políticas por comando; torres_runtime com o mínimo.

-- ---------------------------------------------------------------------------
-- Avaliação técnica
-- ---------------------------------------------------------------------------
CREATE TABLE vistoria.inspection_assessments (
  tenant_id             uuid        NOT NULL,
  inspection_id         uuid        NOT NULL,
  opinion               text,
  technical_notes       text,
  row_version           integer     NOT NULL DEFAULT 1,
  created_by_account_id uuid        NOT NULL,
  updated_by_account_id uuid        NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT inspection_assessments_pkey PRIMARY KEY (tenant_id, inspection_id),
  -- Vistoria da MESMA empresa.
  CONSTRAINT inspection_assessments_inspection_fkey
    FOREIGN KEY (tenant_id, inspection_id) REFERENCES vistoria.inspections (tenant_id, id) ON DELETE RESTRICT,
  -- Contas com vínculo na MESMA empresa.
  CONSTRAINT inspection_assessments_created_by_membership_fkey
    FOREIGN KEY (created_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT inspection_assessments_updated_by_membership_fkey
    FOREIGN KEY (updated_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,

  CONSTRAINT inspection_assessments_opinion_check CHECK (opinion IN ('APROVADO', 'APROVADO_COM_OBSERVACOES', 'REPROVADO')),
  -- Sem espaços nas pontas, 1 a 5000 caracteres, sem caractere de controle além da quebra de linha.
  CONSTRAINT inspection_assessments_technical_notes_check CHECK (
    technical_notes IS NULL
    OR (technical_notes = btrim(technical_notes) AND char_length(technical_notes) BETWEEN 1 AND 5000
        AND translate(technical_notes, E'\n', '') !~ '[[:cntrl:]]')
  ),
  CONSTRAINT inspection_assessments_row_version_check CHECK (row_version >= 1)
);

-- SECURITY INVOKER: a leitura da vistoria passa pela RLS da empresa do contexto.
CREATE FUNCTION vistoria.inspection_assessments_before_write() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  inspection_status text;
  inspection_deleted boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.inspection_id IS DISTINCT FROM OLD.inspection_id
       OR NEW.created_by_account_id IS DISTINCT FROM OLD.created_by_account_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Identificação da avaliação técnica é imutável.' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.opinion, NEW.technical_notes) IS NOT DISTINCT FROM (OLD.opinion, OLD.technical_notes) THEN
      RAISE EXCEPTION 'Atualização sem alteração.' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  SELECT i.status, i.deleted_at IS NOT NULL
    INTO inspection_status, inspection_deleted
    FROM vistoria.inspections i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.inspection_id;
  IF NOT FOUND OR inspection_deleted OR inspection_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'Só rascunho (DRAFT) recebe a avaliação técnica.' USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'INSERT' THEN
    NEW.row_version := 1;
    NEW.created_at := now();
  ELSE
    NEW.row_version := OLD.row_version + 1;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER inspection_assessments_before_write
  BEFORE INSERT OR UPDATE ON vistoria.inspection_assessments
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_assessments_before_write();

CREATE FUNCTION vistoria.inspection_assessments_reject_delete() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Exclusão da avaliação técnica não é permitida.' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER inspection_assessments_before_delete
  BEFORE DELETE ON vistoria.inspection_assessments
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_assessments_reject_delete();
CREATE TRIGGER inspection_assessments_before_truncate
  BEFORE TRUNCATE ON vistoria.inspection_assessments
  FOR EACH STATEMENT EXECUTE FUNCTION vistoria.reject_truncate();

ALTER TABLE vistoria.inspection_assessments ENABLE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_assessments FORCE ROW LEVEL SECURITY;
CREATE POLICY inspection_assessments_tenant_select ON vistoria.inspection_assessments
  FOR SELECT
  USING (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_assessments_tenant_insert ON vistoria.inspection_assessments
  FOR INSERT
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_assessments_tenant_update ON vistoria.inspection_assessments
  FOR UPDATE
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

COMMENT ON TABLE vistoria.inspection_assessments IS
  'Avaliação técnica da vistoria (parecer e observações técnicas), uma por vistoria, com versão própria. Só rascunho a altera; sem exclusão física.';

-- ---------------------------------------------------------------------------
-- Laudo oficial
-- ---------------------------------------------------------------------------
CREATE TABLE vistoria.inspection_laudos (
  id                   uuid        PRIMARY KEY,
  tenant_id            uuid        NOT NULL,
  inspection_id        uuid        NOT NULL,
  laudo_number         text        NOT NULL,
  verification_code    text        NOT NULL,
  content_digest       text        NOT NULL,
  object_key           text        NOT NULL,
  size_bytes           integer     NOT NULL,
  sha256               text        NOT NULL,
  issued_by_account_id uuid        NOT NULL,
  issued_at            timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT inspection_laudos_tenant_id_id_key UNIQUE (tenant_id, id),
  -- Um laudo por vistoria.
  CONSTRAINT inspection_laudos_inspection_key UNIQUE (tenant_id, inspection_id),
  CONSTRAINT inspection_laudos_verification_code_key UNIQUE (verification_code),
  CONSTRAINT inspection_laudos_object_key_key UNIQUE (object_key),
  CONSTRAINT inspection_laudos_inspection_fkey
    FOREIGN KEY (tenant_id, inspection_id) REFERENCES vistoria.inspections (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT inspection_laudos_issued_by_membership_fkey
    FOREIGN KEY (issued_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,

  CONSTRAINT inspection_laudos_laudo_number_check CHECK (laudo_number ~ '^TV-[0-9]{4}-[0-9]{6,10}$'),
  -- Mesmo formato do legado: TV-XXXX-XXXX-XXXX, alfabeto sem 0/O/1/I.
  CONSTRAINT inspection_laudos_verification_code_check CHECK (verification_code ~ '^TV-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$'),
  CONSTRAINT inspection_laudos_content_digest_check CHECK (content_digest ~ '^[0-9a-f]{64}$'),
  CONSTRAINT inspection_laudos_object_key_check CHECK (
    object_key = 'tenants/' || tenant_id::text || '/inspections/' || inspection_id::text || '/laudos/' || id::text || '.pdf'
  ),
  -- Até 50 MiB.
  CONSTRAINT inspection_laudos_size_check CHECK (size_bytes BETWEEN 1 AND 52428800),
  CONSTRAINT inspection_laudos_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$')
);

-- Emitir: só de rascunho (a conclusão vem logo depois, na mesma transação); data pelo relógio do banco.
CREATE FUNCTION vistoria.inspection_laudos_before_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  inspection_status text;
  inspection_deleted boolean;
BEGIN
  SELECT i.status, i.deleted_at IS NOT NULL
    INTO inspection_status, inspection_deleted
    FROM vistoria.inspections i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.inspection_id;
  IF NOT FOUND OR inspection_deleted OR inspection_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'Laudo só é emitido na conclusão de um rascunho.' USING ERRCODE = 'check_violation';
  END IF;
  NEW.issued_at := now();
  RETURN NEW;
END;
$$;

CREATE TRIGGER inspection_laudos_before_insert
  BEFORE INSERT ON vistoria.inspection_laudos
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_laudos_before_insert();

CREATE FUNCTION vistoria.inspection_laudos_reject_change() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Laudo emitido é imutável.' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER inspection_laudos_before_update
  BEFORE UPDATE ON vistoria.inspection_laudos
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_laudos_reject_change();
CREATE TRIGGER inspection_laudos_before_delete
  BEFORE DELETE ON vistoria.inspection_laudos
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_laudos_reject_change();
CREATE TRIGGER inspection_laudos_before_truncate
  BEFORE TRUNCATE ON vistoria.inspection_laudos
  FOR EACH STATEMENT EXECUTE FUNCTION vistoria.reject_truncate();

ALTER TABLE vistoria.inspection_laudos ENABLE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_laudos FORCE ROW LEVEL SECURITY;
CREATE POLICY inspection_laudos_tenant_select ON vistoria.inspection_laudos
  FOR SELECT
  USING (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_laudos_tenant_insert ON vistoria.inspection_laudos
  FOR INSERT
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

COMMENT ON TABLE vistoria.inspection_laudos IS
  'Laudo oficial da vistoria (um por vistoria), emitido na conclusão. PDF no armazenamento privado; aqui número, código de verificação, digest do conteúdo e integridade do arquivo. Imutável.';

-- ---------------------------------------------------------------------------
-- Conclusão: gatilho da vistoria (corpo da P1.4.4.4 com o ramo DRAFT → COMPLETED)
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
    ELSIF OLD.status = 'DRAFT' AND NEW.status = 'COMPLETED' THEN
      -- Conclusão (P1.6.10): só com o laudo emitido na MESMA transação, a avaliação técnica completa e ao menos
      -- uma foto armazenada. Os campos obrigatórios ficam no CHECK inspections_completed_fields_check.
      IF archive_changed THEN
        RAISE EXCEPTION 'Conclusão não altera metadados de arquivamento.' USING ERRCODE = 'check_violation';
      END IF;
      IF NOT EXISTS (SELECT 1 FROM vistoria.inspection_laudos l WHERE l.tenant_id = NEW.tenant_id AND l.inspection_id = NEW.id) THEN
        RAISE EXCEPTION 'Conclusão só com a emissão do laudo.' USING ERRCODE = 'check_violation';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM vistoria.inspection_assessments a
         WHERE a.tenant_id = NEW.tenant_id AND a.inspection_id = NEW.id
           AND a.opinion IS NOT NULL AND char_length(a.technical_notes) >= 10
      ) THEN
        RAISE EXCEPTION 'Conclusão exige parecer e observações técnicas.' USING ERRCODE = 'check_violation';
      END IF;
      IF NOT EXISTS (
        SELECT 1 FROM vistoria.inspection_photos p
         WHERE p.tenant_id = NEW.tenant_id AND p.inspection_id = NEW.id AND p.stored_at IS NOT NULL AND p.deleted_at IS NULL
      ) THEN
        RAISE EXCEPTION 'Conclusão exige ao menos uma foto.' USING ERRCODE = 'check_violation';
      END IF;
    ELSE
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
-- Eventos: `completed` (DRAFT → COMPLETED)
-- ---------------------------------------------------------------------------
ALTER TABLE vistoria.inspection_events
  DROP CONSTRAINT inspection_events_event_check,
  DROP CONSTRAINT inspection_events_shape_check;

ALTER TABLE vistoria.inspection_events
  ADD CONSTRAINT inspection_events_event_check
    CHECK (event IN ('created', 'updated', 'archived', 'unarchived', 'deleted', 'completed')),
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
        WHEN 'completed' THEN
          from_status = 'DRAFT' AND to_status = 'COMPLETED' AND cardinality(changed_fields) = 0 AND row_version > 1
        ELSE false
      END,
      false
    )
  );

-- Papel de execução da API: lê e grava a avaliação; lê e emite laudos (nunca altera). RLS e gatilhos valem.
GRANT SELECT, INSERT, UPDATE ON vistoria.inspection_assessments TO torres_runtime;
GRANT SELECT, INSERT ON vistoria.inspection_laudos TO torres_runtime;

-- Down Migration
--
-- Recusa se já houver avaliação, laudo ou evento de conclusão (não apaga dados de empresa em silêncio; os PDFs
-- ficariam sem registro). NO FORCE só para a verificação (o dono não veria as linhas sem contexto de empresa).

ALTER TABLE vistoria.inspection_assessments NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_laudos NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_events NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vistoria.inspection_assessments)
     OR EXISTS (SELECT 1 FROM vistoria.inspection_laudos)
     OR EXISTS (SELECT 1 FROM vistoria.inspection_events WHERE event = 'completed') THEN
    RAISE EXCEPTION 'Rollback de create-vistoria-inspection-laudos interrompido: existem avaliações técnicas, laudos ou conclusões. Decisão manual necessária; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

ALTER TABLE vistoria.inspection_events FORCE ROW LEVEL SECURITY;

REVOKE SELECT, INSERT ON vistoria.inspection_laudos FROM torres_runtime;
REVOKE SELECT, INSERT, UPDATE ON vistoria.inspection_assessments FROM torres_runtime;

ALTER TABLE vistoria.inspection_events
  DROP CONSTRAINT inspection_events_event_check,
  DROP CONSTRAINT inspection_events_shape_check;

ALTER TABLE vistoria.inspection_events
  ADD CONSTRAINT inspection_events_event_check
    CHECK (event IN ('created', 'updated', 'archived', 'unarchived', 'deleted')),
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
  );

-- Gatilho da vistoria: corpo da P1.4.4.4 (nenhuma ida para COMPLETED).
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

DROP POLICY inspection_laudos_tenant_insert ON vistoria.inspection_laudos;
DROP POLICY inspection_laudos_tenant_select ON vistoria.inspection_laudos;
DROP TRIGGER inspection_laudos_before_truncate ON vistoria.inspection_laudos;
DROP TRIGGER inspection_laudos_before_delete ON vistoria.inspection_laudos;
DROP TRIGGER inspection_laudos_before_update ON vistoria.inspection_laudos;
DROP TRIGGER inspection_laudos_before_insert ON vistoria.inspection_laudos;
DROP TABLE vistoria.inspection_laudos;
DROP FUNCTION vistoria.inspection_laudos_reject_change();
DROP FUNCTION vistoria.inspection_laudos_before_insert();

DROP POLICY inspection_assessments_tenant_update ON vistoria.inspection_assessments;
DROP POLICY inspection_assessments_tenant_insert ON vistoria.inspection_assessments;
DROP POLICY inspection_assessments_tenant_select ON vistoria.inspection_assessments;
DROP TRIGGER inspection_assessments_before_truncate ON vistoria.inspection_assessments;
DROP TRIGGER inspection_assessments_before_delete ON vistoria.inspection_assessments;
DROP TRIGGER inspection_assessments_before_write ON vistoria.inspection_assessments;
DROP TABLE vistoria.inspection_assessments;
DROP FUNCTION vistoria.inspection_assessments_reject_delete();
DROP FUNCTION vistoria.inspection_assessments_before_write();
