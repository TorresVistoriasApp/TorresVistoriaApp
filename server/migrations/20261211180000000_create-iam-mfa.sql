-- Up Migration
--
-- P1.5.2.2 — estrutura do MFA TOTP no PostgreSQL. Ver docs/backend-mfa.md.
--
-- Cria, VAZIAS, quatro tabelas no esquema iam (só a API acessa; sem RLS, como o resto do esquema; toda
-- consulta filtra por account_id) e amplia três CHECKs existentes (superconjuntos: nada que já é válido
-- deixa de ser). Não altera o fluxo de login nem sessões em execução.
--
-- - iam.mfa_totp_factors: segredo TOTP SÓ cifrado (AES-256-GCM: ciphertext+etiqueta, nonce de 12 bytes,
--   versão da chave). No máximo um fator ativo e um pendente por conta. Cadastro pendente vale 15 min.
--   Gatilhos: nasce pendente; transições pending→active (só dentro da validade, com o passo confirmado) e
--   pending/active→disabled (terminal, sem mexer em confirmação nem último uso); toda instrução que grava
--   last_used_step precisa AVANÇÁ-LO (o mesmo passo nunca vale duas vezes, nem como alteração nula); o
--   segredo só muda por recifragem (versão e nonce novos), em qualquer status, nunca junto com outra coisa.
-- - iam.mfa_recovery_codes: só HMAC-SHA-256 (32 bytes) com a SUA versão de chave; FK composta
--   (conta, fator) garante que o código pertence ao fator da mesma conta; uso e revogação únicos e
--   terminais; criação e uso só com fator ATIVO (lido com trava, ver concorrência).
-- - iam.mfa_challenges: token opaco (só o hash), 5 min, até 5 tentativas (uma a uma), consumo único; nada
--   muda depois de expirar, de consumido ou de encerrado. 'enroll' exige autorização de bootstrap aberta
--   da MESMA conta; 'login' não aceita. Por autorização, no máximo UM desafio válido: um novo só depois que
--   o anterior foi consumido ou expirou (o expirado é ENCERRADO, closed_at, na mesma instrução).
-- - iam.mfa_bootstrap_authorizations: autorização administrativa de uso único para o PRIMEIRO cadastro de
--   administrador em production (decisão D2: a senha sozinha não basta). Só o hash do token; validade de
--   até 24 h; no máximo uma aberta por conta; consumo/revogação únicos. Emissão e revogação são
--   administrativas (papel de migrations): o papel de execução da API só lê e consome.
--
-- Horários: o BANCO carimba confirmação, uso, desativação, consumo, revogação e encerramento com
-- clock_timestamp() no gatilho (depois de obtida a trava da linha). O valor enviado só sinaliza a
-- transição: datas no futuro são impossíveis e diferenças de relógio entre instâncias da API não importam.
-- created_at informado explicitamente (só o dono pode) não pode estar no futuro.
--
-- Concorrência (READ COMMITTED, o nível da API; em REPEATABLE READ/SERIALIZABLE os mesmos casos viram
-- falha de serialização, nunca estado inválido):
-- - uso do TOTP × desativação: a mesma linha; a segunda instrução espera a trava e o gatilho vê o estado
--   já gravado (desativado → recusa; passo repetido → recusa);
-- - uso de código × desativação do fator: o gatilho lê o fator com FOR SHARE (conflita com a trava de
--   atualização do fator), então espera a desativação em curso e relê o status atual;
-- - desafio de cadastro × revogação/consumo da autorização: idem, FOR SHARE na autorização;
-- - dois desafios de cadastro simultâneos para a mesma autorização: o índice único parcial
--   (bootstrap_id) WHERE consumed_at IS NULL AND closed_at IS NULL recusa o segundo (23505), seja qual
--   for o isolamento; nenhum predicado de índice usa now();
-- - tentativas: toda instrução que grava attempt_count precisa somar exatamente 1 ao valor ATUAL (um
--   valor absoluto calculado antes de uma tentativa concorrente é recusado).
--
-- Privilégios do papel de execução (torres_runtime): por COLUNA, só o necessário; sem DELETE, TRUNCATE,
-- REFERENCES, TRIGGER ou GRANT OPTION. Colunas novas no futuro NÃO ficam legíveis automaticamente.
-- A recifragem dos segredos em rotação de chave é tarefa administrativa: a API não grava as colunas do
-- segredo depois do cadastro.
--
-- Pré-requisito: o grupo torres_runtime existe (P1.5.1). Sem ele a migration falha sem alterar nada.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'torres_runtime') THEN
    RAISE EXCEPTION 'P1.5.2.2: o papel torres_runtime não existe (provisionamento da P1.5.1). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- Fatores TOTP
