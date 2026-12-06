-- Up Migration
--
-- P1.3.3B — família de sessões (linhagem de rotação).
--
-- Aditiva: só acrescenta uma coluna, um índice e um motivo de revogação em
-- iam.sessions. Não apaga nem recria tabelas; nenhuma outra tabela é tocada.
--
-- - family_id: a rotação cria uma sessão nova com o MESMO family_id da anterior.
--   Desde a P1.3.3B.2, apresentar um token já rotacionado NÃO revoga a família
--   (o cookie vai em toda requisição; requisições paralelas legítimas podem
--   carregar o token anterior): a requisição só é recusada.
-- - O DEFAULT gen_random_uuid() é volátil: no ADD COLUMN ele é avaliado por
--   linha, então cada sessão existente recebe uma família própria. Sessões
--   novas recebem uma família nova, salvo quando a rotação informa a anterior.
-- - 'token_reuse': motivo reservado a uma revogação de família decidida fora do
--   fluxo de requisição (manual/administrativa); nada o grava automaticamente.

ALTER TABLE iam.sessions
  ADD COLUMN family_id uuid NOT NULL DEFAULT gen_random_uuid();

COMMENT ON COLUMN iam.sessions.family_id IS
  'Família de rotação: sessões sucessoras herdam o family_id. Reutilizar um token rotacionado revoga a família inteira.';

-- Revogar as sessões ativas de uma família.
CREATE INDEX sessions_family_active_idx ON iam.sessions (family_id) WHERE revoked_at IS NULL;

-- Mesma lista da migration inicial, acrescida de 'token_reuse' (superconjunto: linhas existentes continuam válidas).
ALTER TABLE iam.sessions
  DROP CONSTRAINT sessions_revoked_reason_check,
  ADD CONSTRAINT sessions_revoked_reason_check
    CHECK (revoked_reason IN (
      'logout', 'logout_all', 'password_changed', 'password_reset', 'account_disabled',
      'account_deleted', 'role_changed', 'tenant_changed', 'mfa_elevated', 'rotated', 'admin',
      'token_reuse'
    ));

-- Down Migration
--
-- Desfaz somente o que foi acrescentado acima, sem alterar dados.
--
-- 1. Trava iam.sessions ANTES de verificar: nenhuma linha com 'token_reuse' pode
--    surgir entre a verificação e as alterações. LOCK TABLE só é aceito dentro
--    de transação; se esta migration rodasse sem transação, falharia aqui,
--    antes de qualquer alteração.
-- 2. Verificação explícita: havendo sessão com 'token_reuse', o rollback é
--    interrompido com erro claro ANTES de tocar em qualquer estrutura. O CHECK
--    original não aceitaria essas linhas, e apagá-las ou trocar o motivo é uma
--    decisão manual sobre os dados, que esta migration não toma.
-- 3. Sem essas linhas: rollback normal (CHECK original, índice, coluna).
-- O runner executa tudo numa única transação por migration (singleTransaction:
-- false); um erro desfaz a migration inteira, inclusive o registro em pgmigrations.

LOCK TABLE iam.sessions IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.sessions WHERE revoked_reason = 'token_reuse') THEN
    -- A mensagem inteira (não só o HINT) chega ao CLI de migrations.
    RAISE EXCEPTION 'Rollback de add-session-family interrompido: existem sessões com revoked_reason = token_reuse. Decisão manual necessária sobre esses registros; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

ALTER TABLE iam.sessions
  DROP CONSTRAINT sessions_revoked_reason_check,
  ADD CONSTRAINT sessions_revoked_reason_check
    CHECK (revoked_reason IN (
      'logout', 'logout_all', 'password_changed', 'password_reset', 'account_disabled',
      'account_deleted', 'role_changed', 'tenant_changed', 'mfa_elevated', 'rotated', 'admin'
    ));

DROP INDEX iam.sessions_family_active_idx;

ALTER TABLE iam.sessions DROP COLUMN family_id;
