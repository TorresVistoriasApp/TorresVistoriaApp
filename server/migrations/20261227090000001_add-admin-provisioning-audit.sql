-- Up Migration
--
-- Auditoria do provisionamento administrativo (decisões D6 e C9, docs/backend-auth-decisions.md). Necessária ANTES do
-- primeiro administrador em production.
--
-- 1. iam.auth_events: + 'platform_admin_granted', 'platform_admin_revoked' (a conta é o administrador) e
--    'tenant_provisioned' (a conta é o primeiro SUPER_ADMIN; tenant_id é a empresa). O CHECK é superconjunto do anterior.
-- 2. auth_events_tenant_switch_check: tenant_id passa a ser aceito, e obrigatório, também em 'tenant_provisioned'. Os
--    demais eventos seguem sem empresa.
-- 3. iam.platform_admins.revoked_by: quem revogou, só com a revogação. NULL = fora da aplicação, como em granted_by.
--
-- A política de INSERT do papel da API (lista fechada) NÃO muda: a API não consegue gravar estes eventos.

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
      'mfa_elevated',
      'platform_admin_granted', 'platform_admin_revoked', 'tenant_provisioned'
    )),
  DROP CONSTRAINT auth_events_tenant_switch_check,
  ADD CONSTRAINT auth_events_tenant_switch_check
    CHECK (
      CASE event
        WHEN 'tenant_switched'
          THEN session_id IS NOT NULL AND previous_session_id IS NOT NULL AND tenant_id IS NOT NULL
        WHEN 'tenant_provisioned'
          THEN tenant_id IS NOT NULL AND previous_tenant_id IS NULL AND session_id IS NULL AND previous_session_id IS NULL
        ELSE tenant_id IS NULL AND previous_tenant_id IS NULL
      END
    );

ALTER TABLE iam.platform_admins
  ADD COLUMN revoked_by uuid,
  ADD CONSTRAINT platform_admins_revoked_by_fkey
    FOREIGN KEY (revoked_by) REFERENCES iam.accounts (id) ON DELETE RESTRICT,
  ADD CONSTRAINT platform_admins_revoked_by_check CHECK (revoked_by IS NULL OR status = 'revoked');

COMMENT ON COLUMN iam.platform_admins.revoked_by IS
  'Conta que revogou. NULL = não revogado ou revogado fora da aplicação.';

-- Down Migration
--
-- Recusa se já houver evento novo ou revogação com autor: apagar auditoria é decisão manual.

LOCK TABLE iam.auth_events, iam.platform_admins IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.auth_events WHERE event IN ('platform_admin_granted', 'platform_admin_revoked', 'tenant_provisioned'))
     OR EXISTS (SELECT 1 FROM iam.platform_admins WHERE revoked_by IS NOT NULL) THEN
    RAISE EXCEPTION 'Rollback de add-admin-provisioning-audit interrompido: existe auditoria de provisionamento administrativo. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

ALTER TABLE iam.platform_admins
  DROP CONSTRAINT platform_admins_revoked_by_check,
  DROP CONSTRAINT platform_admins_revoked_by_fkey,
  DROP COLUMN revoked_by;

ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_tenant_switch_check,
  ADD CONSTRAINT auth_events_tenant_switch_check
    CHECK (
      CASE WHEN event = 'tenant_switched'
        THEN session_id IS NOT NULL AND previous_session_id IS NOT NULL AND tenant_id IS NOT NULL
        ELSE tenant_id IS NULL AND previous_tenant_id IS NULL
      END
    ),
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