-- ---------------------------------------------------------------------------
CREATE TABLE iam.mfa_totp_factors (
  id                 uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id         uuid        NOT NULL REFERENCES iam.accounts (id) ON DELETE CASCADE,
  status             text        NOT NULL DEFAULT 'pending',
  secret_ciphertext  bytea       NOT NULL,
  secret_nonce       bytea       NOT NULL,
  key_version        smallint    NOT NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  pending_expires_at timestamptz NOT NULL DEFAULT (now() + interval '15 minutes'),
  confirmed_at       timestamptz,
  last_used_step     bigint,
  last_used_at       timestamptz,
  disabled_at        timestamptz,

  -- Alvo da FK composta dos códigos de recuperação (conta + fator).
  CONSTRAINT mfa_totp_factors_account_id_id_key UNIQUE (account_id, id),
  CONSTRAINT mfa_totp_factors_status_check CHECK (status IN ('pending', 'active', 'disabled')),
  CONSTRAINT mfa_totp_factors_key_version_check CHECK (key_version BETWEEN 1 AND 32767),
  CONSTRAINT mfa_totp_factors_nonce_length_check CHECK (octet_length(secret_nonce) = 12),
  -- Segredo de 16 a 64 bytes + etiqueta GCM de 16 bytes.
  CONSTRAINT mfa_totp_factors_ciphertext_length_check CHECK (octet_length(secret_ciphertext) BETWEEN 32 AND 80),
  CONSTRAINT mfa_totp_factors_pending_window_check
    CHECK (pending_expires_at > created_at AND pending_expires_at <= created_at + interval '15 minutes'),
  CONSTRAINT mfa_totp_factors_last_used_pair_check CHECK ((last_used_step IS NULL) = (last_used_at IS NULL)),
  CONSTRAINT mfa_totp_factors_last_used_step_check CHECK (last_used_step IS NULL OR last_used_step >= 0),
  CONSTRAINT mfa_totp_factors_dates_check CHECK (
    (confirmed_at IS NULL OR (confirmed_at >= created_at AND confirmed_at <= pending_expires_at))
    AND (disabled_at IS NULL OR (disabled_at >= created_at AND (confirmed_at IS NULL OR disabled_at >= confirmed_at)))
    AND (last_used_at IS NULL OR last_used_at >= created_at)
  ),
  -- Coerência status × datas (ELSE false + COALESCE: NULL nunca passa). Uso só existe se houve confirmação.
  CONSTRAINT mfa_totp_factors_status_dates_check CHECK (
    COALESCE(
      CASE status
        WHEN 'pending' THEN confirmed_at IS NULL AND disabled_at IS NULL AND last_used_step IS NULL
        WHEN 'active' THEN confirmed_at IS NOT NULL AND disabled_at IS NULL AND last_used_step IS NOT NULL
        WHEN 'disabled' THEN disabled_at IS NOT NULL AND (confirmed_at IS NOT NULL OR last_used_step IS NULL)
        ELSE false
      END,
      false
    )
  )
);

COMMENT ON TABLE iam.mfa_totp_factors IS
  'Fatores TOTP por conta. Segredo SÓ cifrado (AES-256-GCM, AAD conta+fator+versão); a chave fica fora do banco. No máximo um ativo e um pendente por conta.';
COMMENT ON COLUMN iam.mfa_totp_factors.last_used_step IS
  'Último passo TOTP aceito: toda gravação precisa avançá-lo (bloqueio de reuso no próprio banco).';

CREATE UNIQUE INDEX mfa_totp_factors_one_active_idx ON iam.mfa_totp_factors (account_id) WHERE status = 'active';
CREATE UNIQUE INDEX mfa_totp_factors_one_pending_idx ON iam.mfa_totp_factors (account_id) WHERE status = 'pending';
-- Rotação de chave: localizar fatores por versão (inclusive desativados, que também são recifrados).
CREATE INDEX mfa_totp_factors_key_version_idx ON iam.mfa_totp_factors (key_version);

