-- Up Migration
--
-- P1.3.6.1 — auditoria da troca de empresa ativa.
--
-- Aditiva: só acrescenta quatro colunas opcionais, um evento permitido e uma
-- verificação de coerência em iam.auth_events. Não apaga nem recria tabelas;
-- nenhuma outra tabela é tocada; linhas existentes continuam válidas.
--
-- - 'tenant_switched': gravado na MESMA instrução que revoga a sessão anterior
--   ('tenant_changed') e cria a sucessora com a nova empresa ativa. Se a
--   gravação da auditoria falhar, a troca inteira é desfeita.
-- - session_id / previous_session_id: sessão sucessora e sessão substituída.
--   tenant_id / previous_tenant_id: empresa nova e anterior (NULL = a sessão
--   ainda não tinha empresa).
-- - Somente identificadores: nada de token, hash de token, senha, e-mail ou
--   dado pessoal.
-- - Sem chaves estrangeiras de propósito: a auditoria precisa sobreviver à
--   remoção de sessões (que somem em cascata com a conta) e não pode impedir
--   a remoção de empresas. account_id continua com a FK original (SET NULL).
-- - Coerência: 'tenant_switched' exige sessão nova, sessão anterior e empresa
--   nova; nenhum outro evento pode carregar empresa. As colunas de sessão
--   ficam livres para eventos futuros (ex.: revogação de sessão).

ALTER TABLE iam.auth_events
  ADD COLUMN session_id          uuid,
  ADD COLUMN previous_session_id uuid,
  ADD COLUMN tenant_id           uuid,
  ADD COLUMN previous_tenant_id  uuid;

COMMENT ON COLUMN iam.auth_events.session_id IS
  'Sessão afetada/criada pelo evento (tenant_switched: a sucessora). Sem FK: a auditoria sobrevive à remoção da sessão.';
COMMENT ON COLUMN iam.auth_events.previous_session_id IS
  'Sessão substituída (tenant_switched: revogada com tenant_changed). Sem FK.';
COMMENT ON COLUMN iam.auth_events.tenant_id IS
  'Empresa ativa resultante (só tenant_switched). Sem FK: não impede a remoção da empresa.';
COMMENT ON COLUMN iam.auth_events.previous_tenant_id IS
  'Empresa ativa anterior (só tenant_switched; NULL = nenhuma). Sem FK.';

-- Mesma lista da migration inicial, acrescida de 'tenant_switched' (superconjunto).
ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_event_check,
  ADD CONSTRAINT auth_events_event_check
    CHECK (event IN (
      'login_succeeded', 'login_failed', 'logout', 'logout_all', 'session_revoked',
      'password_changed', 'password_reset_requested', 'password_reset_completed',
      'email_verification_sent', 'email_verified', 'account_locked', 'account_unlocked',
      'mfa_enrolled', 'mfa_verified', 'mfa_failed', 'tenant_switched'
    )),
  ADD CONSTRAINT auth_events_tenant_switch_check
    CHECK (
      CASE WHEN event = 'tenant_switched'
        THEN session_id IS NOT NULL AND previous_session_id IS NOT NULL AND tenant_id IS NOT NULL
        ELSE tenant_id IS NULL AND previous_tenant_id IS NULL
      END
    );

-- Down Migration
--
-- Desfaz somente o que foi acrescentado acima.
--
-- 1. Trava iam.auth_events ANTES de verificar: nenhum 'tenant_switched' pode
--    surgir entre a verificação e as alterações (LOCK TABLE exige transação; o
--    runner executa cada migration numa transação).
-- 2. Havendo eventos 'tenant_switched', o rollback é interrompido ANTES de
--    alterar qualquer estrutura: o CHECK original não os aceitaria e apagar
--    auditoria é uma decisão manual que esta migration não toma.
-- 3. Sem esses eventos: remove a verificação de coerência, restaura o CHECK
--    original e remove as quatro colunas (vazias em todas as linhas restantes).

LOCK TABLE iam.auth_events IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.auth_events WHERE event = 'tenant_switched') THEN
    RAISE EXCEPTION 'Rollback de add-tenant-switch-audit interrompido: existem eventos tenant_switched em iam.auth_events. Decisão manual necessária sobre esses registros; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_tenant_switch_check,
  DROP CONSTRAINT auth_events_event_check,
  ADD CONSTRAINT auth_events_event_check
    CHECK (event IN (
      'login_succeeded', 'login_failed', 'logout', 'logout_all', 'session_revoked',
      'password_changed', 'password_reset_requested', 'password_reset_completed',
      'email_verification_sent', 'email_verified', 'account_locked', 'account_unlocked',
      'mfa_enrolled', 'mfa_verified', 'mfa_failed'
    ));

ALTER TABLE iam.auth_events
  DROP COLUMN previous_tenant_id,
  DROP COLUMN tenant_id,
  DROP COLUMN previous_session_id,
  DROP COLUMN session_id;
