-- Up Migration
--
-- P1.5.2.4 (revisão complementar) — ORIGEM imutável da autorização de bootstrap do MFA.
-- Ver docs/backend-mfa.md, "M6 — autorização de bootstrap".
--
-- Problema corrigido: a origem era deduzida de issued_by_account_id IS NULL. Esse valor podia virar NULL
-- depois da emissão (ON DELETE SET NULL da conta emissora, ou UPDATE manual aceito pela guarda da
-- P1.5.2.2), e a autorização administrativa passava a ser revogável SEM autor, como se fosse emergencial.
--
-- 1. Coluna origin ('administrator' | 'emergency'), NOT NULL, com CHECK de coerência: emergencial nunca tem
--    emissor; administrativa tem emissor ao nascer e só o perde pela exclusão da conta emissora.
-- 2. Gatilho de origem (BEFORE INSERT OR UPDATE OF origin, issued_by_account_id), para QUALQUER papel:
--    - emissão: a origem é DERIVADA de issued_by_account_id (com emissor → 'administrator'; sem → 'emergency');
--      origem informada e incoerente é recusada;
--    - depois: origin nunca muda; issued_by_account_id só vira NULL pela ação referencial da FK
--      (ON DELETE SET NULL) — chamada aninhada (pg_trigger_depth() > 1) E a conta emissora já não existe.
--      Qualquer UPDATE direto da coluna (inclusive para NULL) é recusado.
-- 3. Gatilho do autor da revogação: a revogação sem autor passa a exigir OLD.origin = 'emergency'.
--
-- Backfill (limitação histórica): linha existente com emissor → 'administrator'; sem emissor → 'emergency'.
-- Autorização antiga cujo emissor JÁ tenha sido excluído antes desta migration é indistinguível de uma
-- emergencial e fica 'emergency'. Antes da P1.5.2.4 só o procedimento de banco emitia (sem emissor), e as
-- migrations desta etapa nunca foram aplicadas em banco persistente; o caso só existe em banco local.
--
-- Nenhum privilégio novo: o papel de execução não lê nem grava origin (não emite nem revoga).
--
-- Pré-requisito: harden-mfa-bootstrap-issuer-and-revoker aplicada.

ALTER TABLE iam.mfa_bootstrap_authorizations ADD COLUMN origin text;

UPDATE iam.mfa_bootstrap_authorizations
   SET origin = CASE WHEN issued_by_account_id IS NULL THEN 'emergency' ELSE 'administrator' END;

ALTER TABLE iam.mfa_bootstrap_authorizations
  ALTER COLUMN origin SET NOT NULL,
  ADD CONSTRAINT mfa_bootstrap_authorizations_origin_check
    CHECK (origin IN ('administrator', 'emergency')),
  ADD CONSTRAINT mfa_bootstrap_authorizations_origin_issuer_check
    CHECK (origin = 'administrator' OR issued_by_account_id IS NULL);

COMMENT ON COLUMN iam.mfa_bootstrap_authorizations.origin IS
  'Origem imutável: administrator (emitida por administrador identificado; continua administrator mesmo se a conta emissora for excluída) ou emergency (procedimento emergencial de banco, sem emissor).';

CREATE FUNCTION iam.mfa_bootstrap_authorizations_origin() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  derived text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    derived := CASE WHEN NEW.issued_by_account_id IS NULL THEN 'emergency' ELSE 'administrator' END;
    IF NEW.origin IS NOT NULL AND NEW.origin IS DISTINCT FROM derived THEN
      RAISE EXCEPTION 'Origem da autorização de bootstrap incoerente com o emissor.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.origin := derived;
    RETURN NEW;
  END IF;

  IF NEW.origin IS DISTINCT FROM OLD.origin THEN
    RAISE EXCEPTION 'Origem da autorização de bootstrap é imutável.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.issued_by_account_id IS DISTINCT FROM OLD.issued_by_account_id THEN
    -- Só a ação referencial ON DELETE SET NULL: chamada aninhada (a FK dispara a partir da exclusão da conta)
    -- E a conta emissora já não existe. Um UPDATE direto (mesmo para NULL, mesmo do dono) é recusado.
    IF NOT (
         NEW.issued_by_account_id IS NULL
         AND pg_trigger_depth() > 1
         AND NOT EXISTS (SELECT 1 FROM iam.accounts a WHERE a.id = OLD.issued_by_account_id)
       ) THEN
      RAISE EXCEPTION 'Emissor da autorização de bootstrap não muda depois da emissão.' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_bootstrap_authorizations_origin
  BEFORE INSERT OR UPDATE OF origin, issued_by_account_id ON iam.mfa_bootstrap_authorizations
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_origin();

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

-- Down Migration
--
-- Recusa se houver autorização administrativa que já perdeu o emissor (conta emissora excluída): sem a
-- coluna origin ela passaria a ser revogável sem autor. Sem isso: restaura a função do autor da revogação
-- de harden-mfa-bootstrap-issuer-and-revoker e remove o gatilho, a função, as restrições e a coluna.

LOCK TABLE iam.mfa_bootstrap_authorizations IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.mfa_bootstrap_authorizations WHERE origin = 'administrator' AND issued_by_account_id IS NULL) THEN
    RAISE EXCEPTION 'Rollback de add-mfa-bootstrap-origin interrompido: há autorização administrativa cujo emissor foi excluído. Decisão manual necessária; nada foi alterado.';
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

DROP TRIGGER mfa_bootstrap_authorizations_origin ON iam.mfa_bootstrap_authorizations;
DROP FUNCTION iam.mfa_bootstrap_authorizations_origin();

ALTER TABLE iam.mfa_bootstrap_authorizations
  DROP CONSTRAINT mfa_bootstrap_authorizations_origin_issuer_check,
  DROP CONSTRAINT mfa_bootstrap_authorizations_origin_check,
  DROP COLUMN origin;