CREATE FUNCTION iam.mfa_totp_factors_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Horário do banco no momento da alteração (já com a trava da linha): fonte única dos carimbos.
  ts timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status IS DISTINCT FROM 'pending' OR NEW.confirmed_at IS NOT NULL OR NEW.disabled_at IS NOT NULL
       OR NEW.last_used_step IS NOT NULL OR NEW.last_used_at IS NOT NULL THEN
      RAISE EXCEPTION 'Fator TOTP nasce pendente, sem confirmação, uso ou desativação.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_at > ts THEN
      RAISE EXCEPTION 'Fator TOTP com data de criação no futuro.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.id IS DISTINCT FROM OLD.id OR NEW.account_id IS DISTINCT FROM OLD.account_id
     OR NEW.created_at IS DISTINCT FROM OLD.created_at OR NEW.pending_expires_at IS DISTINCT FROM OLD.pending_expires_at THEN
    RAISE EXCEPTION 'Identificação do fator TOTP é imutável.' USING ERRCODE = 'check_violation';
  END IF;

  -- Recifragem (rotação de chave, administrativa): em QUALQUER status, inclusive desativado (a versão
  -- antiga da chave pode ser retirada). Só ciphertext, nonce e versão mudam, e os três precisam mudar
  -- (AAD conta+fator+versão: a versão nova vincula o ciphertext novo); nada mais na mesma instrução.
  IF (NEW.secret_ciphertext, NEW.secret_nonce, NEW.key_version) IS DISTINCT FROM (OLD.secret_ciphertext, OLD.secret_nonce, OLD.key_version) THEN
    IF NEW.key_version = OLD.key_version OR NEW.secret_nonce = OLD.secret_nonce OR NEW.secret_ciphertext = OLD.secret_ciphertext
       OR (NEW.status, NEW.confirmed_at, NEW.last_used_step, NEW.last_used_at, NEW.disabled_at)
          IS DISTINCT FROM (OLD.status, OLD.confirmed_at, OLD.last_used_step, OLD.last_used_at, OLD.disabled_at) THEN
      RAISE EXCEPTION 'O segredo do fator só muda por recifragem (versão, nonce e ciphertext novos), sem outra alteração.'
        USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF OLD.status = 'disabled' THEN
    RAISE EXCEPTION 'Fator TOTP desativado não pode ser alterado.' USING ERRCODE = 'check_violation';
  END IF;

  IF NEW.status IS DISTINCT FROM OLD.status THEN
    IF OLD.status = 'pending' AND NEW.status = 'active' THEN
      IF ts > OLD.pending_expires_at THEN
        RAISE EXCEPTION 'Cadastro TOTP pendente expirado.' USING ERRCODE = 'check_violation';
      END IF;
      IF NEW.last_used_step IS NULL OR NEW.disabled_at IS NOT NULL THEN
        RAISE EXCEPTION 'Ativação exige o passo TOTP confirmado e nenhuma desativação.' USING ERRCODE = 'check_violation';
      END IF;
      NEW.confirmed_at := ts;
      NEW.last_used_at := ts;
    ELSIF NEW.status = 'disabled' THEN
      -- Desativar não reescreve a história: confirmação e último uso ficam como estavam.
      IF (NEW.confirmed_at, NEW.last_used_step, NEW.last_used_at) IS DISTINCT FROM (OLD.confirmed_at, OLD.last_used_step, OLD.last_used_at) THEN
        RAISE EXCEPTION 'Desativação não altera confirmação nem último uso do fator.' USING ERRCODE = 'check_violation';
      END IF;
      NEW.disabled_at := ts;
    ELSE
      RAISE EXCEPTION 'Transição de status do fator TOTP não permitida.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF NEW.confirmed_at IS DISTINCT FROM OLD.confirmed_at OR NEW.disabled_at IS DISTINCT FROM OLD.disabled_at THEN
    RAISE EXCEPTION 'Confirmação e desativação do fator só mudam junto com o status.' USING ERRCODE = 'check_violation';
  END IF;
  IF (NEW.last_used_step, NEW.last_used_at) IS DISTINCT FROM (OLD.last_used_step, OLD.last_used_at) THEN
    IF OLD.status = 'pending' THEN
      RAISE EXCEPTION 'Fator pendente não registra uso.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.last_used_step IS NULL OR NEW.last_used_step <= OLD.last_used_step THEN
      RAISE EXCEPTION 'O último passo TOTP usado só pode avançar.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.last_used_at := ts;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_totp_factors_guard
  BEFORE INSERT OR UPDATE ON iam.mfa_totp_factors
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_totp_factors_guard();

-- Dispara sempre que a instrução INCLUI last_used_step no SET, mesmo sem mudar o valor: registrar de novo
-- o MESMO passo (replay, inclusive como alteração nula) ou um anterior é recusado.
CREATE FUNCTION iam.mfa_totp_factors_step_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.last_used_step IS NULL OR NEW.last_used_step <= OLD.last_used_step THEN
    RAISE EXCEPTION 'O último passo TOTP usado só pode avançar.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_totp_factors_step_guard
  BEFORE UPDATE OF last_used_step ON iam.mfa_totp_factors
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_totp_factors_step_guard();

