-- Up Migration
--
-- P1.5.2.4 (revisão complementar) — autorização de bootstrap do MFA: emissor com MFA e autor da revogação.
-- Ver docs/backend-mfa.md, "M6 — autorização de bootstrap".
--
-- 1. Emissor identificado (issued_by_account_id não nulo): além de conta ATIVA e administrador ATIVO da
--    PLATAFORMA (harden-mfa-bootstrap-authorization), precisa ter fator TOTP ATIVO. A função de
--    elegibilidade é substituída com essa única diferença. Emissor NULO continua aceito: é exclusivamente o
--    procedimento emergencial de banco do bootstrap inicial (nenhum administrador com MFA existe ainda).
--
-- 2. Autor da revogação: coluna revoked_by_account_id (FK para a conta, ON DELETE SET NULL como a do
--    emissor) e um gatilho que, para QUALQUER papel:
--    - exige o autor ao revogar autorização emitida por administrador: conta ATIVA, administrador ATIVO da
--      plataforma, com fator TOTP ATIVO, e nunca a própria conta alvo;
--    - aceita revogação sem autor SÓ para autorização emitida sem emissor (procedimento emergencial);
--    - impede alterar o autor depois: só a revogação o define; depois disso só a cascata da exclusão da conta
--      autora o anula (pg_trigger_depth() > 1);
--    - nenhuma autorização nasce com autor de revogação.
--    Uso único, prazo e isolamento por conta continuam nos gatilhos da P1.5.2.2 e de M6.
--
-- Nenhum privilégio novo: o papel de execução não recebe nada na coluna nova (não emite nem revoga).
--
-- Pré-requisito: harden-mfa-bootstrap-authorization aplicada.

ALTER TABLE iam.mfa_bootstrap_authorizations
  ADD COLUMN revoked_by_account_id uuid REFERENCES iam.accounts (id) ON DELETE SET NULL,
  ADD CONSTRAINT mfa_bootstrap_authorizations_revoked_by_state_check
    CHECK (revoked_by_account_id IS NULL OR revoked_at IS NOT NULL),
  ADD CONSTRAINT mfa_bootstrap_authorizations_not_self_revoked_check
    CHECK (revoked_by_account_id IS NULL OR revoked_by_account_id <> account_id);

COMMENT ON COLUMN iam.mfa_bootstrap_authorizations.revoked_by_account_id IS
  'Administrador da plataforma (com MFA ativo) que revogou; NULL só na revogação emergencial de autorização emitida sem emissor, ou depois da exclusão da conta autora.';

