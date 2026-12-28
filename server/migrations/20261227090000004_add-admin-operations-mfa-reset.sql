-- Up Migration
--
-- Recuperação administrativa do MFA e trilha das operações administrativas. Ver docs/backend-mfa.md, "Recuperação
-- administrativa do MFA", e docs/backend-production-config.md, "Administração inicial".
--
-- 1. iam.admin_operations: trilha própria e só de acréscimo (recuperação de MFA e concessão de administrador), com quem
--    executou, quem autorizou ou solicitou, motivo, alvo e resultado, inclusive recusas e falhas. Nenhum papel além do
--    dono a lê ou grava. O registro 'completed' só é aceito se o BANCO confirmar:
--    - na gravação: no modo standard, o emissor é administrador ativo da plataforma, diferente do alvo, e o passo TOTP
--      dele foi consumido NESTA transação; no modo emergency, não existe outro administrador com MFA ativo;
--    - no COMMIT: os efeitos existem de fato (fator desativado, códigos, sessões e desafios encerrados, autorização de
--      primeiro acesso emitida). Se faltar um deles, a transação inteira é desfeita.
-- 2. Fator ATIVO só é desativado pelo dono do banco. Antes, torres_runtime conseguia por SQL direto (a API nunca fez
--    isso). O banco grava 'mfa_disabled' em toda desativação de fator ativo.
-- 3. Desafio ainda válido passa a poder ser encerrado, mas só dentro de uma recuperação concluída na mesma transação.
-- 4. Autorização emitida por administrador passa a poder ser revogada sem autor, mas só dentro de uma recuperação
--    EMERGENCIAL da mesma conta. Sem isso, a autorização antiga impediria a recuperação do último administrador.
--
-- Limites: o banco não confere a senha nem o código TOTP em si (é o comando, na mesma transação), nem a identidade de uma
-- pessoa: executed_by, requested_by e identity_check são declarações do operador. O dono pode desligar gatilhos.
--
-- Nenhum privilégio novo. Sem SECURITY DEFINER. ACCESS EXCLUSIVE em quatro tabelas: aplicar com a API parada.

LOCK TABLE iam.mfa_totp_factors, iam.mfa_challenges, iam.mfa_bootstrap_authorizations, iam.auth_events IN ACCESS EXCLUSIVE MODE;

-- ---------------------------------------------------------------------------
-- 1. Trilha
-- ---------------------------------------------------------------------------
CREATE TABLE iam.admin_operations (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Liga o registro de início ao de resultado. Início sem resultado = a conexão caiu; conferir o estado real.
  operation_id         uuid        NOT NULL,
  operation            text        NOT NULL,
  mode                 text        NOT NULL,
  outcome              text        NOT NULL,
  refusal_code         text,
  -- Sem FK: a trilha sobrevive à exclusão das contas.
  target_account_id    uuid,
  issued_by_account_id uuid,
  executed_by          text        NOT NULL,
  requested_by         text,
  identity_check       text,
  reason               text,
  transaction_id       xid8        NOT NULL,
  created_at           timestamptz NOT NULL,

  CONSTRAINT admin_operations_operation_check CHECK (operation IN ('mfa_reset', 'platform_admin_grant')),
  CONSTRAINT admin_operations_mode_check CHECK (
    CASE mode
      WHEN 'standard' THEN requested_by IS NULL AND identity_check IS NULL
      WHEN 'emergency' THEN operation = 'mfa_reset' AND issued_by_account_id IS NULL
      ELSE false
    END
  ),
  CONSTRAINT admin_operations_outcome_check CHECK (
    CASE
      WHEN outcome IN ('started', 'completed') THEN
        refusal_code IS NULL AND target_account_id IS NOT NULL AND reason IS NOT NULL
        AND CASE mode WHEN 'standard' THEN issued_by_account_id IS NOT NULL ELSE requested_by IS NOT NULL AND identity_check IS NOT NULL END
      WHEN outcome IN ('refused', 'failed') THEN refusal_code IS NOT NULL
      ELSE false
    END
  ),
  CONSTRAINT admin_operations_refusal_code_check CHECK (refusal_code ~ '^[a-z][a-z_]{2,63}$'),
  CONSTRAINT admin_operations_not_self_issued_check CHECK (issued_by_account_id <> target_account_id OR outcome IN ('refused', 'failed')),
  CONSTRAINT admin_operations_text_check CHECK (
    char_length(executed_by) BETWEEN 3 AND 120 AND executed_by = btrim(executed_by) AND executed_by !~ '[[:cntrl:]]'
    AND (requested_by IS NULL OR (char_length(requested_by) BETWEEN 3 AND 120 AND requested_by = btrim(requested_by) AND requested_by !~ '[[:cntrl:]]'))
    AND (identity_check IS NULL OR (char_length(identity_check) BETWEEN 10 AND 500 AND identity_check = btrim(identity_check) AND identity_check !~ '[[:cntrl:]]'))
    AND (reason IS NULL OR (char_length(reason) BETWEEN 10 AND 500 AND reason = btrim(reason) AND reason !~ '[[:cntrl:]]'))
  )
);