-- ---------------------------------------------------------------------------
-- Códigos de recuperação
-- ---------------------------------------------------------------------------
CREATE TABLE iam.mfa_recovery_codes (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid        NOT NULL,
  factor_id   uuid        NOT NULL,
  code_hash   bytea       NOT NULL,
  key_version smallint    NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  used_at     timestamptz,
  revoked_at  timestamptz,

  -- O código pertence ao fator da MESMA conta (a conta some em cascata pelo fator).
  CONSTRAINT mfa_recovery_codes_factor_fkey
    FOREIGN KEY (account_id, factor_id) REFERENCES iam.mfa_totp_factors (account_id, id) ON DELETE CASCADE,
  CONSTRAINT mfa_recovery_codes_hash_key UNIQUE (account_id, key_version, code_hash),
  CONSTRAINT mfa_recovery_codes_hash_length_check CHECK (octet_length(code_hash) = 32),
  CONSTRAINT mfa_recovery_codes_key_version_check CHECK (key_version BETWEEN 1 AND 32767),
  CONSTRAINT mfa_recovery_codes_final_state_check CHECK (used_at IS NULL OR revoked_at IS NULL),
  CONSTRAINT mfa_recovery_codes_dates_check CHECK (
    (used_at IS NULL OR used_at >= created_at) AND (revoked_at IS NULL OR revoked_at >= created_at)
  )
);

COMMENT ON TABLE iam.mfa_recovery_codes IS
  'Códigos de recuperação: só HMAC-SHA-256 (32 bytes) com a versão da chave de cada um. Uso ou revogação únicos e terminais.';

-- Códigos ainda utilizáveis de uma conta (contagem, revogação ao gerar lote novo).
CREATE INDEX mfa_recovery_codes_usable_idx ON iam.mfa_recovery_codes (account_id) WHERE used_at IS NULL AND revoked_at IS NULL;
-- Rotação da chave HMAC: códigos utilizáveis por versão.
CREATE INDEX mfa_recovery_codes_key_version_idx ON iam.mfa_recovery_codes (key_version) WHERE used_at IS NULL AND revoked_at IS NULL;

CREATE FUNCTION iam.mfa_recovery_codes_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ts timestamptz := clock_timestamp();
  factor_status text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.used_at IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Código de recuperação nasce sem uso nem revogação.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_at > ts THEN
      RAISE EXCEPTION 'Código de recuperação com data de criação no futuro.' USING ERRCODE = 'check_violation';
    END IF;
  ELSE
    IF (NEW.id, NEW.account_id, NEW.factor_id, NEW.code_hash, NEW.key_version, NEW.created_at)
       IS DISTINCT FROM (OLD.id, OLD.account_id, OLD.factor_id, OLD.code_hash, OLD.key_version, OLD.created_at) THEN
      RAISE EXCEPTION 'Código de recuperação é imutável.' USING ERRCODE = 'check_violation';
    END IF;
    IF OLD.used_at IS NOT NULL OR OLD.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Código de recuperação usado ou revogado não muda mais.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.revoked_at IS NOT NULL THEN
      IF NEW.used_at IS NOT NULL THEN
        RAISE EXCEPTION 'Uso e revogação do código são exclusivos.' USING ERRCODE = 'check_violation';
      END IF;
      NEW.revoked_at := ts;
      RETURN NEW;  -- revogar vale com qualquer status do fator
    END IF;
    IF NEW.used_at IS NULL THEN
      RETURN NEW;  -- nada mudou
    END IF;
    NEW.used_at := ts;
  END IF;
  -- Criar ou USAR um código exige o fator ATIVO da mesma conta. FOR SHARE conflita com a trava de quem
  -- desativa o fator: espera a desativação em curso e lê o status já gravado (nunca o anterior).
  SELECT f.status INTO factor_status
    FROM iam.mfa_totp_factors f
   WHERE f.account_id = NEW.account_id AND f.id = NEW.factor_id
     FOR SHARE;
  IF factor_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Código de recuperação exige fator TOTP ativo.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_recovery_codes_guard
  BEFORE INSERT OR UPDATE ON iam.mfa_recovery_codes
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_recovery_codes_guard();

-- ---------------------------------------------------------------------------
-- Autorizações de bootstrap (primeiro cadastro de administrador em production)
-- ---------------------------------------------------------------------------
CREATE TABLE iam.mfa_bootstrap_authorizations (
  id                   uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id           uuid        NOT NULL REFERENCES iam.accounts (id) ON DELETE CASCADE,
  token_hash           bytea       NOT NULL,
  -- Quem emitiu (conta administrativa), quando houver; NULL = procedimento administrativo de banco.
  issued_by_account_id uuid        REFERENCES iam.accounts (id) ON DELETE SET NULL,
  created_at           timestamptz NOT NULL DEFAULT now(),
  expires_at           timestamptz NOT NULL,
  consumed_at          timestamptz,
  revoked_at           timestamptz,

  -- Alvo da FK composta dos desafios de cadastro (conta + autorização).
  CONSTRAINT mfa_bootstrap_authorizations_account_id_id_key UNIQUE (account_id, id),
  CONSTRAINT mfa_bootstrap_authorizations_token_hash_key UNIQUE (token_hash),
  CONSTRAINT mfa_bootstrap_authorizations_token_hash_length_check CHECK (octet_length(token_hash) = 32),
  CONSTRAINT mfa_bootstrap_authorizations_window_check
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '24 hours'),
  CONSTRAINT mfa_bootstrap_authorizations_final_state_check CHECK (consumed_at IS NULL OR revoked_at IS NULL),
  CONSTRAINT mfa_bootstrap_authorizations_dates_check CHECK (
    (consumed_at IS NULL OR (consumed_at >= created_at AND consumed_at <= expires_at))
    AND (revoked_at IS NULL OR revoked_at >= created_at)
  ),
  CONSTRAINT mfa_bootstrap_authorizations_not_self_issued_check
    CHECK (issued_by_account_id IS NULL OR issued_by_account_id <> account_id)
);

