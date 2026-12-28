-- Up Migration
--
-- Bloco 4A — emissões de laudo: o que liga o PDF no armazenamento ao registro no banco. Ver docs/laudo-oficial.md
-- ("Emissão interrompida e conciliação") e docs/backend-database-roles.md (torres_maintenance).
--
-- A emissão é gravada e confirmada ANTES de o PDF ir para o armazenamento (como a foto pendente da P1.6.7). Assim
-- nenhum PDF fica sem registro, mesmo que o processo caia, e o resultado de um COMMIT sem resposta pode ser
-- conferido depois. O id é o do laudo.
--
-- Estados:
-- - pending:   resultado ainda não apurado. Nada pode ser apagado;
-- - confirmed: gravado na MESMA transação do laudo. Existe laudo com este id;
-- - discarded: comprovadamente sem laudo, e sem arquivo no armazenamento;
-- - orphaned:  comprovadamente sem laudo, mas com arquivo PRESERVADO. A remoção é decisão manual.
--
-- Quem emite mantém a linha bloqueada do começo ao fim da transação: conseguir bloqueá-la prova que a emissão
-- terminou. Os gatilhos recusam `confirmed` sem laudo e `discarded`/`orphaned` com laudo.
--
-- file_status é a conferência periódica do PDF de laudo emitido (existe, tamanho e SHA-256). O laudo não muda.
-- torres_maintenance passa a ler a identificação e a integridade dos laudos; nada do conteúdo, código ou autor.

CREATE TABLE vistoria.inspection_laudo_emissions (
  id                      uuid        PRIMARY KEY,
  tenant_id               uuid        NOT NULL,
  inspection_id           uuid        NOT NULL,
  object_key              text        NOT NULL,
  requested_by_account_id uuid        NOT NULL,
  state                   text        NOT NULL DEFAULT 'pending',
  created_at              timestamptz NOT NULL DEFAULT now(),
  settled_at              timestamptz,
  file_status             text,
  file_checked_at         timestamptz,
  check_attempts          integer     NOT NULL DEFAULT 0,
  next_check_at           timestamptz,
  last_failure            text,

  CONSTRAINT inspection_laudo_emissions_object_key_key UNIQUE (object_key),
  CONSTRAINT inspection_laudo_emissions_inspection_fkey
    FOREIGN KEY (tenant_id, inspection_id) REFERENCES vistoria.inspections (tenant_id, id) ON DELETE RESTRICT,
  CONSTRAINT inspection_laudo_emissions_requested_by_membership_fkey
    FOREIGN KEY (requested_by_account_id, tenant_id) REFERENCES iam.memberships (account_id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT inspection_laudo_emissions_object_key_check CHECK (
    object_key = 'tenants/' || tenant_id::text || '/inspections/' || inspection_id::text || '/laudos/' || id::text || '.pdf'
  ),
  CONSTRAINT inspection_laudo_emissions_state_check CHECK (state IN ('pending', 'confirmed', 'discarded', 'orphaned')),
  CONSTRAINT inspection_laudo_emissions_settled_check CHECK ((state = 'pending') = (settled_at IS NULL)),
  CONSTRAINT inspection_laudo_emissions_file_status_check CHECK (
    (file_status IS NULL OR (file_status IN ('ok', 'missing', 'corrupt') AND state = 'confirmed'))
    AND (file_status IS NULL) = (file_checked_at IS NULL)
  ),
  CONSTRAINT inspection_laudo_emissions_check_attempts_check CHECK (check_attempts >= 0),
  CONSTRAINT inspection_laudo_emissions_last_failure_check CHECK (
    last_failure IS NULL OR last_failure IN ('unavailable', 'rejected', 'integrity', 'unexpected')
  )
);

CREATE INDEX inspection_laudo_emissions_pending_idx ON vistoria.inspection_laudo_emissions (tenant_id, created_at) WHERE state = 'pending';
CREATE INDEX inspection_laudo_emissions_audit_idx ON vistoria.inspection_laudo_emissions (tenant_id, file_checked_at NULLS FIRST) WHERE state = 'confirmed';

-- Laudos já emitidos entram como confirmados. NO FORCE só para esta leitura (o dono não veria as linhas sem o
-- contexto da empresa); o FORCE volta em seguida, na mesma transação.
ALTER TABLE vistoria.inspection_laudos NO FORCE ROW LEVEL SECURITY;
INSERT INTO vistoria.inspection_laudo_emissions (id, tenant_id, inspection_id, object_key, requested_by_account_id, state, created_at, settled_at)
SELECT id, tenant_id, inspection_id, object_key, issued_by_account_id, 'confirmed', issued_at, issued_at FROM vistoria.inspection_laudos;
ALTER TABLE vistoria.inspection_laudos FORCE ROW LEVEL SECURITY;

-- SECURITY INVOKER: a leitura do laudo passa pela RLS da empresa do contexto.
CREATE FUNCTION vistoria.inspection_laudo_emissions_before_write() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  has_laudo boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'pending' OR NEW.file_status IS NOT NULL OR NEW.check_attempts <> 0 OR NEW.next_check_at IS NOT NULL OR NEW.last_failure IS NOT NULL THEN
      RAISE EXCEPTION 'Emissão de laudo nasce pendente.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := now();
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id
     OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
     OR NEW.inspection_id IS DISTINCT FROM OLD.inspection_id
     OR NEW.object_key IS DISTINCT FROM OLD.object_key
     OR NEW.requested_by_account_id IS DISTINCT FROM OLD.requested_by_account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at
     OR NEW.settled_at IS DISTINCT FROM OLD.settled_at THEN
    RAISE EXCEPTION 'Identificação da emissão é imutável.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.check_attempts < OLD.check_attempts THEN
    RAISE EXCEPTION 'Tentativas de conferência não diminuem.' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.state IS DISTINCT FROM OLD.state THEN
    IF NOT (OLD.state = 'pending' OR (OLD.state = 'orphaned' AND NEW.state = 'discarded')) THEN
      RAISE EXCEPTION 'Resultado da emissão já apurado.' USING ERRCODE = 'check_violation';
    END IF;
    SELECT EXISTS (
      SELECT 1 FROM vistoria.inspection_laudos l
       WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.id AND l.object_key = NEW.object_key
    ) INTO has_laudo;
    IF (NEW.state = 'confirmed') IS DISTINCT FROM has_laudo THEN
      RAISE EXCEPTION 'Estado da emissão contradiz o laudo registrado.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.settled_at := now();
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER inspection_laudo_emissions_before_write
  BEFORE INSERT OR UPDATE ON vistoria.inspection_laudo_emissions
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_laudo_emissions_before_write();

CREATE FUNCTION vistoria.inspection_laudo_emissions_reject_delete() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'Exclusão da emissão de laudo não é permitida.' USING ERRCODE = 'restrict_violation';
END;
$$;

CREATE TRIGGER inspection_laudo_emissions_before_delete
  BEFORE DELETE ON vistoria.inspection_laudo_emissions
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_laudo_emissions_reject_delete();
CREATE TRIGGER inspection_laudo_emissions_before_truncate
  BEFORE TRUNCATE ON vistoria.inspection_laudo_emissions
  FOR EACH STATEMENT EXECUTE FUNCTION vistoria.reject_truncate();

ALTER TABLE vistoria.inspection_laudo_emissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_laudo_emissions FORCE ROW LEVEL SECURITY;
CREATE POLICY inspection_laudo_emissions_tenant_select ON vistoria.inspection_laudo_emissions
  FOR SELECT
  USING (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_laudo_emissions_tenant_insert ON vistoria.inspection_laudo_emissions
  FOR INSERT
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));
CREATE POLICY inspection_laudo_emissions_tenant_update ON vistoria.inspection_laudo_emissions
  FOR UPDATE
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

