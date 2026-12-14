-- Up Migration
--
-- P1.5.2.3 (M7) — retenção dos cadastros TOTP abandonados. Ver docs/backend-mfa.md, "Retenção".
--
-- Problema: cada novo início de cadastro encerra o pendente anterior (status 'disabled', nunca
-- confirmado). Sem limpeza, essas linhas se acumulam: o papel de execução não tem DELETE, de propósito.
--
-- Política (a limpeza é ADMINISTRATIVA, com o papel de migrations; nenhum privilégio novo para a API):
-- - só pode ser excluído um cadastro ABANDONADO: fator desativado que NUNCA foi confirmado. Ele nunca
--   protegeu a conta, não tem códigos de recuperação (o gatilho dos códigos exige fator ativo) e nada o
--   referencia. A auditoria (`mfa_enrollment_started` em iam.auth_events) não depende da linha;
-- - fator ativo, pendente ou que já foi confirmado (histórico de segurança) NUNCA é excluído diretamente;
-- - a exclusão em cascata da conta (FK ON DELETE CASCADE) continua valendo, como para as sessões.
--
-- O gatilho impõe a regra no próprio banco, para QUALQUER papel (inclusive o dono): um DELETE direto fora
-- da regra falha. A cascata é reconhecida por pg_trigger_depth() > 1: o DELETE vem de dentro do gatilho de
-- FK da conta. O índice parcial atende a limpeza por data.

CREATE FUNCTION iam.mfa_totp_factors_delete_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD; -- cascata da exclusão da conta
  END IF;
  IF OLD.status IS DISTINCT FROM 'disabled' OR OLD.confirmed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Só cadastro TOTP abandonado (desativado e nunca confirmado) pode ser excluído.'
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER mfa_totp_factors_delete_guard
  BEFORE DELETE ON iam.mfa_totp_factors
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_totp_factors_delete_guard();

CREATE INDEX mfa_totp_factors_abandoned_idx ON iam.mfa_totp_factors (created_at)
  WHERE status = 'disabled' AND confirmed_at IS NULL;

-- Down Migration
--
-- Remove só o que o Up criou. Linhas já excluídas pela limpeza não voltam (eram cadastros abandonados).

DROP INDEX iam.mfa_totp_factors_abandoned_idx;
DROP TRIGGER mfa_totp_factors_delete_guard ON iam.mfa_totp_factors;
DROP FUNCTION iam.mfa_totp_factors_delete_guard();
