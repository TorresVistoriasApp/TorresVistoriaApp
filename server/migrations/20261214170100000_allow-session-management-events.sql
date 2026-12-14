-- Up Migration
--
-- P1.5.2.5.2 (migration B) — eventos e motivo de revogação da elevação MFA e do gerenciamento de sessões.
-- Ver docs/backend-mfa.md e docs/backend-database-roles.md.
--
-- 1. CHECK de iam.auth_events: + 'mfa_elevated' (elevação MFA concedida). Superconjunto do anterior.
-- 2. Política de INSERT do papel de execução (RLS do M5, restrict-runtime-auth-events): recriada com os 11
--    eventos anteriores + 'mfa_elevated', 'session_revoked' (revogação de uma sessão pela própria conta) e
--    'logout_all' (revogação de todas as outras). A política de SELECT (só para o RETURNING) não muda; o
--    papel continua sem UPDATE/DELETE em iam.auth_events e lendo só a coluna id.
-- 3. Motivo de revogação de sessão: + 'user_revoked' (a própria conta revogou ESTA sessão a partir de outra).
--    Nenhum motivo existente muda de significado.
--
-- Pré-requisito: restrict-runtime-auth-events aplicada (a política existe).

ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_event_check,
  ADD CONSTRAINT auth_events_event_check
    CHECK (event IN (
      'login_succeeded', 'login_failed', 'logout', 'logout_all', 'session_revoked',
      'password_changed', 'password_reset_requested', 'password_reset_completed',
      'email_verification_sent', 'email_verified', 'account_locked', 'account_unlocked',
      'mfa_enrolled', 'mfa_verified', 'mfa_failed', 'tenant_switched',
      'mfa_enrollment_started', 'mfa_disabled', 'mfa_recovery_used', 'mfa_recovery_regenerated',
      'mfa_bootstrap_issued', 'mfa_bootstrap_consumed', 'mfa_bootstrap_revoked',
      'mfa_challenge_issued', 'mfa_lockout',
      'mfa_elevated'
    ));

DROP POLICY auth_events_runtime_insert ON iam.auth_events;
CREATE POLICY auth_events_runtime_insert ON iam.auth_events
  FOR INSERT TO torres_runtime
  WITH CHECK (event IN (
    'login_succeeded', 'login_failed', 'logout', 'tenant_switched',
    'mfa_enrollment_started', 'mfa_enrolled', 'mfa_verified', 'mfa_failed', 'mfa_recovery_used',
    'mfa_challenge_issued', 'mfa_lockout',
    'mfa_elevated', 'session_revoked', 'logout_all'
  ));

ALTER TABLE iam.sessions
  DROP CONSTRAINT sessions_revoked_reason_check,
  ADD CONSTRAINT sessions_revoked_reason_check
    CHECK (revoked_reason IN (
      'logout', 'logout_all', 'password_changed', 'password_reset', 'account_disabled',
      'account_deleted', 'role_changed', 'tenant_changed', 'mfa_elevated', 'rotated', 'admin',
      'token_reuse', 'mfa_changed',
      'user_revoked'
    ));

-- Down Migration
--
-- Recusa se já existir evento 'mfa_elevated' ou sessão revogada com 'user_revoked' (o CHECK anterior não os
-- aceita; apagar auditoria é decisão manual). Sem isso: restaura o CHECK de eventos, a política do M5 (11
-- eventos) e a lista de motivos anterior. Eventos 'session_revoked'/'logout_all' já gravados continuam
-- válidos pelo CHECK (só deixam de poder ser gravados pela API).

LOCK TABLE iam.auth_events, iam.sessions IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.auth_events WHERE event = 'mfa_elevated')
     OR EXISTS (SELECT 1 FROM iam.sessions WHERE revoked_reason = 'user_revoked') THEN
    RAISE EXCEPTION 'Rollback de allow-session-management-events interrompido: existem eventos mfa_elevated ou sessões revogadas com user_revoked. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

ALTER TABLE iam.sessions
  DROP CONSTRAINT sessions_revoked_reason_check,
  ADD CONSTRAINT sessions_revoked_reason_check
    CHECK (revoked_reason IN (
      'logout', 'logout_all', 'password_changed', 'password_reset', 'account_disabled',
      'account_deleted', 'role_changed', 'tenant_changed', 'mfa_elevated', 'rotated', 'admin',
      'token_reuse', 'mfa_changed'
    ));

DROP POLICY auth_events_runtime_insert ON iam.auth_events;
CREATE POLICY auth_events_runtime_insert ON iam.auth_events
  FOR INSERT TO torres_runtime
  WITH CHECK (event IN (
    'login_succeeded', 'login_failed', 'logout', 'tenant_switched',
    'mfa_enrollment_started', 'mfa_enrolled', 'mfa_verified', 'mfa_failed', 'mfa_recovery_used',
    'mfa_challenge_issued', 'mfa_lockout'
  ));

ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_event_check,
  ADD CONSTRAINT auth_events_event_check
    CHECK (event IN (
      'login_succeeded', 'login_failed', 'logout', 'logout_all', 'session_revoked',
      'password_changed', 'password_reset_requested', 'password_reset_completed',
      'email_verification_sent', 'email_verified', 'account_locked', 'account_unlocked',
      'mfa_enrolled', 'mfa_verified', 'mfa_failed', 'tenant_switched',
      'mfa_enrollment_started', 'mfa_disabled', 'mfa_recovery_used', 'mfa_recovery_regenerated',
      'mfa_bootstrap_issued', 'mfa_bootstrap_consumed', 'mfa_bootstrap_revoked',
      'mfa_challenge_issued', 'mfa_lockout'
    ));
