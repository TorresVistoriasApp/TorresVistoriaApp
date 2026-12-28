-- Up Migration
--
-- Retenção dos registros temporários de MFA e de recuperação de senha: contadores mfa_* e reset_* de iam.auth_attempts e
-- desafios de MFA. Ver docs/backend-production-config.md, "Limpeza da autenticação".
--
-- Regra: saem 7 dias depois de vencer. O banco garante os dois lados:
-- 1. MÍNIMO de 48 horas depois de vencer, para QUALQUER papel (inclusive o dono), em DELETE direto. O bloqueio progressivo
--    do MFA lê as janelas das últimas 24 horas (mfa-lockout.ts): apagar antes disso o enfraqueceria. Exceção: a cascata
--    da exclusão da conta ou da autorização, que leva os desafios junto. TRUNCATE não passa por aqui, mas só o dono o tem.
-- 2. SEM DEPENDER do agendador: cada linha nova elimina até 20 vencidas há mais de 7 dias. A limpeza agendada continua
--    sendo o caminho principal; isto impede acúmulo sem limite se ela parar.
--
-- SECURITY DEFINER só nas duas funções de gatilho do item 2: torres_runtime grava os contadores e os desafios, mas não tem
-- DELETE, e não passa a ter. Não recebem parâmetro, têm prazo e quantidade fixos, search_path fixo e nenhum papel
-- consegue chamá-las diretamente (função de gatilho). SKIP LOCKED: nunca esperam outra transação.
--
-- Contadores login_*: nada muda (saem depois de vencer, só pela limpeza). Sessões e iam.auth_events: fora desta regra.
-- Nenhum privilégio novo.

CREATE OR REPLACE FUNCTION iam.auth_maintenance_limits() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  restricted boolean;
  allowed boolean := false;
BEGIN
  SELECT NOT me.rolsuper AND pg_has_role(me.oid, grp.oid, 'USAGE') INTO restricted
    FROM pg_catalog.pg_roles me, pg_catalog.pg_roles grp
   WHERE me.rolname = current_user AND grp.rolname = 'torres_auth_maintenance';

  IF restricted IS TRUE THEN
    IF TG_TABLE_NAME = 'auth_attempts' THEN
      -- Os demais contadores seguem o mínimo abaixo, que vale para todos.
      allowed := OLD.expires_at < clock_timestamp();
    ELSIF TG_TABLE_NAME = 'mfa_challenges' THEN
      allowed := OLD.expires_at < clock_timestamp() - interval '48 hours';
    ELSIF TG_TABLE_NAME = 'mfa_totp_factors' AND TG_OP = 'UPDATE' THEN
      allowed := OLD.status = 'pending' AND NEW.status = 'disabled' AND OLD.created_at < clock_timestamp() - interval '7 days';
    ELSIF TG_TABLE_NAME = 'mfa_totp_factors' THEN
      allowed := OLD.created_at < clock_timestamp() - interval '7 days';
    END IF;
    IF allowed IS NOT TRUE THEN
      RAISE EXCEPTION 'A limpeza da autenticação só alcança registros fora da retenção.' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  -- Mínimo de 48 horas depois de vencer, para QUALQUER papel.
  IF TG_TABLE_NAME = 'auth_attempts' THEN
    IF OLD.scope NOT IN ('login_email', 'login_ip') AND OLD.expires_at >= clock_timestamp() - interval '48 hours' THEN
      RAISE EXCEPTION 'Contador de tentativas ainda dentro do período mínimo de retenção.' USING ERRCODE = 'insufficient_privilege';
    END IF;
  ELSIF TG_TABLE_NAME = 'mfa_challenges' THEN
    -- Chamada aninhada: cascata da exclusão da conta ou da autorização.
    IF pg_trigger_depth() = 1 AND OLD.expires_at >= clock_timestamp() - interval '48 hours' THEN
      RAISE EXCEPTION 'Desafio de MFA ainda dentro do período mínimo de retenção.' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION iam.auth_attempts_expired_purge() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM iam.auth_attempts AS a
   WHERE (a.scope, a.key_hash, a.window_start) IN (
           SELECT x.scope, x.key_hash, x.window_start
             FROM iam.auth_attempts x
            WHERE x.scope IN ('mfa_account', 'mfa_ip', 'reset_email', 'reset_ip')
              AND x.expires_at < clock_timestamp() - interval '7 days'
            ORDER BY x.expires_at
            LIMIT 20
              FOR UPDATE SKIP LOCKED
         );
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION iam.auth_attempts_expired_purge() FROM PUBLIC;