COMMENT ON TABLE iam.admin_operations IS
  'Trilha das operações administrativas (recuperação de MFA e concessão de administrador), inclusive recusas e falhas. Só acréscimo; só o dono do banco. Nunca contém senha, código ou token.';
COMMENT ON COLUMN iam.admin_operations.mode IS
  'standard = autorizada por outro administrador com senha e MFA conferidos na hora; emergency = sem outro administrador com MFA ativo.';
COMMENT ON COLUMN iam.admin_operations.identity_check IS
  'Como o operador DECLAROU ter verificado a identidade do solicitante. O sistema não confere esta declaração.';

-- Um início e um resultado por operação.
CREATE UNIQUE INDEX admin_operations_started_key ON iam.admin_operations (operation_id) WHERE outcome = 'started';
CREATE UNIQUE INDEX admin_operations_result_key ON iam.admin_operations (operation_id) WHERE outcome <> 'started';
CREATE INDEX admin_operations_target_idx ON iam.admin_operations (target_account_id, created_at);

CREATE FUNCTION iam.admin_operations_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Transação e horário nunca vêm de quem executa.
  NEW.transaction_id := pg_current_xact_id();
  NEW.created_at := clock_timestamp();
  IF NEW.outcome IS DISTINCT FROM 'completed' THEN
    RETURN NEW;
  END IF;

  IF NEW.mode = 'standard' THEN
    IF NOT EXISTS (
         SELECT 1
           FROM iam.accounts a
           JOIN iam.platform_admins pa ON pa.account_id = a.id
           JOIN iam.mfa_totp_factors f ON f.account_id = a.id
          WHERE a.id = NEW.issued_by_account_id
            AND a.status = 'active' AND (a.locked_until IS NULL OR a.locked_until <= clock_timestamp())
            AND pa.status = 'active'
            AND f.status = 'active' AND f.last_used_transaction_id = pg_current_xact_id()
       ) THEN
      RAISE EXCEPTION 'Operação administrativa exige emissor autorizado, com o MFA conferido nesta transação.' USING ERRCODE = 'check_violation';
    END IF;
  ELSIF EXISTS (
          SELECT 1
            FROM iam.accounts a
            JOIN iam.platform_admins pa ON pa.account_id = a.id
            JOIN iam.mfa_totp_factors f ON f.account_id = a.id
           WHERE a.id <> NEW.target_account_id AND a.status = 'active' AND pa.status = 'active' AND f.status = 'active'
        ) THEN
    RAISE EXCEPTION 'Recuperação emergencial recusada: existe outro administrador com MFA ativo.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER admin_operations_guard
  BEFORE INSERT ON iam.admin_operations
  FOR EACH ROW EXECUTE FUNCTION iam.admin_operations_guard();

