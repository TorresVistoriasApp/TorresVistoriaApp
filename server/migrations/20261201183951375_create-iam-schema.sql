-- Up Migration
--
-- P1.3.1 — Esquema IAM do PostgreSQL independente.
--
-- Identidade central (iam.accounts), sessões opacas, tokens de uso único,
-- auditoria de autenticação e contadores de tentativas. Nenhum dado é
-- inserido: as tabelas nascem vazias. Nada fora do esquema `iam` é tocado.
--
-- Convenções:
-- - UUIDs com gen_random_uuid() (nativo desde o PostgreSQL 13; sem extensão).
--   `iam.accounts.id` NÃO tem default: na migração, recebe o `auth.users.id`
--   existente (UUID preservado); contas novas recebem o UUID gerado pelo backend.
-- - Datas sempre `timestamptz`.
-- - Hashes (tokens, IP, user agent, e-mail) em `bytea` de 32 bytes
--   (SHA-256 / HMAC-SHA-256). Tokens e senhas em claro NUNCA são gravados.
-- - E-mail armazenado já normalizado (minúsculas, sem espaços nas pontas),
--   garantido por CHECK; a unicidade é, portanto, insensível a maiúsculas
--   sem depender da extensão citext.

CREATE SCHEMA iam;

COMMENT ON SCHEMA iam IS
  'Identidade e sessões do backend independente (P1.3). Sem dados pessoais além do e-mail de login.';

-- Atualiza updated_at. Função própria do esquema iam (não reutiliza objetos de outros esquemas).
CREATE FUNCTION iam.set_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- iam.accounts — identidade central (sem nome, documento, papel ou tenant)
-- ---------------------------------------------------------------------------
CREATE TABLE iam.accounts (
  id                  uuid        PRIMARY KEY,
  email               text        NOT NULL,
  email_verified_at   timestamptz,
  password_hash       text,
  password_algo       text,
  status              text        NOT NULL DEFAULT 'active',
  failed_login_count  integer     NOT NULL DEFAULT 0,
  locked_until        timestamptz,
  password_changed_at timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT accounts_email_key UNIQUE (email),
  CONSTRAINT accounts_email_normalized_check CHECK (email = lower(btrim(email))),
  CONSTRAINT accounts_email_format_check
    CHECK (char_length(email) BETWEEN 3 AND 320 AND position('@' IN email) > 1),
  CONSTRAINT accounts_password_algo_check
    CHECK (password_algo IN ('argon2id', 'bcrypt')),
  -- Conta sem senha (convite pendente, recuperação obrigatória) não tem algoritmo, e vice-versa.
  CONSTRAINT accounts_password_pair_check
    CHECK ((password_hash IS NULL) = (password_algo IS NULL)),
  CONSTRAINT accounts_password_hash_length_check
    CHECK (password_hash IS NULL OR char_length(password_hash) BETWEEN 20 AND 512),
  CONSTRAINT accounts_status_check CHECK (status IN ('active', 'locked', 'disabled')),
  CONSTRAINT accounts_failed_login_count_check CHECK (failed_login_count >= 0)
);

COMMENT ON TABLE iam.accounts IS
  'Identidade central. id preserva auth.users.id na migração. Bloqueio é sempre temporário (locked_until); status=locked/disabled só por ação administrativa.';
COMMENT ON COLUMN iam.accounts.email IS 'E-mail de login normalizado (minúsculas, sem espaços nas pontas).';
COMMENT ON COLUMN iam.accounts.password_hash IS 'Hash no formato do algoritmo (PHC argon2id ou bcrypt legado). Nunca a senha.';

CREATE TRIGGER accounts_set_updated_at
  BEFORE UPDATE ON iam.accounts
  FOR EACH ROW EXECUTE FUNCTION iam.set_updated_at();

