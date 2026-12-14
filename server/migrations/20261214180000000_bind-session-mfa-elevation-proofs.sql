-- Up Migration
--
-- P1.5.2.5.2 (vinculação das provas) — a sessão criada pelo login com MFA guarda a prova que a originou, e
-- cada elevação MFA aponta para a prova dela. Ver docs/backend-mfa.md, "Elevação MFA e sessões".
--
-- 1. Sessão nascida do login com MFA (iam.sessions):
--    - mfa_challenge_id, mfa_factor_id e exatamente uma prova (mfa_totp_step OU mfa_recovery_code_id), com FKs
--      compostas pela conta. Sem prova: os quatro nulos (sessão convencional, ou sucessora de rotação/troca de
--      empresa, que copia mfa_verified_at mas NUNCA estas referências).
--    - A CRIAÇÃO da sessão CONSOME o desafio (gatilho): o desafio precisa ser de login, da conta, ainda não
--      consumido nem encerrado (o gatilho do desafio confere prazo e tentativas). Assim a sessão nasce, por
--      construção, do consumo daquele desafio, na mesma instrução: um desafio consumido por outra transação,
--      ou já usado por outra sessão, é recusado.
--    - Prova: fator ATIVO da conta; passo TOTP = last_used_step, ou código de recuperação do mesmo fator usado
--      e não revogado; gravados no banco NESTA transação ou depois do início dela (>= now()) e há no máximo
--      30 s.
--    - Uso único: UNIQUE (mfa_challenge_id), UNIQUE (mfa_factor_id, mfa_totp_step), UNIQUE (mfa_recovery_code_id).
--    - Referências imutáveis depois da criação.
-- 2. Elevação (iam.session_mfa_elevations): factor_id e a prova da fonte (totp_step, recovery_code_id,
--    login_challenge_id), FKs compostas pela conta, CHECK por fonte e uso único (factor_id, totp_step),
--    (recovery_code_id), (login_challenge_id). Fonte 'login': IGUALDADE exata com a prova gravada na sessão
--    (desafio, fator e passo ou código), mais a recência de 30 s como proteção adicional.
-- 3. FKs das provas (sessões e elevações → fatores, códigos, desafios): DEFERRABLE INITIALLY DEFERRED. A
--    verificação acontece no COMMIT, depois de todas as cascatas da exclusão de uma conta, qualquer que seja a
--    ordem dos gatilhos internos. Uma prova referenciada continua impossível de apagar sozinha: o COMMIT falha
--    (23503).
--
-- Alvos das FKs compostas: UNIQUE (account_id, id) em iam.mfa_recovery_codes e iam.mfa_challenges (novos;
-- id já é único).
--
-- Ordem de travas: desafio → conta (só cadastro) → fator → códigos → sessão → elevação. O consumo do desafio no
-- gatilho da sessão trava a linha do desafio, que o serviço já travou antes (FOR NO KEY UPDATE); as FKs tomam
-- KEY SHARE. Nenhuma inversão.
--
-- Limite: o banco não confere o código TOTP (o segredo é cifrado com chaves da API). Isto protege contra erro
-- da aplicação; NÃO contra uma API comprometida.
--
-- Privilégios: sessões continuam com INSERT na tabela (as colunas novas entram nele) e SEM UPDATE nelas;
-- elevações ganham INSERT só nas quatro colunas da prova. O consumo feito pelo gatilho usa o UPDATE (consumed_at)
-- que o papel já tem em iam.mfa_challenges. Nada de SECURITY DEFINER.
--
-- Recusa (nada é apagado) se já houver elevação gravada: ela não teria prova.

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.session_mfa_elevations) THEN
    RAISE EXCEPTION 'bind-session-mfa-elevation-proofs interrompida: existem elevações sem prova vinculada (prazo máximo de 15 min; aguarde ou decida manualmente). Nada foi alterado.';
  END IF;
END
$$;

ALTER TABLE iam.mfa_recovery_codes ADD CONSTRAINT mfa_recovery_codes_account_id_id_key UNIQUE (account_id, id);
ALTER TABLE iam.mfa_challenges ADD CONSTRAINT mfa_challenges_account_id_id_key UNIQUE (account_id, id);

-- ---------------------------------------------------------------------------
-- 1. Sessão nascida do login com MFA
-- ---------------------------------------------------------------------------