-- No COMMIT: 'completed' só vale com todos os efeitos.
CREATE FUNCTION iam.admin_operations_effects() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  complete boolean;
BEGIN
  SELECT count(*) = 1 INTO complete
    FROM iam.mfa_bootstrap_authorizations b
   WHERE b.account_id = NEW.target_account_id AND b.consumed_at IS NULL AND b.revoked_at IS NULL
     AND b.created_at = now() AND b.issued_by_account_id IS NOT DISTINCT FROM NEW.issued_by_account_id;

  complete := complete
    AND NOT EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = NEW.target_account_id AND f.status <> 'disabled');

  IF NEW.operation = 'mfa_reset' THEN
    complete := complete
      AND EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = NEW.target_account_id AND f.confirmed_at IS NOT NULL AND f.disabled_at >= now())
      AND NOT EXISTS (SELECT 1 FROM iam.mfa_recovery_codes c WHERE c.account_id = NEW.target_account_id AND c.used_at IS NULL AND c.revoked_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM iam.sessions s WHERE s.account_id = NEW.target_account_id AND s.revoked_at IS NULL AND s.created_at < now())
      AND NOT EXISTS (
        SELECT 1 FROM iam.mfa_challenges c
         WHERE c.account_id = NEW.target_account_id AND c.consumed_at IS NULL AND c.closed_at IS NULL AND c.expires_at >= now() AND c.created_at < now()
      );
  ELSE
    complete := complete AND EXISTS (
      SELECT 1 FROM iam.platform_admins pa
       WHERE pa.account_id = NEW.target_account_id AND pa.status = 'active' AND pa.granted_by = NEW.issued_by_account_id AND pa.granted_at = now()
    );
  END IF;

  IF complete IS NOT TRUE THEN
    RAISE EXCEPTION 'Operação administrativa registrada como concluída sem todos os efeitos.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END;
$$;

CREATE CONSTRAINT TRIGGER admin_operations_effects
  AFTER INSERT ON iam.admin_operations
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.outcome = 'completed')
  EXECUTE FUNCTION iam.admin_operations_effects();

CREATE FUNCTION iam.admin_operations_append_only() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RAISE EXCEPTION 'A trilha administrativa é só de acréscimo.' USING ERRCODE = 'insufficient_privilege';
END;
$$;

CREATE TRIGGER admin_operations_append_only
  BEFORE UPDATE OR DELETE ON iam.admin_operations
  FOR EACH ROW EXECUTE FUNCTION iam.admin_operations_append_only();
CREATE TRIGGER admin_operations_no_truncate
  BEFORE TRUNCATE ON iam.admin_operations
  FOR EACH STATEMENT EXECUTE FUNCTION iam.admin_operations_append_only();

-- Recuperação já aceita nesta transação? Chamada por gatilhos que rodam com o papel de quem executa: quem não lê a
-- trilha (a API) recebe false, nunca um erro de privilégio.
CREATE FUNCTION iam.mfa_reset_in_progress(target uuid, only_mode text DEFAULT NULL) RETURNS boolean
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT has_table_privilege(current_user, 'iam.admin_operations', 'SELECT') THEN
    RETURN false;
  END IF;
  RETURN EXISTS (
    SELECT 1 FROM iam.admin_operations o
     WHERE o.operation = 'mfa_reset' AND o.outcome = 'completed' AND o.target_account_id = target
       AND o.transaction_id = pg_current_xact_id() AND (only_mode IS NULL OR o.mode = only_mode)
  );
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Desativação de fator ativo
-- ---------------------------------------------------------------------------
CREATE FUNCTION iam.mfa_totp_factors_deactivation_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (SELECT pg_has_role(current_user, c.relowner, 'USAGE') FROM pg_class c WHERE c.oid = TG_RELID) IS NOT TRUE THEN
    RAISE EXCEPTION 'Fator TOTP ativo só é desativado pela recuperação administrativa.' USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_totp_factors_deactivation_guard
  BEFORE UPDATE ON iam.mfa_totp_factors
  FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'disabled')
  EXECUTE FUNCTION iam.mfa_totp_factors_deactivation_guard();

CREATE FUNCTION iam.mfa_totp_factors_deactivation_event() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO iam.auth_events (account_id, event) VALUES (NEW.account_id, 'mfa_disabled');
  RETURN NULL;
END;
$$;