COMMENT ON TABLE iam.mfa_bootstrap_authorizations IS
  'Autorização administrativa de uso único para o primeiro cadastro de MFA de administrador em production. Só o hash do token; emissão e revogação administrativas.';

-- No máximo uma autorização aberta (nem consumida nem revogada) por conta.
CREATE UNIQUE INDEX mfa_bootstrap_authorizations_one_open_idx ON iam.mfa_bootstrap_authorizations (account_id)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;
CREATE INDEX mfa_bootstrap_authorizations_expires_at_idx ON iam.mfa_bootstrap_authorizations (expires_at);

CREATE FUNCTION iam.mfa_bootstrap_authorizations_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ts timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.consumed_at IS NOT NULL OR NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Autorização de bootstrap nasce pendente.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_at > ts THEN
      RAISE EXCEPTION 'Autorização de bootstrap com data de criação no futuro.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.account_id, NEW.token_hash, NEW.issued_by_account_id, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.account_id, OLD.token_hash, OLD.issued_by_account_id, OLD.created_at, OLD.expires_at) THEN
    -- issued_by_account_id só pode virar NULL (ON DELETE SET NULL da conta emissora).
    IF NOT ((NEW.id, NEW.account_id, NEW.token_hash, NEW.created_at, NEW.expires_at)
              IS NOT DISTINCT FROM (OLD.id, OLD.account_id, OLD.token_hash, OLD.created_at, OLD.expires_at)
            AND NEW.issued_by_account_id IS NULL) THEN
      RAISE EXCEPTION 'Autorização de bootstrap é imutável.' USING ERRCODE = 'check_violation';
    END IF;
  END IF;
  IF (OLD.consumed_at IS NOT NULL OR OLD.revoked_at IS NOT NULL)
     AND (NEW.consumed_at, NEW.revoked_at) IS DISTINCT FROM (OLD.consumed_at, OLD.revoked_at) THEN
    RAISE EXCEPTION 'Autorização de bootstrap consumida ou revogada não muda mais.' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL THEN
    IF ts > OLD.expires_at THEN
      RAISE EXCEPTION 'Autorização de bootstrap expirada.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.consumed_at := ts;
  END IF;
  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    NEW.revoked_at := ts;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_bootstrap_authorizations_guard
  BEFORE INSERT OR UPDATE ON iam.mfa_bootstrap_authorizations
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_guard();

-- ---------------------------------------------------------------------------
-- Desafios de MFA (entre a senha e o segundo fator; nenhuma sessão antes dele)
-- ---------------------------------------------------------------------------
CREATE TABLE iam.mfa_challenges (
  id              uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id      uuid        NOT NULL REFERENCES iam.accounts (id) ON DELETE CASCADE,
  purpose         text        NOT NULL,
  token_hash      bytea       NOT NULL,
  -- Só para 'enroll': a autorização de bootstrap (da MESMA conta) que liberou o cadastro.
  bootstrap_id    uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  expires_at      timestamptz NOT NULL DEFAULT (now() + interval '5 minutes'),
  attempt_count   integer     NOT NULL DEFAULT 0,
  consumed_at     timestamptz,
  -- Encerramento de um desafio EXPIRADO sem consumo (libera um novo desafio para a mesma autorização).
  closed_at       timestamptz,
  ip_hash         bytea,
  user_agent_hash bytea,

  CONSTRAINT mfa_challenges_bootstrap_fkey
    FOREIGN KEY (account_id, bootstrap_id) REFERENCES iam.mfa_bootstrap_authorizations (account_id, id) ON DELETE CASCADE,
  CONSTRAINT mfa_challenges_token_hash_key UNIQUE (token_hash),
  CONSTRAINT mfa_challenges_purpose_check CHECK (purpose IN ('login', 'enroll')),
  CONSTRAINT mfa_challenges_purpose_bootstrap_check CHECK ((purpose = 'enroll') = (bootstrap_id IS NOT NULL)),
  CONSTRAINT mfa_challenges_token_hash_length_check CHECK (octet_length(token_hash) = 32),
  CONSTRAINT mfa_challenges_window_check CHECK (expires_at > created_at AND expires_at <= created_at + interval '5 minutes'),
  CONSTRAINT mfa_challenges_attempt_count_check CHECK (attempt_count BETWEEN 0 AND 5),
  CONSTRAINT mfa_challenges_consumed_check CHECK (consumed_at IS NULL OR (consumed_at >= created_at AND consumed_at <= expires_at)),
  CONSTRAINT mfa_challenges_closed_check CHECK (closed_at IS NULL OR (consumed_at IS NULL AND closed_at > expires_at)),
  CONSTRAINT mfa_challenges_ip_hash_length_check CHECK (ip_hash IS NULL OR octet_length(ip_hash) = 32),
  CONSTRAINT mfa_challenges_user_agent_hash_length_check CHECK (user_agent_hash IS NULL OR octet_length(user_agent_hash) = 32)
);

