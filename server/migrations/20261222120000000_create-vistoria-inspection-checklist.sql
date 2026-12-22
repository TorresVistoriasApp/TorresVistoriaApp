-- Up Migration
--
-- P1.6.5 — checklist da vistoria (respostas por item). Ver docs/backend-business-data.md.
--
-- Decisões (aprovadas na P1.6.5):
-- - Catálogo FIXO, igual para todo tipo de vistoria: categorias e itens do legado, mantidos como constante no
--   backend (server/src/modules/vistoria/checklist/checklist-catalog.ts). Esta tabela guarda só RESPOSTAS; um
--   item sem linha está "PENDENTE". A API recusa item fora do catálogo.
-- - Uma linha por (empresa, vistoria, categoria, item), com versão PRÓPRIA (row_version): cada item é salvo
--   sozinho, com concorrência otimista, sem avançar a versão da vistoria.
-- - Mesmos status e limite de observação do legado: PENDENTE, CONFORME, NAO_CONFORME, NA; notes até 1000
--   caracteres. Diferente de is_clean_text, notes aceita quebra de linha (é texto livre de várias linhas).
-- - Só rascunho (DRAFT, não excluído) recebe respostas: conferido pela API e também aqui, no banco.
-- - Empresa, vistoria, item, criador e created_at imutáveis; versão e updated_at controlados pelo banco;
--   UPDATE sem mudança recusado (cada versão é uma alteração).
-- - Sem exclusão física (gatilho e nenhuma política de DELETE); TRUNCATE recusado.
-- - RLS ENABLE + FORCE, políticas por comando, pela empresa do contexto da transação.