CREATE TRIGGER mfa_totp_factors_deactivation_event
  AFTER UPDATE ON iam.mfa_totp_factors
  FOR EACH ROW WHEN (OLD.status = 'active' AND NEW.status = 'disabled')
  EXECUTE FUNCTION iam.mfa_totp_factors_deactivation_event();

-- ---------------------------------------------------------------------------
-- 3. Encerramento de desafio ainda válido (única diferença: a condição da recuperação)
-- ---------------------------------------------------------------------------
ALTER TABLE iam.mfa_challenges
  DROP CONSTRAINT mfa_challenges_closed_check,
  ADD CONSTRAINT mfa_challenges_closed_check CHECK (closed_at IS NULL OR (consumed_at IS NULL AND closed_at >= created_at));

CREATE OR REPLACE FUNCTION iam.mfa_challenges_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ts timestamptz := clock_timestamp();
  bootstrap_open boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.attempt_count <> 0 OR NEW.consumed_at IS NOT NULL OR NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Desafio de MFA nasce sem tentativas, consumo ou encerramento.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_at > ts THEN
      RAISE EXCEPTION 'Desafio de MFA com data de criação no futuro.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.bootstrap_id IS NOT NULL THEN
      -- FOR SHARE conflita com a trava de quem revoga ou consome a autorização: espera e relê o estado atual.
      SELECT b.consumed_at IS NULL AND b.revoked_at IS NULL AND ts <= b.expires_at INTO bootstrap_open
        FROM iam.mfa_bootstrap_authorizations b
       WHERE b.account_id = NEW.account_id AND b.id = NEW.bootstrap_id
         FOR SHARE;
      IF bootstrap_open IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Autorização de bootstrap inexistente, expirada, consumida ou revogada.' USING ERRCODE = 'check_violation';
      END IF;
      -- Desafio anterior desta autorização que EXPIROU sem consumo: encerrado agora (libera a vaga do índice
      -- único). Um anterior ainda válido continua ocupando a vaga: o novo é recusado.
      UPDATE iam.mfa_challenges c
         SET closed_at = ts
       WHERE c.bootstrap_id = NEW.bootstrap_id AND c.consumed_at IS NULL AND c.closed_at IS NULL AND c.expires_at < ts;
      IF EXISTS (SELECT 1 FROM iam.mfa_challenges c
                  WHERE c.bootstrap_id = NEW.bootstrap_id AND c.consumed_at IS NULL AND c.closed_at IS NULL) THEN
        RAISE EXCEPTION 'Já existe um desafio de cadastro válido para esta autorização.' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.account_id, NEW.purpose, NEW.token_hash, NEW.bootstrap_id, NEW.created_at, NEW.expires_at, NEW.ip_hash, NEW.user_agent_hash)
     IS DISTINCT FROM (OLD.id, OLD.account_id, OLD.purpose, OLD.token_hash, OLD.bootstrap_id, OLD.created_at, OLD.expires_at, OLD.ip_hash, OLD.user_agent_hash) THEN
    RAISE EXCEPTION 'Desafio de MFA é imutável.' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.consumed_at IS NOT NULL OR OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Desafio de MFA já consumido ou encerrado.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.closed_at IS NOT NULL THEN
    -- Encerrar: só o desafio EXPIRADO e não consumido, sem outra alteração; ou o ainda válido, na recuperação da conta.
    IF (ts <= OLD.expires_at AND NOT iam.mfa_reset_in_progress(OLD.account_id)) OR NEW.consumed_at IS NOT NULL OR NEW.attempt_count <> OLD.attempt_count THEN
      RAISE EXCEPTION 'Só um desafio expirado e não consumido pode ser encerrado, sem outra alteração.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.closed_at := ts;
    RETURN NEW;
  END IF;
  IF ts > OLD.expires_at THEN
    RAISE EXCEPTION 'Desafio de MFA expirado.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempt_count NOT IN (OLD.attempt_count, OLD.attempt_count + 1) THEN
    RAISE EXCEPTION 'Tentativas do desafio só avançam de uma em uma.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.consumed_at IS NOT NULL THEN
    IF OLD.attempt_count >= 5 OR NEW.attempt_count <> OLD.attempt_count THEN
      RAISE EXCEPTION 'Desafio de MFA sem tentativas disponíveis não pode ser consumido.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.consumed_at := ts;
  END IF;
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- 4. Revogação sem autor (única diferença: a condição da recuperação emergencial)
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION iam.mfa_bootstrap_authorizations_revoker() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_by_account_id IS NOT NULL THEN
      RAISE EXCEPTION 'Autorização de bootstrap nasce sem autor de revogação.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    IF NEW.revoked_by_account_id IS NULL THEN
      -- Pela ORIGEM imutável, não pelo emissor atual (que vira NULL se a conta emissora for excluída).
      -- Exceção: recuperação emergencial da conta, nesta transação.
      IF OLD.origin IS DISTINCT FROM 'emergency' AND NOT iam.mfa_reset_in_progress(OLD.account_id, 'emergency') THEN
        RAISE EXCEPTION 'Revogação de autorização emitida por administrador exige o autor.' USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW; -- procedimento emergencial: originalmente emitida sem emissor, revogada sem autor
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM iam.accounts a JOIN iam.platform_admins pa ON pa.account_id = a.id
          WHERE a.id = NEW.revoked_by_account_id AND a.status = 'active' AND pa.status = 'active'
            AND EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active')
       ) THEN
      RAISE EXCEPTION 'Só administrador ativo da plataforma, com MFA ativo, revoga autorização de bootstrap.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.revoked_by_account_id IS DISTINCT FROM OLD.revoked_by_account_id
     AND NOT (NEW.revoked_by_account_id IS NULL AND pg_trigger_depth() > 1) THEN
    RAISE EXCEPTION 'Autor da revogação é definido só na revogação e não muda depois.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- Down Migration
