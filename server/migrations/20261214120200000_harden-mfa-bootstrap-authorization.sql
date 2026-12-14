-- Up Migration
--
-- P1.5.2.4 (M6) — autorização de bootstrap do MFA: quem pode receber e quem pode emitir.
-- Ver docs/backend-mfa.md, "Bootstrap".
--
-- A estrutura da P1.5.2.2 garantia uso único, prazo de até 24 h, uma aberta por conta, revogação e
-- "não emitida pela própria conta", mas NÃO conferia a autoridade: qualquer conta podia ser alvo e qualquer
-- conta podia constar como emissora (inclusive um SUPER_ADMIN de empresa, que não administra a plataforma).
-- Este gatilho impõe, para QUALQUER papel que grave (a API nem tem INSERT; o dono é quem emite):
--
-- Emissão (INSERT):
-- - alvo: conta ATIVA, que é administrador da plataforma ATIVO ou tem vínculo SUPER_ADMIN ATIVO numa empresa
--   trial/active (as identidades que exigem MFA em production, D2/B2), e SEM fator TOTP ativo (quem já tem
--   MFA não precisa de bootstrap);
-- - emissor (quando informado): conta ATIVA e administrador ATIVO da PLATAFORMA. SUPER_ADMIN de empresa não
--   emite: administrar uma empresa não autoriza operação de plataforma.
--
-- Consumo (UPDATE de consumed_at): o alvo continua ativo, elegível e sem fator ativo, e existe um desafio de
-- cadastro DESTA autorização já consumido (o consumo acompanha a conclusão do cadastro na mesma transação;
-- uma escrita isolada da API não consome autorização alheia).
--
-- Pré-requisito: create-iam-mfa aplicada.

CREATE FUNCTION iam.mfa_bootstrap_authorizations_eligibility() RETURNS trigger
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

CREATE TRIGGER mfa_bootstrap_authorizations_eligibility
  BEFORE INSERT OR UPDATE OF consumed_at ON iam.mfa_bootstrap_authorizations
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_eligibility();

-- Down Migration
--
-- Remove só o gatilho e a função (as autorizações existentes continuam válidas pela guarda da P1.5.2.2).

DROP TRIGGER mfa_bootstrap_authorizations_eligibility ON iam.mfa_bootstrap_authorizations;
DROP FUNCTION iam.mfa_bootstrap_authorizations_eligibility();