ALTER TABLE iam.sessions
  ADD COLUMN mfa_challenge_id uuid,
  ADD COLUMN mfa_factor_id uuid,
  ADD COLUMN mfa_totp_step bigint,
  ADD COLUMN mfa_recovery_code_id uuid,
  ADD CONSTRAINT sessions_mfa_challenge_fkey
    FOREIGN KEY (account_id, mfa_challenge_id) REFERENCES iam.mfa_challenges (account_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT sessions_mfa_factor_fkey
    FOREIGN KEY (account_id, mfa_factor_id) REFERENCES iam.mfa_totp_factors (account_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT sessions_mfa_recovery_code_fkey
    FOREIGN KEY (account_id, mfa_recovery_code_id) REFERENCES iam.mfa_recovery_codes (account_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT sessions_mfa_totp_step_check CHECK (mfa_totp_step IS NULL OR mfa_totp_step >= 0),
  ADD CONSTRAINT sessions_mfa_proof_check CHECK (
    (mfa_challenge_id IS NULL AND mfa_factor_id IS NULL AND mfa_totp_step IS NULL AND mfa_recovery_code_id IS NULL)
    OR (mfa_challenge_id IS NOT NULL AND mfa_factor_id IS NOT NULL AND mfa_verified_at IS NOT NULL
        AND ((mfa_totp_step IS NULL) <> (mfa_recovery_code_id IS NULL)))
  ),
  ADD CONSTRAINT sessions_mfa_challenge_key UNIQUE (mfa_challenge_id),
  ADD CONSTRAINT sessions_mfa_totp_step_key UNIQUE (mfa_factor_id, mfa_totp_step),
  ADD CONSTRAINT sessions_mfa_recovery_code_key UNIQUE (mfa_recovery_code_id);

COMMENT ON COLUMN iam.sessions.mfa_challenge_id IS
  'Desafio de login consumido pela CRIAÇÃO desta sessão (gatilho), com a prova em mfa_factor_id e mfa_totp_step ou mfa_recovery_code_id. Nunca copiado em rotação ou troca de empresa.';

CREATE FUNCTION iam.sessions_mfa_proof() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Prova recente: gravada nesta transação (ou depois do início dela) e há no máximo 30 s (relógio do banco).
  started timestamptz := now();
  recent timestamptz := clock_timestamp() - interval '30 seconds';
  consumed integer;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.mfa_challenge_id, NEW.mfa_factor_id, NEW.mfa_totp_step, NEW.mfa_recovery_code_id)
       IS DISTINCT FROM (OLD.mfa_challenge_id, OLD.mfa_factor_id, OLD.mfa_totp_step, OLD.mfa_recovery_code_id) THEN
      RAISE EXCEPTION 'Prova MFA da sessão é imutável.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.mfa_challenge_id IS NULL THEN
    RETURN NEW; -- sessão sem prova (o CHECK exige os quatro campos nulos)
  END IF;

  -- Fator ATIVO da conta.
  IF NOT EXISTS (
       SELECT 1 FROM iam.mfa_totp_factors f
        WHERE f.account_id = NEW.account_id AND f.id = NEW.mfa_factor_id AND f.status = 'active'
     ) THEN
    RAISE EXCEPTION 'Sessão com MFA exige o fator ATIVO da própria conta.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.mfa_totp_step IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM iam.mfa_totp_factors f
        WHERE f.account_id = NEW.account_id AND f.id = NEW.mfa_factor_id
          AND f.last_used_step = NEW.mfa_totp_step AND f.last_used_at >= started AND f.last_used_at >= recent
     ) THEN
    RAISE EXCEPTION 'Prova TOTP da sessão ausente, diferente do último passo gravado ou fora desta transação.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.mfa_recovery_code_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM iam.mfa_recovery_codes c
        WHERE c.account_id = NEW.account_id AND c.id = NEW.mfa_recovery_code_id AND c.factor_id = NEW.mfa_factor_id
          AND c.used_at IS NOT NULL AND c.revoked_at IS NULL AND c.used_at >= started AND c.used_at >= recent
     ) THEN
    RAISE EXCEPTION 'Prova por código de recuperação da sessão ausente, não consumida ou fora desta transação.' USING ERRCODE = 'check_violation';
  END IF;

  -- A criação da sessão CONSOME o desafio de login da conta (o gatilho do desafio confere prazo e tentativas e
  -- carimba consumed_at). Já consumido, encerrado, de outra finalidade ou de outra conta: nada é consumido.
  UPDATE iam.mfa_challenges c
     SET consumed_at = now()
   WHERE c.account_id = NEW.account_id AND c.id = NEW.mfa_challenge_id AND c.purpose = 'login'
     AND c.consumed_at IS NULL AND c.closed_at IS NULL;
  GET DIAGNOSTICS consumed = ROW_COUNT;
  IF consumed <> 1 THEN
    RAISE EXCEPTION 'Sessão com MFA exige desafio de login da conta ainda não consumido.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sessions_mfa_proof
  BEFORE INSERT OR UPDATE OF mfa_challenge_id, mfa_factor_id, mfa_totp_step, mfa_recovery_code_id ON iam.sessions
  FOR EACH ROW EXECUTE FUNCTION iam.sessions_mfa_proof();