COMMENT ON TABLE vistoria.inspection_laudo_emissions IS
  'Emissões de laudo, gravadas antes do PDF: estado (pendente, confirmada, descartada, órfã com arquivo preservado) e conferência periódica do arquivo. Sem exclusão física.';

-- API: registra a emissão e apura o resultado. A conferência do arquivo é só da manutenção.
GRANT SELECT, INSERT (id, tenant_id, inspection_id, object_key, requested_by_account_id), UPDATE (state) ON vistoria.inspection_laudo_emissions TO torres_runtime;

GRANT SELECT (id, tenant_id, inspection_id, object_key, state, created_at, file_status, file_checked_at, check_attempts, next_check_at, last_failure) ON vistoria.inspection_laudo_emissions TO torres_maintenance;
GRANT UPDATE (state, file_status, file_checked_at, check_attempts, next_check_at, last_failure) ON vistoria.inspection_laudo_emissions TO torres_maintenance;
GRANT SELECT (id, tenant_id, object_key, size_bytes, sha256) ON vistoria.inspection_laudos TO torres_maintenance;

-- Down Migration
--
-- Recusa enquanto houver emissão sem laudo: só este registro aponta para o PDF preservado. As confirmadas podem ser
-- refeitas a partir dos laudos.

ALTER TABLE vistoria.inspection_laudo_emissions NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vistoria.inspection_laudo_emissions WHERE state IN ('pending', 'orphaned')) THEN
    RAISE EXCEPTION 'Rollback de create-vistoria-laudo-emissions interrompido: existem emissões pendentes ou órfãs. Decisão manual necessária; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

REVOKE SELECT (id, tenant_id, object_key, size_bytes, sha256) ON vistoria.inspection_laudos FROM torres_maintenance;
REVOKE UPDATE (state, file_status, file_checked_at, check_attempts, next_check_at, last_failure) ON vistoria.inspection_laudo_emissions FROM torres_maintenance;
REVOKE SELECT (id, tenant_id, inspection_id, object_key, state, created_at, file_status, file_checked_at, check_attempts, next_check_at, last_failure) ON vistoria.inspection_laudo_emissions FROM torres_maintenance;
REVOKE SELECT, INSERT (id, tenant_id, inspection_id, object_key, requested_by_account_id), UPDATE (state) ON vistoria.inspection_laudo_emissions FROM torres_runtime;

DROP TABLE vistoria.inspection_laudo_emissions;
DROP FUNCTION vistoria.inspection_laudo_emissions_reject_delete();
DROP FUNCTION vistoria.inspection_laudo_emissions_before_write();