CREATE TRIGGER auth_attempts_expired_purge
  AFTER INSERT ON iam.auth_attempts
  FOR EACH ROW WHEN (NEW.scope IN ('mfa_account', 'mfa_ip', 'reset_email', 'reset_ip'))
  EXECUTE FUNCTION iam.auth_attempts_expired_purge();

-- Desafio que é prova de sessão ou de elevação fica, como na limpeza agendada.
CREATE FUNCTION iam.mfa_challenges_expired_purge() RETURNS trigger
  LANGUAGE plpgsql
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM iam.mfa_challenges AS c
   WHERE c.id IN (
           SELECT x.id
             FROM iam.mfa_challenges x
            WHERE x.expires_at < clock_timestamp() - interval '7 days'
              AND NOT EXISTS (SELECT 1 FROM iam.sessions s WHERE s.mfa_challenge_id = x.id)
              AND NOT EXISTS (SELECT 1 FROM iam.session_mfa_elevations e WHERE e.login_challenge_id = x.id)
            ORDER BY x.expires_at
            LIMIT 20
              FOR UPDATE SKIP LOCKED
         );
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION iam.mfa_challenges_expired_purge() FROM PUBLIC;

CREATE TRIGGER mfa_challenges_expired_purge
  AFTER INSERT ON iam.mfa_challenges
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_challenges_expired_purge();

-- Down Migration
--
-- Remove a eliminação automática e devolve os limites anteriores. Linhas já excluídas não voltam.

DROP TRIGGER mfa_challenges_expired_purge ON iam.mfa_challenges;
DROP FUNCTION iam.mfa_challenges_expired_purge();
DROP TRIGGER auth_attempts_expired_purge ON iam.auth_attempts;
DROP FUNCTION iam.auth_attempts_expired_purge();

CREATE OR REPLACE FUNCTION iam.auth_maintenance_limits() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  restricted boolean;
  allowed boolean := false;
BEGIN
  SELECT NOT me.rolsuper AND pg_has_role(me.oid, grp.oid, 'USAGE') INTO restricted
    FROM pg_catalog.pg_roles me, pg_catalog.pg_roles grp
   WHERE me.rolname = current_user AND grp.rolname = 'torres_auth_maintenance';

  IF restricted IS TRUE THEN
    IF TG_TABLE_NAME = 'auth_attempts' THEN
      -- Contadores de MFA ficam: o bloqueio progressivo os lê depois de a janela expirar.
      allowed := OLD.scope IN ('login_email', 'login_ip') AND OLD.expires_at < clock_timestamp();
    ELSIF TG_TABLE_NAME = 'mfa_challenges' THEN
      allowed := OLD.expires_at < clock_timestamp() - interval '1 day';
    ELSIF TG_TABLE_NAME = 'mfa_totp_factors' AND TG_OP = 'UPDATE' THEN
      allowed := OLD.status = 'pending' AND NEW.status = 'disabled' AND OLD.created_at < clock_timestamp() - interval '7 days';
    ELSIF TG_TABLE_NAME = 'mfa_totp_factors' THEN
      allowed := OLD.created_at < clock_timestamp() - interval '7 days';
    END IF;
    IF allowed IS NOT TRUE THEN
      RAISE EXCEPTION 'A limpeza da autenticação só alcança registros fora da retenção.' USING ERRCODE = 'insufficient_privilege';
    END IF;
  END IF;

  IF TG_OP = 'DELETE' THEN
    RETURN OLD;
  END IF;
  RETURN NEW;
END;
$$;