-- ---------------------------------------------------------------------------
-- iam.sessions — sessões opacas (só o hash do token é armazenado)
-- ---------------------------------------------------------------------------
CREATE TABLE iam.sessions (
  id                  uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Sessão é efêmera: excluir a conta encerra as sessões dela.
  account_id          uuid        NOT NULL REFERENCES iam.accounts (id) ON DELETE CASCADE,
  token_hash          bytea       NOT NULL,
  principal_type      text        NOT NULL,
  -- Sem FK por enquanto: as tabelas de empresas ainda não existem neste banco.
  active_tenant_id    uuid,
  mfa_verified_at     timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  last_seen_at        timestamptz NOT NULL DEFAULT now(),
  idle_expires_at     timestamptz NOT NULL,
  absolute_expires_at timestamptz NOT NULL,
  revoked_at          timestamptz,
  revoked_reason      text,
  user_agent_hash     bytea,
  ip_hash             bytea,

  CONSTRAINT sessions_token_hash_key UNIQUE (token_hash),
  CONSTRAINT sessions_token_hash_length_check CHECK (octet_length(token_hash) = 32),
  CONSTRAINT sessions_principal_type_check
    CHECK (principal_type IN ('PLATFORM_ADMIN', 'TENANT_MEMBER', 'CUSTOMER', 'PENDING_INSPECTOR')),
  CONSTRAINT sessions_tenant_principal_check
    CHECK (active_tenant_id IS NULL OR principal_type = 'TENANT_MEMBER'),
  CONSTRAINT sessions_expiry_order_check
    CHECK (absolute_expires_at > created_at AND idle_expires_at <= absolute_expires_at),
  CONSTRAINT sessions_revocation_pair_check
    CHECK ((revoked_at IS NULL) = (revoked_reason IS NULL)),
  CONSTRAINT sessions_revoked_reason_check
    CHECK (revoked_reason IN (
      'logout', 'logout_all', 'password_changed', 'password_reset', 'account_disabled',
      'account_deleted', 'role_changed', 'tenant_changed', 'mfa_elevated', 'rotated', 'admin'
    )),
  CONSTRAINT sessions_user_agent_hash_length_check
    CHECK (user_agent_hash IS NULL OR octet_length(user_agent_hash) = 32),
  CONSTRAINT sessions_ip_hash_length_check
    CHECK (ip_hash IS NULL OR octet_length(ip_hash) = 32)
);

COMMENT ON TABLE iam.sessions IS
  'Sessões opacas. token_hash = SHA-256 do token do cookie; o token em si nunca é gravado.';

-- Validação por token: coberta pelo UNIQUE (token_hash).
-- Revogar todas as sessões ativas de uma conta.
CREATE INDEX sessions_account_active_idx ON iam.sessions (account_id) WHERE revoked_at IS NULL;
-- Limpeza de sessões expiradas.
CREATE INDEX sessions_absolute_expires_at_idx ON iam.sessions (absolute_expires_at);
-- Sem índice em last_seen_at: atualizações frequentes permanecem HOT.

-- ---------------------------------------------------------------------------
-- iam.one_time_tokens — recuperação de senha, verificação de e-mail, convite
-- ---------------------------------------------------------------------------
CREATE TABLE iam.one_time_tokens (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Token é efêmero: excluir a conta invalida os tokens dela.
  account_id  uuid        NOT NULL REFERENCES iam.accounts (id) ON DELETE CASCADE,
  purpose     text        NOT NULL,
  token_hash  bytea       NOT NULL,
  expires_at  timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT one_time_tokens_token_hash_key UNIQUE (token_hash),
  CONSTRAINT one_time_tokens_token_hash_length_check CHECK (octet_length(token_hash) = 32),
  CONSTRAINT one_time_tokens_purpose_check
    CHECK (purpose IN ('password_reset', 'email_verification', 'invite')),
  CONSTRAINT one_time_tokens_expiry_check CHECK (expires_at > created_at),
  CONSTRAINT one_time_tokens_consumed_check CHECK (consumed_at IS NULL OR consumed_at >= created_at)
);

COMMENT ON TABLE iam.one_time_tokens IS
  'Tokens de uso único. token_hash = SHA-256 do token enviado por e-mail; o token em si nunca é gravado.';

