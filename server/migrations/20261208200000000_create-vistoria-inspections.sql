-- Up Migration
--
-- P1.4.4.3 — fundação das vistorias no esquema `vistoria`: contador por
-- empresa, vistorias (rascunho) e eventos de auditoria. Ver
-- docs/backend-business-data.md.
--
-- Decisões (aprovadas na auditoria P1.4.4.3):
-- - Empresa, responsável e criador NUNCA vêm do cliente: a aplicação usa o
--   TenantScope da sessão. Responsável inicial = criador.
-- - FKs COMPOSTAS amarram a empresa: o tipo de vistoria e as contas
--   (responsável, criador, quem excluiu) precisam ser da MESMA empresa da
--   vistoria. Verificações de FK não dependem da RLS.
-- - Numeração por empresa em `inspection_counters`, na mesma transação da
--   criação (sem MAX+1; o bloqueio da linha do contador serializa criações
--   simultâneas da mesma empresa; ROLLBACK desfaz o número junto).
-- - Rascunho sem valores fictícios: os campos ficam NULL até serem preenchidos.
--   A completude só é exigida na conclusão (que virá com a emissão do laudo).
-- - Estados: DRAFT, COMPLETED, ARCHIVED. Nasce sempre DRAFT; nenhuma transição
--   para COMPLETED nesta etapa. Arquivamento guarda o status anterior.
--   Concluída nunca é excluída.
-- - Eventos: só acréscimo (políticas de SELECT e INSERT), com os NOMES dos
--   campos, nunca os valores.
-- - RLS ENABLE + FORCE por `app.tenant_id` (vistoria.current_tenant_id()) nas
--   três tabelas. LIMITE: superusuário/BYPASSRLS ignora RLS (ver a documentação).

-- O par (tenant_id, id) do catálogo vira alvo de FK composta (id já é único:
-- a restrição sempre vale para os dados existentes).
ALTER TABLE vistoria.inspection_types
  ADD CONSTRAINT inspection_types_tenant_id_id_key UNIQUE (tenant_id, id);

-- Texto "limpo": NULL ou sem espaços nas pontas, sem caracteres de controle, de 1 a max_length.
CREATE FUNCTION vistoria.is_clean_text(value text, max_length integer) RETURNS boolean
  LANGUAGE sql
  IMMUTABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT value IS NULL
      OR (value = btrim(value) AND char_length(value) BETWEEN 1 AND max_length AND value !~ '[[:cntrl:]]')
$$;

-- ---------------------------------------------------------------------------
-- Contador por empresa
-- ---------------------------------------------------------------------------
CREATE TABLE vistoria.inspection_counters (
  tenant_id   uuid        PRIMARY KEY,
  last_number integer     NOT NULL DEFAULT 0,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT inspection_counters_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES tenancy.tenants (id) ON DELETE RESTRICT,
  CONSTRAINT inspection_counters_last_number_check CHECK (last_number >= 0)
);

COMMENT ON TABLE vistoria.inspection_counters IS
  'Último número de vistoria emitido por empresa. Incrementado com INSERT ... ON CONFLICT DO UPDATE ... RETURNING na MESMA transação da criação (sem MAX+1).';