COMMENT ON TABLE iam.mfa_challenges IS
  'Desafios de MFA: token opaco (só o hash), 5 min, até 5 tentativas, consumo único. ip_hash/user_agent_hash só para auditoria (D10).';

-- Por autorização de bootstrap, no máximo UM desafio não consumido e não encerrado. Garantia de
-- concorrência independente do isolamento (sem now() no predicado: a expiração é resolvida pelo gatilho,
-- que encerra o desafio expirado antes de criar o próximo).
CREATE UNIQUE INDEX mfa_challenges_one_open_per_bootstrap_idx ON iam.mfa_challenges (bootstrap_id)
  WHERE consumed_at IS NULL AND closed_at IS NULL;
-- FK composta (exclusão da autorização) e busca dos desafios de uma autorização.
CREATE INDEX mfa_challenges_bootstrap_idx ON iam.mfa_challenges (bootstrap_id) WHERE bootstrap_id IS NOT NULL;
CREATE INDEX mfa_challenges_account_open_idx ON iam.mfa_challenges (account_id) WHERE consumed_at IS NULL AND closed_at IS NULL;
CREATE INDEX mfa_challenges_expires_at_idx ON iam.mfa_challenges (expires_at);

CREATE FUNCTION iam.mfa_challenges_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ts timestamptz := clock_timestamp();
  bootstrap_open boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.attempt_count <> 0 OR NEW.consumed_at IS NOT NULL OR NEW.closed_at IS NOT NULL THEN
      RAISE EXCEPTION 'Desafio de MFA nasce sem tentativas, consumo ou encerramento.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.created_at > ts THEN
      RAISE EXCEPTION 'Desafio de MFA com data de criação no futuro.' USING ERRCODE = 'check_violation';
    END IF;
    IF NEW.bootstrap_id IS NOT NULL THEN
      -- FOR SHARE conflita com a trava de quem revoga ou consome a autorização: espera e relê o estado atual.
      SELECT b.consumed_at IS NULL AND b.revoked_at IS NULL AND ts <= b.expires_at INTO bootstrap_open
        FROM iam.mfa_bootstrap_authorizations b
       WHERE b.account_id = NEW.account_id AND b.id = NEW.bootstrap_id
         FOR SHARE;
      IF bootstrap_open IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'Autorização de bootstrap inexistente, expirada, consumida ou revogada.' USING ERRCODE = 'check_violation';
      END IF;
      -- Desafio anterior desta autorização que EXPIROU sem consumo: encerrado agora (libera a vaga do índice
      -- único). Um anterior ainda válido continua ocupando a vaga: o novo é recusado.
      UPDATE iam.mfa_challenges c
         SET closed_at = ts
       WHERE c.bootstrap_id = NEW.bootstrap_id AND c.consumed_at IS NULL AND c.closed_at IS NULL AND c.expires_at < ts;
      IF EXISTS (SELECT 1 FROM iam.mfa_challenges c
                  WHERE c.bootstrap_id = NEW.bootstrap_id AND c.consumed_at IS NULL AND c.closed_at IS NULL) THEN
        RAISE EXCEPTION 'Já existe um desafio de cadastro válido para esta autorização.' USING ERRCODE = 'check_violation';
      END IF;
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.account_id, NEW.purpose, NEW.token_hash, NEW.bootstrap_id, NEW.created_at, NEW.expires_at, NEW.ip_hash, NEW.user_agent_hash)
     IS DISTINCT FROM (OLD.id, OLD.account_id, OLD.purpose, OLD.token_hash, OLD.bootstrap_id, OLD.created_at, OLD.expires_at, OLD.ip_hash, OLD.user_agent_hash) THEN
    RAISE EXCEPTION 'Desafio de MFA é imutável.' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.consumed_at IS NOT NULL OR OLD.closed_at IS NOT NULL THEN
    RAISE EXCEPTION 'Desafio de MFA já consumido ou encerrado.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.closed_at IS NOT NULL THEN
    -- Encerrar: só o desafio EXPIRADO e não consumido, sem outra alteração.
    IF ts <= OLD.expires_at OR NEW.consumed_at IS NOT NULL OR NEW.attempt_count <> OLD.attempt_count THEN
      RAISE EXCEPTION 'Só um desafio expirado e não consumido pode ser encerrado, sem outra alteração.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.closed_at := ts;
    RETURN NEW;
  END IF;
  IF ts > OLD.expires_at THEN
    RAISE EXCEPTION 'Desafio de MFA expirado.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.attempt_count NOT IN (OLD.attempt_count, OLD.attempt_count + 1) THEN
    RAISE EXCEPTION 'Tentativas do desafio só avançam de uma em uma.' USING ERRCODE = 'check_violation';
  END IF;
  IF NEW.consumed_at IS NOT NULL THEN
    IF OLD.attempt_count >= 5 OR NEW.attempt_count <> OLD.attempt_count THEN
      RAISE EXCEPTION 'Desafio de MFA sem tentativas disponíveis não pode ser consumido.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.consumed_at := ts;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_challenges_guard
  BEFORE INSERT OR UPDATE ON iam.mfa_challenges
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_challenges_guard();