--
-- Recusa se houver trilha ou desafio encerrado antes de vencer: apagar auditoria é decisão manual. Sem eles, volta ao
-- estado anterior, com as funções originais.

LOCK TABLE iam.mfa_totp_factors, iam.mfa_challenges, iam.mfa_bootstrap_authorizations, iam.admin_operations IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.admin_operations)
     OR EXISTS (SELECT 1 FROM iam.mfa_challenges WHERE closed_at <= expires_at) THEN
    RAISE EXCEPTION 'Rollback de add-admin-operations-mfa-reset interrompido: existe trilha de operações administrativas. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

CREATE OR REPLACE FUNCTION iam.mfa_bootstrap_authorizations_revoker() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_by_account_id IS NOT NULL THEN
      RAISE EXCEPTION 'Autorização de bootstrap nasce sem autor de revogação.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    IF NEW.revoked_by_account_id IS NULL THEN
      -- Pela ORIGEM imutável, não pelo emissor atual (que vira NULL se a conta emissora for excluída).
      IF OLD.origin IS DISTINCT FROM 'emergency' THEN
        RAISE EXCEPTION 'Revogação de autorização emitida por administrador exige o autor.' USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW; -- procedimento emergencial: originalmente emitida sem emissor, revogada sem autor
    END IF;
    IF NOT EXISTS (
         SELECT 1 FROM iam.accounts a JOIN iam.platform_admins pa ON pa.account_id = a.id
          WHERE a.id = NEW.revoked_by_account_id AND a.status = 'active' AND pa.status = 'active'
            AND EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active')
       ) THEN
      RAISE EXCEPTION 'Só administrador ativo da plataforma, com MFA ativo, revoga autorização de bootstrap.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.revoked_by_account_id IS DISTINCT FROM OLD.revoked_by_account_id
     AND NOT (NEW.revoked_by_account_id IS NULL AND pg_trigger_depth() > 1) THEN
    RAISE EXCEPTION 'Autor da revogação é definido só na revogação e não muda depois.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION iam.mfa_challenges_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ts timestamptz := clock_timestamp();
  bootstrap_open boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.attempt_count <> 0 OR NEW.consumed_at IS NOT NULL OR NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Desafio de MFA nasce sem tentativas, consumo ou encerramento.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_at > ts THEN
      RAISE EXCEPTION 'Desafio de MFA com data de criação no futuro.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.bootstrap_id IS NOT NULL THEN
      -- FOR SHARE conflita com a trava de quem revoga ou consome a autorização: espera e relê o estado atual.
      SELECT b.consumed_at IS NULL AND b.revoked_at IS NULL AND ts <= b.expires_at INTO bootstrap_open
        FROM iam.mfa_bootstrap_authorizations b
       WHERE b.account_id = NEW.account_id AND b.id = NEW.bootstrap_id
         FOR SHARE;
      IF bootstrap_open IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Autorização de bootstrap inexistente, expirada, consumida ou revogada.' USING ERRCODE = 'check_violation';
      END IF;
      -- Desafio anterior desta autorização que EXPIROU sem consumo: encerrado agora (libera a vaga do índice
      -- único). Um anterior ainda válido continua ocupando a vaga: o novo é recusado.
      UPDATE iam.mfa_challenges c
         SET closed_at = ts
       WHERE c.bootstrap_id = NEW.bootstrap_id AND c.consumed_at IS NULL AND c.closed_at IS NULL AND c.expires_at < ts;
      IF EXISTS (SELECT 1 FROM iam.mfa_challenges c
                  WHERE c.bootstrap_id = NEW.bootstrap_id AND c.consumed_at IS NULL AND c.closed_at IS NULL) THEN
        RAISE EXCEPTION 'Já existe um desafio de cadastro válido para esta autorização.' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.account_id, NEW.purpose, NEW.token_hash, NEW.bootstrap_id, NEW.created_at, NEW.expires_at, NEW.ip_hash, NEW.user_agent_hash)
     IS DISTINCT FROM (OLD.id, OLD.account_id, OLD.purpose, OLD.token_hash, OLD.bootstrap_id, OLD.created_at, OLD.expires_at, OLD.ip_hash, OLD.user_agent_hash) THEN
    RAISE EXCEPTION 'Desafio de MFA é imutável.' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.consumed_at IS NOT NULL OR OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Desafio de MFA já consumido ou encerrado.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.closed_at IS NOT NULL THEN
    -- Encerrar: só o desafio EXPIRADO e não consumido, sem outra alteração.
    IF ts <= OLD.expires_at OR NEW.consumed_at IS NOT NULL OR NEW.attempt_count <> OLD.attempt_count THEN
      RAISE EXCEPTION 'Só um desafio expirado e não consumido pode ser encerrado, sem outra alteração.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.closed_at := ts;
    RETURN NEW;
  END IF;
  IF ts > OLD.expires_at THEN
    RAISE EXCEPTION 'Desafio de MFA expirado.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempt_count NOT IN (OLD.attempt_count, OLD.attempt_count + 1) THEN
    RAISE EXCEPTION 'Tentativas do desafio só avançam de uma em uma.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.consumed_at IS NOT NULL THEN
    IF OLD.attempt_count >= 5 OR NEW.attempt_count <> OLD.attempt_count THEN
      RAISE EXCEPTION 'Desafio de MFA sem tentativas disponíveis não pode ser consumido.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.consumed_at := ts;
  END IF;
  RETURN NEW;
END;
$$;

ALTER TABLE iam.mfa_challenges
  DROP CONSTRAINT mfa_challenges_closed_check,
  ADD CONSTRAINT mfa_challenges_closed_check CHECK (closed_at IS NULL OR (consumed_at IS NULL AND closed_at > expires_at));

DROP TRIGGER mfa_totp_factors_deactivation_event ON iam.mfa_totp_factors;
DROP FUNCTION iam.mfa_totp_factors_deactivation_event();
DROP TRIGGER mfa_totp_factors_deactivation_guard ON iam.mfa_totp_factors;
DROP FUNCTION iam.mfa_totp_factors_deactivation_guard();
DROP FUNCTION iam.mfa_reset_in_progress(uuid, text);
DROP TABLE iam.admin_operations;
DROP FUNCTION iam.admin_operations_append_only();
DROP FUNCTION iam.admin_operations_effects();
DROP FUNCTION iam.admin_operations_guard();