-- ---------------------------------------------------------------------------
-- Vistorias
-- ---------------------------------------------------------------------------
CREATE TABLE vistoria.inspections (
  id                     uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id              uuid        NOT NULL,
  number                 integer     NOT NULL,
  status                 text        NOT NULL DEFAULT 'DRAFT',
  status_before_archive  text,
  archived_at            timestamptz,
  inspection_type_id     uuid,
  responsible_account_id uuid        NOT NULL,
  created_by_account_id  uuid        NOT NULL,
  -- Agenda (nomes do legado)
  inspection_date        date,
  inspection_time        time,
  location               text,
  -- Cliente
  client_name            text,
  client_document        text,
  client_phone           text,
  client_email           text,
  -- Veículo
  plate                  text,
  chassis                text,
  renavam                text,
  brand                  text,
  model                  text,
  version                text,
  color                  text,
  fuel                   text,
  manufacture_year       smallint,
  model_year             smallint,
  mileage                integer,
  situation              text,
  -- Controle
  row_version            integer     NOT NULL DEFAULT 1,
  created_at             timestamptz NOT NULL DEFAULT now(),
  updated_at             timestamptz NOT NULL DEFAULT now(),
  deleted_at             timestamptz,
  deleted_by_account_id  uuid,

  CONSTRAINT inspections_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES tenancy.tenants (id) ON DELETE RESTRICT,
  -- Alvo das FKs compostas das tabelas filhas e dos eventos.
  CONSTRAINT inspections_tenant_id_id_key UNIQUE (tenant_id, id),
  CONSTRAINT inspections_tenant_number_key UNIQUE (tenant_id, number),
  -- Tipo da MESMA empresa (MATCH SIMPLE: tipo NULL no rascunho não é verificado).
  CONSTRAINT inspections_inspection_type_fkey
    FOREIGN KEY (tenant_id, inspection_type_id) REFERENCES vistoria.inspection_types (tenant_id, id) ON DELETE RESTRICT,
  -- Contas com vínculo na MESMA empresa (status do vínculo é verificado pela aplicação).
  CONSTRAINT inspections_responsible_membership_fkey
    FOREIGN KEY (responsible_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT inspections_created_by_membership_fkey
    FOREIGN KEY (created_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT inspections_deleted_by_membership_fkey
    FOREIGN KEY (deleted_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,

  CONSTRAINT inspections_number_check CHECK (number > 0),
  CONSTRAINT inspections_status_check CHECK (status IN ('DRAFT', 'COMPLETED', 'ARCHIVED')),
  CONSTRAINT inspections_status_before_archive_check CHECK (status_before_archive IN ('DRAFT', 'COMPLETED')),
  -- Arquivada ⇔ data de arquivamento ⇔ status anterior guardado.
  CONSTRAINT inspections_archive_check CHECK (
    (status = 'ARCHIVED') = (archived_at IS NOT NULL)
    AND (status = 'ARCHIVED') = (status_before_archive IS NOT NULL)
  ),
  -- Exclusão lógica: nunca de concluída (nem de arquivada a partir de concluída).
  CONSTRAINT inspections_delete_check CHECK (
    deleted_at IS NULL
    OR status = 'DRAFT'
    OR (status = 'ARCHIVED' AND status_before_archive = 'DRAFT')
  ),
  CONSTRAINT inspections_deleted_pair_check CHECK ((deleted_at IS NULL) = (deleted_by_account_id IS NULL)),
  -- Completude exigida só na conclusão (sem placeholders no rascunho).
  CONSTRAINT inspections_completed_fields_check CHECK (
    status <> 'COMPLETED'
    OR (
      inspection_type_id IS NOT NULL AND inspection_date IS NOT NULL AND client_name IS NOT NULL
      AND plate IS NOT NULL AND chassis IS NOT NULL AND brand IS NOT NULL AND model IS NOT NULL
      AND situation IS NOT NULL
    )
  ),
  CONSTRAINT inspections_situation_check CHECK (
    situation IN ('PARTICULAR', 'LOJA', 'LEILAO', 'RECUPERADO', 'SINISTRADO', 'ALIENADO')
  ),
  CONSTRAINT inspections_inspection_date_check CHECK (inspection_date BETWEEN DATE '1990-01-01' AND DATE '2100-12-31'),
  CONSTRAINT inspections_years_check CHECK (
    (manufacture_year IS NULL OR manufacture_year BETWEEN 1900 AND 2100)
    AND (model_year IS NULL OR model_year BETWEEN 1900 AND 2100)
  ),
  CONSTRAINT inspections_mileage_check CHECK (mileage IS NULL OR mileage BETWEEN 0 AND 9999999),
  CONSTRAINT inspections_row_version_check CHECK (row_version >= 1),
  -- Placa e chassi normalizados (maiúsculas, só letras e dígitos), sem exigir Mercosul nem VIN estrito.
  CONSTRAINT inspections_plate_check CHECK (plate ~ '^[A-Z0-9]{1,10}$'),
  CONSTRAINT inspections_chassis_check CHECK (chassis ~ '^[A-Z0-9]{1,17}$'),
  CONSTRAINT inspections_renavam_check CHECK (renavam ~ '^[0-9]{1,11}$'),
  CONSTRAINT inspections_client_email_check CHECK (
    client_email IS NULL OR (vistoria.is_clean_text(client_email, 254) AND position('@' IN client_email) > 1)
  ),
  CONSTRAINT inspections_texts_check CHECK (
    vistoria.is_clean_text(location, 300)
    AND vistoria.is_clean_text(client_name, 200)
    AND vistoria.is_clean_text(client_document, 18)
    AND vistoria.is_clean_text(client_phone, 20)
    AND vistoria.is_clean_text(brand, 100)
    AND vistoria.is_clean_text(model, 100)
    AND vistoria.is_clean_text(version, 100)
    AND vistoria.is_clean_text(color, 50)
    AND vistoria.is_clean_text(fuel, 50)
  )
);

COMMENT ON TABLE vistoria.inspections IS
  'Vistorias de UMA empresa. Rascunho sem valores fictícios; completude exigida só na conclusão. Empresa, responsável e criador vêm da sessão (FKs compostas com a empresa). RLS por app.tenant_id (ENABLE + FORCE).';
COMMENT ON COLUMN vistoria.inspections.responsible_account_id IS
  'Responsável (referência única). INSPECTOR só acessa as vistorias em que é o responsável.';
COMMENT ON COLUMN vistoria.inspections.status_before_archive IS
  'Status antes do arquivamento (desarquivar volta a ele). NULL fora de ARCHIVED.';

-- Listas por empresa (só não excluídas), na ordem das telas.
CREATE INDEX inspections_tenant_created_idx ON vistoria.inspections (tenant_id, created_at DESC, id) WHERE deleted_at IS NULL;
CREATE INDEX inspections_tenant_responsible_idx
  ON vistoria.inspections (tenant_id, responsible_account_id, created_at DESC, id) WHERE deleted_at IS NULL;
CREATE INDEX inspections_tenant_status_date_idx
  ON vistoria.inspections (tenant_id, status, inspection_date DESC) WHERE deleted_at IS NULL;
CREATE INDEX inspections_tenant_date_idx ON vistoria.inspections (tenant_id, inspection_date DESC) WHERE deleted_at IS NULL;
-- text_pattern_ops: busca de placa por prefixo (LIKE 'ABC%').
CREATE INDEX inspections_tenant_plate_idx ON vistoria.inspections (tenant_id, plate text_pattern_ops) WHERE deleted_at IS NULL;
CREATE INDEX inspections_tenant_type_idx ON vistoria.inspections (tenant_id, inspection_type_id);

-- Inserção: sempre rascunho novo (nenhuma criação direta como COMPLETED/ARCHIVED/excluída).
CREATE FUNCTION vistoria.inspections_before_insert() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'DRAFT'
     OR NEW.status_before_archive IS NOT NULL
     OR NEW.archived_at IS NOT NULL
     OR NEW.deleted_at IS NOT NULL
     OR NEW.deleted_by_account_id IS NOT NULL
     OR NEW.row_version IS DISTINCT FROM 1 THEN
    RAISE EXCEPTION 'Vistoria nasce como rascunho (DRAFT), sem arquivamento nem exclusão.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER inspections_before_insert
  BEFORE INSERT ON vistoria.inspections
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspections_before_insert();

-- Atualização: identidade imutável; nenhuma transição para COMPLETED nesta fase
-- (só a futura emissão oficial do laudo a habilitará); versão e updated_at pelo banco.
CREATE FUNCTION vistoria.inspections_before_update() RETURNS trigger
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

CREATE TRIGGER inspections_before_update
  BEFORE UPDATE ON vistoria.inspections
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspections_before_update();

-- ---------------------------------------------------------------------------
-- Eventos (somente acréscimo; só nomes de campos, nunca valores)
-- ---------------------------------------------------------------------------
CREATE TABLE vistoria.inspection_events (
  id             uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid        NOT NULL,
  inspection_id  uuid        NOT NULL,
  -- Ator. ON DELETE SET NULL (mesmo padrão de iam.auth_events): a trilha sobrevive à exclusão da conta.
  account_id     uuid,
  event          text        NOT NULL,
  from_status    text,
  to_status      text        NOT NULL,
  changed_fields text[]      NOT NULL,
  row_version    integer     NOT NULL,
  created_at     timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT inspection_events_inspection_fkey
    FOREIGN KEY (tenant_id, inspection_id) REFERENCES vistoria.inspections (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT inspection_events_account_id_fkey
    FOREIGN KEY (account_id) REFERENCES iam.accounts (id) ON DELETE SET NULL,
  -- P1.4.4.3: só a criação. Novos eventos (edição, arquivamento...) ampliam esta lista na sua etapa.
  CONSTRAINT inspection_events_event_check CHECK (event IN ('created')),
  CONSTRAINT inspection_events_shape_check CHECK (
    CASE event
      WHEN 'created' THEN from_status IS NULL AND to_status = 'DRAFT' AND row_version = 1
    END
  ),
  -- Só nomes conhecidos de campos (nenhum valor pessoal cabe aqui).
  CONSTRAINT inspection_events_changed_fields_check CHECK (
    changed_fields <@ ARRAY[
      'inspection_type_id', 'inspection_date', 'inspection_time', 'location',
      'client_name', 'client_document', 'client_phone', 'client_email',
      'plate', 'chassis', 'renavam', 'brand', 'model', 'version', 'color', 'fuel',
      'manufacture_year', 'model_year', 'mileage', 'situation'
    ]::text[]
  ),
  CONSTRAINT inspection_events_row_version_check CHECK (row_version >= 1)
);

COMMENT ON TABLE vistoria.inspection_events IS
  'Trilha de auditoria das vistorias (somente acréscimo). changed_fields guarda NOMES de campos, nunca valores. Gravado na mesma transação da operação.';

CREATE INDEX inspection_events_inspection_idx ON vistoria.inspection_events (tenant_id, inspection_id, created_at);

-- ---------------------------------------------------------------------------
-- RLS (ENABLE + FORCE) por app.tenant_id
-- ---------------------------------------------------------------------------
ALTER TABLE vistoria.inspection_counters ENABLE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_counters FORCE ROW LEVEL SECURITY;
CREATE POLICY inspection_counters_tenant_isolation ON vistoria.inspection_counters
  FOR ALL
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

ALTER TABLE vistoria.inspections ENABLE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspections FORCE ROW LEVEL SECURITY;
CREATE POLICY inspections_tenant_isolation ON vistoria.inspections
  FOR ALL
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

ALTER TABLE vistoria.inspection_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_events FORCE ROW LEVEL SECURITY;
-- Somente leitura e inserção: sem política de UPDATE/DELETE, nada altera a trilha.
CREATE POLICY inspection_events_tenant_select ON vistoria.inspection_events
  FOR SELECT
  USING (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_events_tenant_insert ON vistoria.inspection_events
  FOR INSERT
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

-- Down Migration
--
-- Recusa se houver vistorias, contadores ou eventos (não apaga dados de empresa
-- em silêncio). NO FORCE primeiro: sem isso, o dono não veria as linhas (sem
-- contexto de empresa) e a verificação passaria com as tabelas cheias.

ALTER TABLE vistoria.inspection_events NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspections NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_counters NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vistoria.inspection_events)
     OR EXISTS (SELECT 1 FROM vistoria.inspections)
     OR EXISTS (SELECT 1 FROM vistoria.inspection_counters) THEN
    RAISE EXCEPTION 'Rollback de create-vistoria-inspections interrompido: existem vistorias, contadores ou eventos. Decisão manual necessária sobre esses registros; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

DROP POLICY inspection_events_tenant_insert ON vistoria.inspection_events;
DROP POLICY inspection_events_tenant_select ON vistoria.inspection_events;
DROP TABLE vistoria.inspection_events;

DROP POLICY inspections_tenant_isolation ON vistoria.inspections;
DROP TRIGGER inspections_before_update ON vistoria.inspections;
DROP TRIGGER inspections_before_insert ON vistoria.inspections;
DROP TABLE vistoria.inspections;
DROP FUNCTION vistoria.inspections_before_update();
DROP FUNCTION vistoria.inspections_before_insert();

DROP POLICY inspection_counters_tenant_isolation ON vistoria.inspection_counters;
DROP TABLE vistoria.inspection_counters;

DROP FUNCTION vistoria.is_clean_text(text, integer);

ALTER TABLE vistoria.inspection_types DROP CONSTRAINT inspection_types_tenant_id_id_key;