-- Dispara sempre que a instrução INCLUI attempt_count no SET: a tentativa soma exatamente 1 ao valor ATUAL
-- da linha (relido após a trava). Valor absoluto desatualizado ou alteração nula são recusados.
CREATE FUNCTION iam.mfa_challenges_attempt_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NEW.attempt_count IS DISTINCT FROM OLD.attempt_count + 1 THEN
    RAISE EXCEPTION 'Cada tentativa soma exatamente uma ao valor atual.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_challenges_attempt_guard
  BEFORE UPDATE OF attempt_count ON iam.mfa_challenges
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_challenges_attempt_guard();

-- ---------------------------------------------------------------------------
-- CHECKs existentes ampliados (superconjuntos das listas atuais)
-- ---------------------------------------------------------------------------
-- Lista atual (create-iam-schema + add-tenant-switch-audit) + eventos de MFA e de bootstrap.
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

-- Lista atual (create-iam-schema) + contadores de tentativas de MFA por conta e por IP.
ALTER TABLE iam.auth_attempts
  DROP CONSTRAINT auth_attempts_scope_check,
  ADD CONSTRAINT auth_attempts_scope_check
    CHECK (scope IN ('login_ip', 'login_email', 'reset_ip', 'reset_email', 'mfa_account', 'mfa_ip'));

-- Lista atual (create-iam-schema + add-session-family) + 'mfa_changed' (D13: alterar o MFA revoga as outras sessões).
ALTER TABLE iam.sessions
  DROP CONSTRAINT sessions_revoked_reason_check,
  ADD CONSTRAINT sessions_revoked_reason_check
    CHECK (revoked_reason IN (
      'logout', 'logout_all', 'password_changed', 'password_reset', 'account_disabled',
      'account_deleted', 'role_changed', 'tenant_changed', 'mfa_elevated', 'rotated', 'admin',
      'token_reuse', 'mfa_changed'
    ));

-- ---------------------------------------------------------------------------
-- Privilégios do papel de execução (por coluna; sem DELETE/TRUNCATE/REFERENCES/TRIGGER/GRANT OPTION)
-- ---------------------------------------------------------------------------
-- Os gatilhos rodam com o papel de quem executa (sem SECURITY DEFINER): o que eles leem, travam (FOR SHARE
-- exige UPDATE em alguma coluna da tabela) e gravam está coberto pelos privilégios abaixo.
--
-- Fatores: a API lê o fator (inclusive o segredo CIFRADO, inútil sem a chave fora do banco), cria o
-- pendente (sem poder informar confirmação, uso ou desativação) e sinaliza status, confirmação, uso e
-- desativação (os horários são carimbados pelo banco). Recifragem do segredo: administrativa.
GRANT SELECT (id, account_id, status, secret_ciphertext, secret_nonce, key_version, created_at, pending_expires_at,
  confirmed_at, last_used_step, last_used_at, disabled_at) ON iam.mfa_totp_factors TO torres_runtime;
GRANT INSERT (account_id, secret_ciphertext, secret_nonce, key_version) ON iam.mfa_totp_factors TO torres_runtime;
GRANT UPDATE (status, confirmed_at, last_used_step, last_used_at, disabled_at) ON iam.mfa_totp_factors TO torres_runtime;

-- Códigos: a API grava hashes novos e marca uso ou revogação; nunca altera o hash.
GRANT SELECT (id, account_id, factor_id, code_hash, key_version, created_at, used_at, revoked_at) ON iam.mfa_recovery_codes TO torres_runtime;
GRANT INSERT (account_id, factor_id, code_hash, key_version) ON iam.mfa_recovery_codes TO torres_runtime;
GRANT UPDATE (used_at, revoked_at) ON iam.mfa_recovery_codes TO torres_runtime;