CREATE OR REPLACE FUNCTION iam.mfa_bootstrap_authorizations_eligibility() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  target_ok boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND NOT (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL) THEN
    RETURN NEW; -- só emissão e consumo são conferidos aqui (o resto é do gatilho de guarda)
  END IF;

  SELECT a.status = 'active'
         AND (
           EXISTS (SELECT 1 FROM iam.platform_admins pa WHERE pa.account_id = a.id AND pa.status = 'active')
           OR EXISTS (
             SELECT 1 FROM iam.memberships m JOIN tenancy.tenants t ON t.id = m.tenant_id
              WHERE m.account_id = a.id AND m.status = 'active' AND m.role = 'SUPER_ADMIN' AND t.status IN ('trial', 'active')
           )
         )
         AND NOT EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active')
    INTO target_ok
    FROM iam.accounts a
   WHERE a.id = NEW.account_id;
  IF target_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Autorização de bootstrap só para administrador ativo sem MFA ativo.' USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.issued_by_account_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM iam.accounts a JOIN iam.platform_admins pa ON pa.account_id = a.id
          WHERE a.id = NEW.issued_by_account_id AND a.status = 'active' AND pa.status = 'active'
            AND EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active')
       ) THEN
      RAISE EXCEPTION 'Só administrador ativo da plataforma, com MFA ativo, emite autorização de bootstrap.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- Consumo: junto com a conclusão de um desafio de cadastro desta autorização.
  IF NOT EXISTS (
       SELECT 1 FROM iam.mfa_challenges c
        WHERE c.bootstrap_id = OLD.id AND c.account_id = OLD.account_id AND c.purpose = 'enroll' AND c.consumed_at IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'Autorização de bootstrap só é consumida com o desafio de cadastro concluído.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE FUNCTION iam.mfa_bootstrap_authorizations_revoker() RETURNS trigger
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
      IF OLD.issued_by_account_id IS NOT NULL THEN
        RAISE EXCEPTION 'Revogação de autorização emitida por administrador exige o autor.' USING ERRCODE = 'check_violation';
      END IF;
      RETURN NEW; -- procedimento emergencial: emitida sem emissor, revogada sem autor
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

CREATE TRIGGER mfa_bootstrap_authorizations_revoker
  BEFORE INSERT OR UPDATE OF revoked_at, revoked_by_account_id ON iam.mfa_bootstrap_authorizations
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_revoker();

-- Down Migration
--
-- Recusa se alguma revogação já tem autor (desfazer apagaria a autoria). Sem isso: remove o gatilho, a
-- função, as restrições e a coluna, e restaura a função de elegibilidade de M6 (emissor sem exigência de MFA).

LOCK TABLE iam.mfa_bootstrap_authorizations IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.mfa_bootstrap_authorizations WHERE revoked_by_account_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Rollback de harden-mfa-bootstrap-issuer-and-revoker interrompido: há revogações com autor. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

DROP TRIGGER mfa_bootstrap_authorizations_revoker ON iam.mfa_bootstrap_authorizations;
DROP FUNCTION iam.mfa_bootstrap_authorizations_revoker();

ALTER TABLE iam.mfa_bootstrap_authorizations
  DROP CONSTRAINT mfa_bootstrap_authorizations_not_self_revoked_check,
  DROP CONSTRAINT mfa_bootstrap_authorizations_revoked_by_state_check,
  DROP COLUMN revoked_by_account_id;

CREATE OR REPLACE FUNCTION iam.mfa_bootstrap_authorizations_eligibility() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  target_ok boolean;
BEGIN
  IF TG_OP = 'UPDATE' AND NOT (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL) THEN
    RETURN NEW; -- só emissão e consumo são conferidos aqui (o resto é do gatilho de guarda)
  END IF;

  SELECT a.status = 'active'
         AND (
           EXISTS (SELECT 1 FROM iam.platform_admins pa WHERE pa.account_id = a.id AND pa.status = 'active')
           OR EXISTS (
             SELECT 1 FROM iam.memberships m JOIN tenancy.tenants t ON t.id = m.tenant_id
              WHERE m.account_id = a.id AND m.status = 'active' AND m.role = 'SUPER_ADMIN' AND t.status IN ('trial', 'active')
           )
         )
         AND NOT EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active')
    INTO target_ok
    FROM iam.accounts a
   WHERE a.id = NEW.account_id;
  IF target_ok IS DISTINCT FROM true THEN
    RAISE EXCEPTION 'Autorização de bootstrap só para administrador ativo sem MFA ativo.' USING ERRCODE = 'check_violation';
  END IF;

  IF TG_OP = 'INSERT' THEN
    IF NEW.issued_by_account_id IS NOT NULL AND NOT EXISTS (
         SELECT 1 FROM iam.accounts a JOIN iam.platform_admins pa ON pa.account_id = a.id
          WHERE a.id = NEW.issued_by_account_id AND a.status = 'active' AND pa.status = 'active'
       ) THEN
      RAISE EXCEPTION 'Só administrador ativo da plataforma emite autorização de bootstrap.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- Consumo: junto com a conclusão de um desafio de cadastro desta autorização.
  IF NOT EXISTS (
       SELECT 1 FROM iam.mfa_challenges c
        WHERE c.bootstrap_id = OLD.id AND c.account_id = OLD.account_id AND c.purpose = 'enroll' AND c.consumed_at IS NOT NULL
     ) THEN
    RAISE EXCEPTION 'Autorização de bootstrap só é consumida com o desafio de cadastro concluído.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;