CREATE TABLE vistoria.inspection_checklist_items (
  id                    uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id             uuid        NOT NULL,
  inspection_id         uuid        NOT NULL,
  category              text        NOT NULL,
  item_name             text        NOT NULL,
  status                text        NOT NULL,
  notes                 text,
  row_version           integer     NOT NULL DEFAULT 1,
  created_by_account_id uuid        NOT NULL,
  updated_by_account_id uuid        NOT NULL,
  created_at            timestamptz NOT NULL DEFAULT now(),
  updated_at            timestamptz NOT NULL DEFAULT now(),

  -- Vistoria da MESMA empresa.
  CONSTRAINT inspection_checklist_items_inspection_fkey
    FOREIGN KEY (tenant_id, inspection_id) REFERENCES vistoria.inspections (tenant_id, id) ON DELETE RESTRICT,
  -- Contas com vínculo na MESMA empresa.
  CONSTRAINT inspection_checklist_items_created_by_membership_fkey
    FOREIGN KEY (created_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT inspection_checklist_items_updated_by_membership_fkey
    FOREIGN KEY (updated_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,
  -- Um item por vistoria.
  CONSTRAINT inspection_checklist_items_item_key UNIQUE (tenant_id, inspection_id, category, item_name),

  CONSTRAINT inspection_checklist_items_category_check CHECK (category ~ '^[A-Z_]{1,40}$'),
  CONSTRAINT inspection_checklist_items_item_name_check CHECK (vistoria.is_clean_text(item_name, 120)),
  CONSTRAINT inspection_checklist_items_status_check CHECK (status IN ('PENDENTE', 'CONFORME', 'NAO_CONFORME', 'NA')),
  -- Sem espaços nas pontas, 1 a 1000 caracteres, sem caractere de controle além da quebra de linha.
  CONSTRAINT inspection_checklist_items_notes_check CHECK (
    notes IS NULL
    OR (notes = btrim(notes) AND char_length(notes) BETWEEN 1 AND 1000 AND translate(notes, E'\n', '') !~ '[[:cntrl:]]')
  ),
  CONSTRAINT inspection_checklist_items_row_version_check CHECK (row_version >= 1)
);

CREATE INDEX inspection_checklist_items_inspection_idx ON vistoria.inspection_checklist_items (tenant_id, inspection_id);

-- ---------------------------------------------------------------------------
-- Integridade: só rascunho, identidade imutável, versão e datas pelo banco
-- ---------------------------------------------------------------------------
-- SECURITY INVOKER: a leitura da vistoria passa pela RLS da empresa do contexto.
CREATE FUNCTION vistoria.inspection_checklist_items_before_write() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  inspection_status text;
  inspection_deleted boolean;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.id IS DISTINCT FROM OLD.id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.inspection_id IS DISTINCT FROM OLD.inspection_id
       OR NEW.category IS DISTINCT FROM OLD.category
       OR NEW.item_name IS DISTINCT FROM OLD.item_name
       OR NEW.created_by_account_id IS DISTINCT FROM OLD.created_by_account_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
      RAISE EXCEPTION 'Identificação do item do checklist é imutável.' USING ERRCODE = 'check_violation';
    END IF;
    IF (NEW.status, NEW.notes) IS NOT DISTINCT FROM (OLD.status, OLD.notes) THEN
      RAISE EXCEPTION 'Atualização sem alteração.' USING ERRCODE = 'check_violation';
    END IF;
  END IF;

  SELECT i.status, i.deleted_at IS NOT NULL
    INTO inspection_status, inspection_deleted
    FROM vistoria.inspections i
   WHERE i.tenant_id = NEW.tenant_id AND i.id = NEW.inspection_id;
  IF NOT FOUND OR inspection_deleted OR inspection_status IS DISTINCT FROM 'DRAFT' THEN
    RAISE EXCEPTION 'Só rascunho (DRAFT) recebe respostas do checklist.' USING ERRCODE = 'check_violation';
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

CREATE TRIGGER inspection_checklist_items_before_write
  BEFORE INSERT OR UPDATE ON vistoria.inspection_checklist_items
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_checklist_items_before_write();

CREATE FUNCTION vistoria.inspection_checklist_items_reject_delete() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Exclusão de resposta do checklist não é permitida.' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER inspection_checklist_items_before_delete
  BEFORE DELETE ON vistoria.inspection_checklist_items
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_checklist_items_reject_delete();
CREATE TRIGGER inspection_checklist_items_before_truncate
  BEFORE TRUNCATE ON vistoria.inspection_checklist_items
  FOR EACH STATEMENT EXECUTE FUNCTION vistoria.reject_truncate();

-- ---------------------------------------------------------------------------
-- RLS: políticas por comando (sem DELETE)
-- ---------------------------------------------------------------------------
ALTER TABLE vistoria.inspection_checklist_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_checklist_items FORCE ROW LEVEL SECURITY;
CREATE POLICY inspection_checklist_items_tenant_select ON vistoria.inspection_checklist_items
  FOR SELECT
  USING (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_checklist_items_tenant_insert ON vistoria.inspection_checklist_items
  FOR INSERT
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_checklist_items_tenant_update ON vistoria.inspection_checklist_items
  FOR UPDATE
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

COMMENT ON TABLE vistoria.inspection_checklist_items IS
  'Respostas do checklist da vistoria, uma linha por item do catálogo fixo (sem linha = PENDENTE). Versão própria por item; só rascunho recebe respostas; sem exclusão física.';

-- Papel de execução da API: lê, cria e altera respostas. RLS e gatilhos continuam valendo.
GRANT SELECT, INSERT, UPDATE ON vistoria.inspection_checklist_items TO torres_runtime;

-- Down Migration
--
-- Recusa se houver respostas gravadas (não apaga dados de empresa em silêncio). NO FORCE só para a verificação
-- (o dono não veria as linhas sem contexto de empresa).

ALTER TABLE vistoria.inspection_checklist_items NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vistoria.inspection_checklist_items) THEN
    RAISE EXCEPTION 'Rollback de create-vistoria-inspection-checklist interrompido: existem respostas de checklist. Decisão manual necessária; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

REVOKE SELECT, INSERT, UPDATE ON vistoria.inspection_checklist_items FROM torres_runtime;
DROP POLICY inspection_checklist_items_tenant_update ON vistoria.inspection_checklist_items;
DROP POLICY inspection_checklist_items_tenant_insert ON vistoria.inspection_checklist_items;
DROP POLICY inspection_checklist_items_tenant_select ON vistoria.inspection_checklist_items;
DROP TRIGGER inspection_checklist_items_before_truncate ON vistoria.inspection_checklist_items;
DROP TRIGGER inspection_checklist_items_before_delete ON vistoria.inspection_checklist_items;
DROP TRIGGER inspection_checklist_items_before_write ON vistoria.inspection_checklist_items;
DROP TABLE vistoria.inspection_checklist_items;
DROP FUNCTION vistoria.inspection_checklist_items_reject_delete();
DROP FUNCTION vistoria.inspection_checklist_items_before_write();