-- Desafios: a API cria (prazo até 5 min pelo CHECK), conta tentativas, consome e encerra o EXPIRADO
-- (closed_at; também feito pelo gatilho ao criar o próximo desafio de cadastro).
GRANT SELECT (id, account_id, purpose, token_hash, bootstrap_id, created_at, expires_at, attempt_count, consumed_at, closed_at)
  ON iam.mfa_challenges TO torres_runtime;
GRANT INSERT (account_id, purpose, token_hash, bootstrap_id, expires_at, ip_hash, user_agent_hash) ON iam.mfa_challenges TO torres_runtime;
GRANT UPDATE (attempt_count, consumed_at, closed_at) ON iam.mfa_challenges TO torres_runtime;

-- Bootstrap: a API só localiza e CONSOME; emitir e revogar são administrativos.
GRANT SELECT (id, account_id, token_hash, created_at, expires_at, consumed_at, revoked_at)
  ON iam.mfa_bootstrap_authorizations TO torres_runtime;
GRANT UPDATE (consumed_at) ON iam.mfa_bootstrap_authorizations TO torres_runtime;

-- Down Migration
--
-- Recusa (sem alterar nada) se existir QUALQUER dado de MFA: linha nas quatro tabelas, evento ou escopo
-- de tentativa novos, ou sessão revogada com 'mfa_changed'. Apagar segredos, códigos ou auditoria é
-- decisão manual que esta migration não toma. Trava as tabelas ANTES de verificar (nada novo surge entre
-- a verificação e as alterações). Sem CASCADE; o papel torres_runtime não é removido (os privilégios das
-- tabelas somem com elas).

LOCK TABLE iam.mfa_challenges, iam.mfa_recovery_codes, iam.mfa_totp_factors, iam.mfa_bootstrap_authorizations,
  iam.auth_events, iam.auth_attempts, iam.sessions IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.mfa_totp_factors)
     OR EXISTS (SELECT 1 FROM iam.mfa_recovery_codes)
     OR EXISTS (SELECT 1 FROM iam.mfa_challenges)
     OR EXISTS (SELECT 1 FROM iam.mfa_bootstrap_authorizations)
     OR EXISTS (SELECT 1 FROM iam.auth_events WHERE event IN (
          'mfa_enrollment_started', 'mfa_disabled', 'mfa_recovery_used', 'mfa_recovery_regenerated',
          'mfa_bootstrap_issued', 'mfa_bootstrap_consumed', 'mfa_bootstrap_revoked'))
     OR EXISTS (SELECT 1 FROM iam.auth_attempts WHERE scope IN ('mfa_account', 'mfa_ip'))
     OR EXISTS (SELECT 1 FROM iam.sessions WHERE revoked_reason = 'mfa_changed') THEN
    RAISE EXCEPTION 'Rollback de create-iam-mfa interrompido: existem dados de MFA (fatores, códigos, desafios, autorizações, eventos, tentativas ou sessões revogadas por mfa_changed). Decisão manual necessária; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

ALTER TABLE iam.sessions
  DROP CONSTRAINT sessions_revoked_reason_check,
  ADD CONSTRAINT sessions_revoked_reason_check
    CHECK (revoked_reason IN (
      'logout', 'logout_all', 'password_changed', 'password_reset', 'account_disabled',
      'account_deleted', 'role_changed', 'tenant_changed', 'mfa_elevated', 'rotated', 'admin',
      'token_reuse'
    ));

ALTER TABLE iam.auth_attempts
  DROP CONSTRAINT auth_attempts_scope_check,
  ADD CONSTRAINT auth_attempts_scope_check
    CHECK (scope IN ('login_ip', 'login_email', 'reset_ip', 'reset_email'));

ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_event_check,
  ADD CONSTRAINT auth_events_event_check
    CHECK (event IN (
      'login_succeeded', 'login_failed', 'logout', 'logout_all', 'session_revoked',
      'password_changed', 'password_reset_requested', 'password_reset_completed',
      'email_verification_sent', 'email_verified', 'account_locked', 'account_unlocked',
      'mfa_enrolled', 'mfa_verified', 'mfa_failed', 'tenant_switched'
    ));

-- Ordem inversa das dependências (sem CASCADE): desafios → códigos → fatores → autorizações. Os gatilhos
-- saem com as tabelas; as funções, logo depois.
DROP TABLE iam.mfa_challenges;
DROP FUNCTION iam.mfa_challenges_guard();
DROP FUNCTION iam.mfa_challenges_attempt_guard();
DROP TABLE iam.mfa_recovery_codes;
DROP FUNCTION iam.mfa_recovery_codes_guard();
DROP TABLE iam.mfa_totp_factors;
DROP FUNCTION iam.mfa_totp_factors_guard();
DROP FUNCTION iam.mfa_totp_factors_step_guard();
DROP TABLE iam.mfa_bootstrap_authorizations;
DROP FUNCTION iam.mfa_bootstrap_authorizations_guard();
