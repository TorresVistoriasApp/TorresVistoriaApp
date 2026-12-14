-- Up Migration
--
-- P1.5.2.4 (M7 dos desafios) — retenção dos desafios de MFA. Ver docs/backend-mfa.md, "Retenção".
--
-- Cada login com MFA cria um desafio (5 min). Sem limpeza, eles se acumulam: o papel de execução não tem
-- DELETE, de propósito. A limpeza é ADMINISTRATIVA (papel de migrations), em lotes; nenhum privilégio novo
-- para a API.
--
-- O gatilho abaixo impõe no banco, para QUALQUER papel (inclusive o dono): só sai desafio que não vale mais
-- (consumido, encerrado ou expirado). Desafio válido nunca é excluído diretamente. A cascata (exclusão da
-- conta ou da autorização de bootstrap) continua valendo: reconhecida por pg_trigger_depth() > 1.
-- A auditoria (iam.auth_events) não referencia o desafio e fica intacta.

CREATE FUNCTION iam.mfa_challenges_delete_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF pg_trigger_depth() > 1 THEN
    RETURN OLD; -- cascata da conta ou da autorização
  END IF;
  IF OLD.consumed_at IS NULL AND OLD.closed_at IS NULL AND clock_timestamp() <= OLD.expires_at THEN
    RAISE EXCEPTION 'Desafio de MFA ainda válido não pode ser excluído.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN OLD;
END;
$$;

CREATE TRIGGER mfa_challenges_delete_guard
  BEFORE DELETE ON iam.mfa_challenges
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_challenges_delete_guard();

-- Down Migration
--
-- Remove só o gatilho e a função. Desafios já excluídos não voltam (não valiam mais).

DROP TRIGGER mfa_challenges_delete_guard ON iam.mfa_challenges;
DROP FUNCTION iam.mfa_challenges_delete_guard();
