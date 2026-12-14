-- Up Migration
--
-- P1.5.2.4 (M5) — o papel de execução só grava em iam.auth_events os eventos que a API realmente produz.
-- Ver docs/backend-database-roles.md e docs/backend-mfa.md.
--
-- Antes: INSERT por tabela, qualquer evento do CHECK (inclusive os administrativos, como
-- `mfa_bootstrap_issued`, e os sem uso, como `password_reset_completed`): uma API comprometida falsificaria
-- a trilha. Privilégio de coluna não restringe VALOR; por isso a restrição é por RLS:
-- - RLS ligada na tabela, SEM `FORCE`: o dono (papel de migrations e procedimentos administrativos) não é
--   afetado;
-- - política de INSERT só para torres_runtime (e quem o herda, torres_app), com a lista FECHADA de eventos
--   da API: login, logout, troca de empresa e MFA (cadastro, verificação, falha, recuperação, desafio de
--   login e bloqueio progressivo);
-- - política de SELECT (sem filtro) só porque `INSERT ... RETURNING id` exige a linha visível; o papel
--   continua só com SELECT (id) por coluna.
--
-- Também amplia o CHECK de eventos com os dois da P1.5.2.4: `mfa_challenge_issued` (desafio de MFA emitido
-- no login) e `mfa_lockout` (bloqueio progressivo acionado). Superconjunto: nada que valia deixa de valer.
--
-- Pré-requisito: o grupo torres_runtime existe (P1.5.1). Sem ele a migration falha sem alterar nada.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'torres_runtime') THEN
    RAISE EXCEPTION 'P1.5.2.4: o papel torres_runtime não existe (provisionamento da P1.5.1). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
END
$$;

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

ALTER TABLE iam.auth_events ENABLE ROW LEVEL SECURITY;

CREATE POLICY auth_events_runtime_insert ON iam.auth_events
  FOR INSERT TO torres_runtime
  WITH CHECK (event IN (
    'login_succeeded', 'login_failed', 'logout', 'tenant_switched',
    'mfa_enrollment_started', 'mfa_enrolled', 'mfa_verified', 'mfa_failed', 'mfa_recovery_used',
    'mfa_challenge_issued', 'mfa_lockout'
  ));

CREATE POLICY auth_events_runtime_returning ON iam.auth_events
  FOR SELECT TO torres_runtime
  USING (true);

-- Down Migration
--
-- Recusa (sem alterar nada) se existir evento novo (`mfa_challenge_issued`, `mfa_lockout`): o CHECK
-- anterior não os aceitaria e apagar auditoria é decisão manual. Trava a tabela antes de verificar.

LOCK TABLE iam.auth_events IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.auth_events WHERE event IN ('mfa_challenge_issued', 'mfa_lockout')) THEN
    RAISE EXCEPTION 'Rollback de restrict-runtime-auth-events interrompido: existem eventos mfa_challenge_issued ou mfa_lockout. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

DROP POLICY auth_events_runtime_returning ON iam.auth_events;
DROP POLICY auth_events_runtime_insert ON iam.auth_events;
ALTER TABLE iam.auth_events DISABLE ROW LEVEL SECURITY;

ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_event_check,
  ADD CONSTRAINT auth_events_event_check
    CHECK (event IN (
      'login_succeeded', 'login_failed', 'logout', 'logout_all', 'session_revoked',
      'password_changed', 'password_reset_requested', 'password_reset_completed',
      'email_verification_sent', 'email_verified', 'account_locked', 'account_unlocked',
      'mfa_enrolled', 'mfa_verified', 'mfa_failed', 'tenant_switched',
      'mfa_enrollment_started', 'mfa_disabled', 'mfa_recovery_used', 'mfa_recovery_regenerated',
      'mfa_bootstrap_issued', 'mfa_bootstrap_consumed', 'mfa_bootstrap_revoked'
    ));
