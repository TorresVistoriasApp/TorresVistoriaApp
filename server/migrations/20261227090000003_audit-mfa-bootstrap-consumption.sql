-- Up Migration
--
-- Auditoria do CONSUMO da autorização de bootstrap do MFA (primeiro acesso administrativo). Ver docs/backend-mfa.md,
-- "Primeiro acesso com autorização de bootstrap".
--
-- Por quê: o papel de execução já pode consumir a autorização (UPDATE (consumed_at), create-iam-mfa), mas nada grava
-- 'mfa_bootstrap_consumed': o evento existe no CHECK e a API não o insere (42501). Liberá-lo na política dos eventos da
-- API permitiria registrar um consumo que não houve, ou consumir sem registrar.
--
-- Desenho: o mesmo da revogação (require-proof-for-bootstrap-revocation, item F). Quem grava é o BANCO, no consumo:
-- - gatilho AFTER UPDATE na autorização: um evento por consumo, qualquer que seja o papel, na mesma transação. Se o
--   evento falhar, o consumo é desfeito;
-- - gatilho em iam.auth_events, só para este evento e para QUALQUER papel (inclusive o dono): recusa a gravação direta e
--   confere autorização, conta e consumo;
-- - política de INSERT própria para torres_runtime, limitada ao consumo desta transação. A dos 14 eventos não muda;
-- - o índice único que já existe (auth_events_bootstrap_authorization_key) garante um evento por autorização: consumo e
--   revogação são mutuamente exclusivos.
--
-- O evento traz a conta alvo e a autorização. Sem sessão (não existe nenhuma), sem prova de operação e sem IP: o IP
-- (hash) fica em mfa_enrollment_started e mfa_enrolled, gravados pela API na mesma operação.
--
-- Nenhum privilégio novo: o gatilho e a política leem só colunas que torres_runtime já lê, e o INSERT de tabela em
-- iam.auth_events já alcança bootstrap_authorization_id. Sem SECURITY DEFINER.
--
-- Autorizações consumidas antes desta migration ficam sem o evento; nada é preenchido retroativamente.
--
-- Pré-requisito: require-proof-for-bootstrap-revocation aplicada. ACCESS EXCLUSIVE em duas tabelas: aplicar com a API
-- parada.

LOCK TABLE iam.mfa_bootstrap_authorizations, iam.auth_events IN ACCESS EXCLUSIVE MODE;

ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_bootstrap_revocation_check,
  ADD CONSTRAINT auth_events_bootstrap_revocation_check CHECK (
    (bootstrap_authorization_id IS NULL AND operation_proof_id IS NULL)
    OR (event = 'mfa_bootstrap_revoked' AND bootstrap_authorization_id IS NOT NULL)
    OR (event = 'mfa_bootstrap_consumed' AND bootstrap_authorization_id IS NOT NULL AND operation_proof_id IS NULL)
  );

COMMENT ON COLUMN iam.auth_events.bootstrap_authorization_id IS
  'Autorização de bootstrap consumida ou revogada (só mfa_bootstrap_consumed e mfa_bootstrap_revoked; NULL em eventos anteriores à coluna). Sem FK: a auditoria sobrevive à exclusão.';

CREATE FUNCTION iam.auth_events_bootstrap_consumed_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Profundidade 1 = INSERT direto. Os dados também precisam corresponder a um consumo, e o índice único impede o
  -- segundo evento.
  IF pg_trigger_depth() < 2
     OR NEW.session_id IS NOT NULL
     OR NEW.operation_proof_id IS NOT NULL
     OR NOT EXISTS (
       SELECT 1
         FROM iam.mfa_bootstrap_authorizations b
        WHERE b.id = NEW.bootstrap_authorization_id
          AND b.account_id = NEW.account_id
          AND b.consumed_at IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'O evento mfa_bootstrap_consumed é gravado só pelo banco, no consumo da autorização.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER auth_events_bootstrap_consumed_guard
  BEFORE INSERT ON iam.auth_events
  FOR EACH ROW WHEN (NEW.event = 'mfa_bootstrap_consumed')
  EXECUTE FUNCTION iam.auth_events_bootstrap_consumed_guard();

CREATE FUNCTION iam.mfa_bootstrap_authorizations_consumption_event() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO iam.auth_events (account_id, event, bootstrap_authorization_id)
  VALUES (NEW.account_id, 'mfa_bootstrap_consumed', NEW.id);
  RETURN NULL;
END;
$$;

-- AFTER: a linha já consumida é visível para o gatilho e a política de iam.auth_events.
CREATE TRIGGER mfa_bootstrap_authorizations_consumption_event
  AFTER UPDATE ON iam.mfa_bootstrap_authorizations
  FOR EACH ROW WHEN (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL)
  EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_consumption_event();

-- consumed_at é carimbado pelo banco com clock_timestamp(): >= now() exclui consumos anteriores a esta transação.
CREATE POLICY auth_events_runtime_bootstrap_consumed ON iam.auth_events
  FOR INSERT TO torres_runtime
  WITH CHECK (
    event = 'mfa_bootstrap_consumed'
    AND session_id IS NULL
    AND operation_proof_id IS NULL
    AND EXISTS (
      SELECT 1
        FROM iam.mfa_bootstrap_authorizations b
       WHERE b.id = auth_events.bootstrap_authorization_id
         AND b.account_id = auth_events.account_id
         AND b.consumed_at >= now()
    )
  );

-- Down Migration
--
-- Recusa se existir evento de consumo com a autorização identificada: o CHECK anterior não o aceita e a ligação se
-- perderia (decisão manual). Sem eles, volta exatamente ao estado anterior; mfa-bootstrap-enrollment-repository.ts
-- passa a recusar o consumo (exige o gatilho da auditoria), então o primeiro acesso para de funcionar até o Up.

LOCK TABLE iam.mfa_bootstrap_authorizations, iam.auth_events IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.auth_events WHERE event = 'mfa_bootstrap_consumed' AND bootstrap_authorization_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Rollback de audit-mfa-bootstrap-consumption interrompido: há eventos de consumo identificados. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

DROP POLICY auth_events_runtime_bootstrap_consumed ON iam.auth_events;
DROP TRIGGER mfa_bootstrap_authorizations_consumption_event ON iam.mfa_bootstrap_authorizations;
DROP FUNCTION iam.mfa_bootstrap_authorizations_consumption_event();
DROP TRIGGER auth_events_bootstrap_consumed_guard ON iam.auth_events;
DROP FUNCTION iam.auth_events_bootstrap_consumed_guard();

ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_bootstrap_revocation_check,
  ADD CONSTRAINT auth_events_bootstrap_revocation_check CHECK (
    (bootstrap_authorization_id IS NULL AND operation_proof_id IS NULL)
    OR (event = 'mfa_bootstrap_revoked' AND bootstrap_authorization_id IS NOT NULL)
  );

COMMENT ON COLUMN iam.auth_events.bootstrap_authorization_id IS
  'Autorização de bootstrap revogada (só mfa_bootstrap_revoked; NULL em eventos anteriores à coluna). Sem FK: a auditoria sobrevive à exclusão.';