-- ---------------------------------------------------------------------------
-- 2. Elevação
-- ---------------------------------------------------------------------------

ALTER TABLE iam.session_mfa_elevations
  ADD COLUMN factor_id uuid NOT NULL,
  ADD COLUMN totp_step bigint,
  ADD COLUMN recovery_code_id uuid,
  ADD COLUMN login_challenge_id uuid,
  ADD CONSTRAINT session_mfa_elevations_factor_fkey
    FOREIGN KEY (account_id, factor_id) REFERENCES iam.mfa_totp_factors (account_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT session_mfa_elevations_recovery_code_fkey
    FOREIGN KEY (account_id, recovery_code_id) REFERENCES iam.mfa_recovery_codes (account_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT session_mfa_elevations_login_challenge_fkey
    FOREIGN KEY (account_id, login_challenge_id) REFERENCES iam.mfa_challenges (account_id, id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT session_mfa_elevations_totp_step_check CHECK (totp_step IS NULL OR totp_step >= 0),
  ADD CONSTRAINT session_mfa_elevations_proof_check CHECK (
    CASE source
      WHEN 'totp' THEN totp_step IS NOT NULL AND recovery_code_id IS NULL AND login_challenge_id IS NULL
      WHEN 'recovery_code' THEN recovery_code_id IS NOT NULL AND totp_step IS NULL AND login_challenge_id IS NULL
      WHEN 'login' THEN login_challenge_id IS NOT NULL AND ((totp_step IS NULL) <> (recovery_code_id IS NULL))
      ELSE false
    END
  ),
  ADD CONSTRAINT session_mfa_elevations_totp_step_key UNIQUE (factor_id, totp_step),
  ADD CONSTRAINT session_mfa_elevations_recovery_code_key UNIQUE (recovery_code_id),
  ADD CONSTRAINT session_mfa_elevations_login_challenge_key UNIQUE (login_challenge_id);

COMMENT ON COLUMN iam.session_mfa_elevations.totp_step IS
  'Passo TOTP que originou a elevação (= last_used_step do fator, gravado há no máximo 30 s). Único por fator: um passo, uma elevação.';

CREATE FUNCTION iam.session_mfa_elevations_proof() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Janela das provas recentes, pelo relógio do banco (o mesmo que carimba last_used_at, used_at e consumed_at).
  recent timestamptz := clock_timestamp() - interval '30 seconds';
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.factor_id, NEW.totp_step, NEW.recovery_code_id, NEW.login_challenge_id)
       IS DISTINCT FROM (OLD.factor_id, OLD.totp_step, OLD.recovery_code_id, OLD.login_challenge_id) THEN
      RAISE EXCEPTION 'Prova da elevação MFA é imutável.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- Fator da MESMA conta e ATIVO.
  IF NOT EXISTS (
       SELECT 1 FROM iam.mfa_totp_factors f
        WHERE f.account_id = NEW.account_id AND f.id = NEW.factor_id AND f.status = 'active'
     ) THEN
    RAISE EXCEPTION 'Elevação MFA exige o fator ATIVO da própria conta.' USING ERRCODE = 'check_violation';
  END IF;

  -- TOTP: o passo informado é o último gravado pelo banco no fator, há no máximo 30 s.
  IF NEW.totp_step IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM iam.mfa_totp_factors f
        WHERE f.account_id = NEW.account_id AND f.id = NEW.factor_id
          AND f.last_used_step = NEW.totp_step AND f.last_used_at >= recent
     ) THEN
    RAISE EXCEPTION 'Prova TOTP da elevação ausente, diferente do último passo gravado ou antiga.' USING ERRCODE = 'check_violation';
  END IF;

  -- Código de recuperação: do mesmo fator e conta, usado (não revogado) há no máximo 30 s.
  IF NEW.recovery_code_id IS NOT NULL AND NOT EXISTS (
       SELECT 1 FROM iam.mfa_recovery_codes c
        WHERE c.account_id = NEW.account_id AND c.id = NEW.recovery_code_id AND c.factor_id = NEW.factor_id
          AND c.used_at IS NOT NULL AND c.revoked_at IS NULL AND c.used_at >= recent
     ) THEN
    RAISE EXCEPTION 'Prova por código de recuperação ausente, não consumida ou antiga.' USING ERRCODE = 'check_violation';
  END IF;

  -- Login: IGUALDADE exata com a prova gravada na sessão (desafio, fator e passo ou código), sessão com MFA de
  -- login e desafio consumido há no máximo 30 s (proteção adicional; a igualdade é a regra).
  IF NEW.source = 'login' AND NOT EXISTS (
       SELECT 1
         FROM iam.sessions s
         JOIN iam.mfa_challenges c ON c.account_id = s.account_id AND c.id = s.mfa_challenge_id
        WHERE s.id = NEW.session_id AND s.account_id = NEW.account_id
          AND s.mfa_verified_at IS NOT NULL
          AND s.mfa_challenge_id = NEW.login_challenge_id
          AND s.mfa_factor_id = NEW.factor_id
          AND s.mfa_totp_step IS NOT DISTINCT FROM NEW.totp_step
          AND s.mfa_recovery_code_id IS NOT DISTINCT FROM NEW.recovery_code_id
          AND c.consumed_at IS NOT NULL AND c.consumed_at >= recent
     ) THEN
    RAISE EXCEPTION 'Elevação de login exige a mesma prova gravada na sessão nascida do desafio.' USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$;

-- Nome posterior a session_mfa_elevations_guard: os gatilhos BEFORE disparam em ordem alfabética, então a
-- guarda (sessão ativa travada, created_at do banco) roda antes da conferência da prova.
CREATE TRIGGER session_mfa_elevations_proof
  BEFORE INSERT OR UPDATE ON iam.session_mfa_elevations
  FOR EACH ROW EXECUTE FUNCTION iam.session_mfa_elevations_proof();

GRANT INSERT (factor_id, totp_step, recovery_code_id, login_challenge_id) ON iam.session_mfa_elevations TO torres_runtime;

-- Down Migration
--
-- Recusa se existir QUALQUER elevação ou sessão com prova MFA gravada: desfazer apagaria a ligação delas com a
-- prova (decisão manual). Sem elas: revoga o INSERT das colunas da elevação e remove gatilhos, funções,
-- restrições, colunas e as chaves únicas compostas acrescentadas em códigos e desafios.

LOCK TABLE iam.sessions, iam.session_mfa_elevations IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.session_mfa_elevations)
     OR EXISTS (SELECT 1 FROM iam.sessions WHERE mfa_challenge_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Rollback de bind-session-mfa-elevation-proofs interrompido: existem elevações ou sessões com prova MFA vinculada. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

REVOKE INSERT (factor_id, totp_step, recovery_code_id, login_challenge_id) ON iam.session_mfa_elevations FROM torres_runtime;
DROP TRIGGER session_mfa_elevations_proof ON iam.session_mfa_elevations;
DROP FUNCTION iam.session_mfa_elevations_proof();

ALTER TABLE iam.session_mfa_elevations
  DROP CONSTRAINT session_mfa_elevations_login_challenge_key,
  DROP CONSTRAINT session_mfa_elevations_recovery_code_key,
  DROP CONSTRAINT session_mfa_elevations_totp_step_key,
  DROP CONSTRAINT session_mfa_elevations_proof_check,
  DROP CONSTRAINT session_mfa_elevations_totp_step_check,
  DROP CONSTRAINT session_mfa_elevations_login_challenge_fkey,
  DROP CONSTRAINT session_mfa_elevations_recovery_code_fkey,
  DROP CONSTRAINT session_mfa_elevations_factor_fkey,
  DROP COLUMN login_challenge_id,
  DROP COLUMN recovery_code_id,
  DROP COLUMN totp_step,
  DROP COLUMN factor_id;

DROP TRIGGER sessions_mfa_proof ON iam.sessions;
DROP FUNCTION iam.sessions_mfa_proof();

ALTER TABLE iam.sessions
  DROP CONSTRAINT sessions_mfa_recovery_code_key,
  DROP CONSTRAINT sessions_mfa_totp_step_key,
  DROP CONSTRAINT sessions_mfa_challenge_key,
  DROP CONSTRAINT sessions_mfa_proof_check,
  DROP CONSTRAINT sessions_mfa_totp_step_check,
  DROP CONSTRAINT sessions_mfa_recovery_code_fkey,
  DROP CONSTRAINT sessions_mfa_factor_fkey,
  DROP CONSTRAINT sessions_mfa_challenge_fkey,
  DROP COLUMN mfa_recovery_code_id,
  DROP COLUMN mfa_totp_step,
  DROP COLUMN mfa_factor_id,
  DROP COLUMN mfa_challenge_id;

ALTER TABLE iam.mfa_challenges DROP CONSTRAINT mfa_challenges_account_id_id_key;
ALTER TABLE iam.mfa_recovery_codes DROP CONSTRAINT mfa_recovery_codes_account_id_id_key;
