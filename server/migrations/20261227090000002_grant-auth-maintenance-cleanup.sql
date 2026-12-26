-- Up Migration
--
-- Papel técnico da LIMPEZA da autenticação: torres_auth_maintenance (grupo NOLOGIN, provisionado FORA das migrations).
-- Ver docs/backend-production-config.md ("Limpeza da autenticação") e docs/backend-database-roles.md.
--
-- Por quê: a limpeza roda por agendador. torres_owner (dono de tudo) só pode ter credencial durante as migrations; a API
-- não tem DELETE, de propósito; torres_maintenance é das fotos. Nenhum papel existente serve sem ampliar privilégios.
--
-- Privilégios, só por coluna: o que os filtros leem, DELETE nas três tabelas e
-- - UPDATE (status) nos fatores: o cadastro pendente antigo é encerrado antes de sair (regra do gatilho existente);
-- - UPDATE (id) nos desafios: exigido pelo PostgreSQL para FOR UPDATE SKIP LOCKED. A coluna é imutável por gatilho.
-- Sem e-mail, senha, segredo do fator, hash de token, IP, sessão completa ou auditoria. key_hash (HMAC) faz parte da
-- chave primária de iam.auth_attempts e é o que identifica a linha a excluir.
--
-- O gatilho limita ESTE papel às retenções documentadas, mesmo que a credencial vaze: sem ele, DELETE e UPDATE (status)
-- permitiriam zerar o bloqueio de tentativas de MFA ou desativar o MFA de alguém. Outros papéis não são afetados.
--
-- Pré-requisito: torres_auth_maintenance precisa existir ANTES, NOLOGIN, sem atributos administrativos e sem ser membro
-- de outro papel. Senão a migration falha sem alterar nada.

DO $$
DECLARE
  cleanup_role pg_catalog.pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO cleanup_role FROM pg_catalog.pg_roles WHERE rolname = 'torres_auth_maintenance';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'O papel torres_auth_maintenance não existe. Provisione-o antes das migrations (docs/backend-database-roles.md). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
  IF cleanup_role.rolcanlogin OR cleanup_role.rolsuper OR cleanup_role.rolbypassrls OR cleanup_role.rolcreatedb
     OR cleanup_role.rolcreaterole OR cleanup_role.rolreplication THEN
    RAISE EXCEPTION 'torres_auth_maintenance precisa ser NOLOGIN e sem atributos administrativos. Nada foi alterado.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = cleanup_role.oid) THEN
    RAISE EXCEPTION 'torres_auth_maintenance não pode ser membro de outro papel. Nada foi alterado.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
END
$$;

CREATE FUNCTION iam.auth_maintenance_limits() RETURNS trigger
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

CREATE TRIGGER auth_attempts_maintenance_limits
  BEFORE DELETE ON iam.auth_attempts
  FOR EACH ROW EXECUTE FUNCTION iam.auth_maintenance_limits();
CREATE TRIGGER mfa_challenges_maintenance_limits
  BEFORE DELETE ON iam.mfa_challenges
  FOR EACH ROW EXECUTE FUNCTION iam.auth_maintenance_limits();
CREATE TRIGGER mfa_totp_factors_maintenance_limits
  BEFORE UPDATE OF status OR DELETE ON iam.mfa_totp_factors
  FOR EACH ROW EXECUTE FUNCTION iam.auth_maintenance_limits();

GRANT USAGE ON SCHEMA iam TO torres_auth_maintenance;
GRANT SELECT (scope, key_hash, window_start, expires_at) ON iam.auth_attempts TO torres_auth_maintenance;
GRANT DELETE ON iam.auth_attempts TO torres_auth_maintenance;
GRANT SELECT (id, expires_at) ON iam.mfa_challenges TO torres_auth_maintenance;
GRANT UPDATE (id) ON iam.mfa_challenges TO torres_auth_maintenance;
GRANT DELETE ON iam.mfa_challenges TO torres_auth_maintenance;
GRANT SELECT (id, status, created_at, confirmed_at) ON iam.mfa_totp_factors TO torres_auth_maintenance;
GRANT UPDATE (status) ON iam.mfa_totp_factors TO torres_auth_maintenance;
GRANT DELETE ON iam.mfa_totp_factors TO torres_auth_maintenance;
-- Desafio que é prova de uma sessão ou de uma elevação não sai (P1.5.2.5.2): só a coluna da referência.
GRANT SELECT (mfa_challenge_id) ON iam.sessions TO torres_auth_maintenance;
GRANT SELECT (login_challenge_id) ON iam.session_mfa_elevations TO torres_auth_maintenance;

-- Down Migration
--
-- Revoga exatamente o que o Up concedeu. O papel continua existindo. Linhas já excluídas não voltam.

REVOKE SELECT (login_challenge_id) ON iam.session_mfa_elevations FROM torres_auth_maintenance;
REVOKE SELECT (mfa_challenge_id) ON iam.sessions FROM torres_auth_maintenance;
REVOKE DELETE ON iam.mfa_totp_factors FROM torres_auth_maintenance;
REVOKE UPDATE (status) ON iam.mfa_totp_factors FROM torres_auth_maintenance;
REVOKE SELECT (id, status, created_at, confirmed_at) ON iam.mfa_totp_factors FROM torres_auth_maintenance;
REVOKE DELETE ON iam.mfa_challenges FROM torres_auth_maintenance;
REVOKE UPDATE (id) ON iam.mfa_challenges FROM torres_auth_maintenance;
REVOKE SELECT (id, expires_at) ON iam.mfa_challenges FROM torres_auth_maintenance;
REVOKE DELETE ON iam.auth_attempts FROM torres_auth_maintenance;
REVOKE SELECT (scope, key_hash, window_start, expires_at) ON iam.auth_attempts FROM torres_auth_maintenance;
REVOKE USAGE ON SCHEMA iam FROM torres_auth_maintenance;

DROP TRIGGER mfa_totp_factors_maintenance_limits ON iam.mfa_totp_factors;
DROP TRIGGER mfa_challenges_maintenance_limits ON iam.mfa_challenges;
DROP TRIGGER auth_attempts_maintenance_limits ON iam.auth_attempts;
DROP FUNCTION iam.auth_maintenance_limits();