-- Invalidar tokens pendentes de uma conta/finalidade ao emitir um novo.
CREATE INDEX one_time_tokens_account_pending_idx
  ON iam.one_time_tokens (account_id, purpose) WHERE consumed_at IS NULL;
CREATE INDEX one_time_tokens_expires_at_idx ON iam.one_time_tokens (expires_at);

-- ---------------------------------------------------------------------------
-- iam.auth_events — auditoria de autenticação (sem credenciais nem dados digitados)
-- ---------------------------------------------------------------------------
CREATE TABLE iam.auth_events (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Auditoria sobrevive à exclusão da conta: o vínculo é desfeito, o evento permanece.
  account_id uuid        REFERENCES iam.accounts (id) ON DELETE SET NULL,
  event      text        NOT NULL,
  ip_hash    bytea,
  created_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT auth_events_event_check
    CHECK (event IN (
      'login_succeeded', 'login_failed', 'logout', 'logout_all', 'session_revoked',
      'password_changed', 'password_reset_requested', 'password_reset_completed',
      'email_verification_sent', 'email_verified', 'account_locked', 'account_unlocked',
      'mfa_enrolled', 'mfa_verified', 'mfa_failed'
    )),
  CONSTRAINT auth_events_ip_hash_length_check CHECK (ip_hash IS NULL OR octet_length(ip_hash) = 32)
);

COMMENT ON TABLE iam.auth_events IS
  'Auditoria de autenticação. Não armazena senha, token, e-mail digitado ou documento. Retenção a definir (LGPD).';

CREATE INDEX auth_events_account_created_idx ON iam.auth_events (account_id, created_at DESC);
CREATE INDEX auth_events_created_at_idx ON iam.auth_events (created_at);

-- ---------------------------------------------------------------------------
-- iam.auth_attempts — contadores de tentativas por janela (multi-instância)
-- ---------------------------------------------------------------------------
-- Uso previsto (P1.3.4):
--   INSERT INTO iam.auth_attempts (scope, key_hash, window_start, expires_at)
--   VALUES ($1, $2, $3, $4)
--   ON CONFLICT (scope, key_hash, window_start)
--   DO UPDATE SET attempt_count = iam.auth_attempts.attempt_count + 1,
--                 last_attempt_at = now()
--   RETURNING attempt_count;
-- Sem FK para accounts: a chave é um hash (IP ou e-mail), e nenhuma conta é
-- bloqueada permanentemente por estes contadores.
CREATE TABLE iam.auth_attempts (
  scope           text        NOT NULL,
  key_hash        bytea       NOT NULL,
  window_start    timestamptz NOT NULL,
  attempt_count   integer     NOT NULL DEFAULT 1,
  last_attempt_at timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL,

  CONSTRAINT auth_attempts_pkey PRIMARY KEY (scope, key_hash, window_start),
  CONSTRAINT auth_attempts_scope_check
    CHECK (scope IN ('login_ip', 'login_email', 'reset_ip', 'reset_email')),
  CONSTRAINT auth_attempts_key_hash_length_check CHECK (octet_length(key_hash) = 32),
  CONSTRAINT auth_attempts_count_check CHECK (attempt_count >= 1),
  CONSTRAINT auth_attempts_expiry_check CHECK (expires_at > window_start)
);

COMMENT ON TABLE iam.auth_attempts IS
  'Contadores de tentativas por janela, compartilhados entre instâncias. key_hash = HMAC do IP ou do e-mail.';

-- Limpeza de janelas expiradas.
CREATE INDEX auth_attempts_expires_at_idx ON iam.auth_attempts (expires_at);

-- Down Migration
--
-- Remove SOMENTE os objetos criados acima, um a um. Sem CASCADE: se existir
-- algum objeto inesperado no esquema iam, o DROP SCHEMA falha e nada é apagado
-- além do previsto (a migration inteira roda numa transação).

DROP TABLE iam.auth_attempts;
DROP TABLE iam.auth_events;
DROP TABLE iam.one_time_tokens;
DROP TABLE iam.sessions;
DROP TABLE iam.accounts;
DROP FUNCTION iam.set_updated_at();
DROP SCHEMA iam;
