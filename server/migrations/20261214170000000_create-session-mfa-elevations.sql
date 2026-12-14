-- Up Migration
--
-- P1.5.2.5.2 (migration A) — elevação MFA recente da sessão. Ver docs/backend-mfa.md, "Elevação MFA".
--
-- `iam.sessions.mfa_verified_at` diz que a sessão passou pelo MFA NO LOGIN (nível de identidade, D2/B2) e
-- vale pela sessão inteira. A ELEVAÇÃO é outra coisa: prova recente do segundo fator, com prazo curto e
-- fixo (10 min na API; teto de 15 min imposto aqui), que nunca é renovada pelo uso. Uma linha por prova:
-- `login` (login concluído com MFA), `totp` ou `recovery_code` (elevação posterior).
--
-- Regras impostas pelo banco, para QUALQUER papel:
-- - FK composta (session_id, account_id) → iam.sessions (id, account_id): a elevação é da sessão E da conta
--   dela; outra conta não serve. Para isso, UNIQUE (id, account_id) em iam.sessions (nada é removido).
-- - Na criação (gatilho): created_at = relógio do banco; sessão existente, da mesma conta, NÃO revogada,
--   dentro dos dois prazos, com conta ativa (a linha da sessão é travada FOR SHARE: uma revogação
--   concorrente espera ou é vista); conta com fator TOTP ativo; nasce sem revogação.
-- - Prazo: expires_at > created_at e no máximo created_at + 15 min (CHECK).
-- - Depois de criada: imutável, exceto revoked_at NULL → relógio do banco, uma única vez.
-- - Revogar a sessão revoga as elevações abertas dela (gatilho AFTER UPDATE OF revoked_at em iam.sessions),
--   na mesma transação: sessão revogada nunca mantém elevação válida. Isso cobre logout, troca de empresa
--   (tenant_changed: a nova sessão NÃO recebe elevação) e rotação.
--   Ordem de travas: sessão → elevação (quem revogar as duas deve revogar a sessão).
-- - Validade efetiva (para a API, P1.5.2.5.3): revoked_at IS NULL, clock_timestamp() < expires_at E a
--   sessão continua ativa (uma sessão pode expirar por inatividade antes do fim da elevação).
--
-- Privilégios do papel de execução (mínimos): SELECT; INSERT só de session_id, account_id, source e
-- expires_at (id, created_at e revoked_at nunca vêm da API); UPDATE só de revoked_at; sem DELETE.
-- Funções SECURITY INVOKER (padrão) com search_path fixo: o que elas leem e travam está coberto pelos
-- privilégios de quem executa (SELECT em sessions/accounts/fatores; FOR SHARE exige UPDATE em alguma
-- coluna de iam.sessions, que o papel já tem).
--
-- Pré-requisito: o grupo torres_runtime existe (P1.5.1). Sem ele a migration falha sem alterar nada.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'torres_runtime') THEN
    RAISE EXCEPTION 'P1.5.2.5.2: o papel torres_runtime não existe (provisionamento da P1.5.1). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
END
$$;

-- Alvo da FK composta (id já é único; a combinação também é).
ALTER TABLE iam.sessions ADD CONSTRAINT sessions_id_account_id_key UNIQUE (id, account_id);

CREATE TABLE iam.session_mfa_elevations (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id  uuid        NOT NULL,
  account_id  uuid        NOT NULL,
  source      text        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,

  CONSTRAINT session_mfa_elevations_session_fkey
    FOREIGN KEY (session_id, account_id) REFERENCES iam.sessions (id, account_id) ON DELETE CASCADE,
  CONSTRAINT session_mfa_elevations_source_check CHECK (source IN ('login', 'totp', 'recovery_code')),
  CONSTRAINT session_mfa_elevations_window_check
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes'),
  CONSTRAINT session_mfa_elevations_revoked_check CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);

COMMENT ON TABLE iam.session_mfa_elevations IS
  'Elevação MFA recente da sessão (prova do segundo fator com prazo curto e fixo, nunca renovada pelo uso). Revogada junto com a sessão.';

-- Elevação aberta por sessão (consulta da API) e a FK (cascata da exclusão da sessão).
CREATE INDEX session_mfa_elevations_open_idx ON iam.session_mfa_elevations (session_id, expires_at) WHERE revoked_at IS NULL;
CREATE INDEX session_mfa_elevations_session_idx ON iam.session_mfa_elevations (session_id, account_id);

CREATE FUNCTION iam.session_mfa_elevations_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  ts timestamptz := clock_timestamp();
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL THEN
      RAISE EXCEPTION 'Elevação MFA nasce sem revogação.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.created_at := ts;
    -- Sessão ativa da MESMA conta, travada: revogação concorrente espera este INSERT terminar, ou já
    -- confirmada é vista aqui (a condição é reavaliada sobre a versão nova da linha).
    PERFORM 1
       FROM iam.sessions s
       JOIN iam.accounts a ON a.id = s.account_id
      WHERE s.id = NEW.session_id
        AND s.account_id = NEW.account_id
        AND s.revoked_at IS NULL
        AND s.idle_expires_at > ts
        AND s.absolute_expires_at > ts
        AND a.status = 'active'
        FOR SHARE OF s;
    IF NOT FOUND THEN
      RAISE EXCEPTION 'Elevação MFA só para sessão ativa da própria conta.' USING ERRCODE = 'check_violation';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = NEW.account_id AND f.status = 'active') THEN
      RAISE EXCEPTION 'Elevação MFA exige fator TOTP ativo.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  IF (NEW.id, NEW.session_id, NEW.account_id, NEW.source, NEW.created_at, NEW.expires_at)
     IS DISTINCT FROM (OLD.id, OLD.session_id, OLD.account_id, OLD.source, OLD.created_at, OLD.expires_at) THEN
    RAISE EXCEPTION 'Elevação MFA é imutável.' USING ERRCODE = 'check_violation';
  END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN
      RAISE EXCEPTION 'Elevação MFA já revogada não muda mais.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.revoked_at IS NOT NULL THEN
    NEW.revoked_at := ts; -- relógio do banco, nunca o valor enviado
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER session_mfa_elevations_guard
  BEFORE INSERT OR UPDATE ON iam.session_mfa_elevations
  FOR EACH ROW EXECUTE FUNCTION iam.session_mfa_elevations_guard();

-- Revogar a sessão revoga as elevações abertas dela (mesma transação).
CREATE FUNCTION iam.sessions_revoke_mfa_elevations() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    UPDATE iam.session_mfa_elevations e
       SET revoked_at = clock_timestamp()
     WHERE e.session_id = NEW.id AND e.account_id = NEW.account_id AND e.revoked_at IS NULL;
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER sessions_revoke_mfa_elevations
  AFTER UPDATE OF revoked_at ON iam.sessions
  FOR EACH ROW EXECUTE FUNCTION iam.sessions_revoke_mfa_elevations();

GRANT SELECT ON iam.session_mfa_elevations TO torres_runtime;
GRANT INSERT (session_id, account_id, source, expires_at) ON iam.session_mfa_elevations TO torres_runtime;
GRANT UPDATE (revoked_at) ON iam.session_mfa_elevations TO torres_runtime;

-- Down Migration
--
-- Recusa se existir QUALQUER elevação (desfazer apagaria o histórico; decisão manual). Sem elas: revoga os
-- privilégios, remove gatilhos, funções, tabela e a chave única composta de iam.sessions.

LOCK TABLE iam.sessions, iam.session_mfa_elevations IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.session_mfa_elevations) THEN
    RAISE EXCEPTION 'Rollback de create-session-mfa-elevations interrompido: existem elevações gravadas. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

REVOKE ALL ON iam.session_mfa_elevations FROM torres_runtime;
DROP TRIGGER sessions_revoke_mfa_elevations ON iam.sessions;
DROP FUNCTION iam.sessions_revoke_mfa_elevations();
DROP TRIGGER session_mfa_elevations_guard ON iam.session_mfa_elevations;
DROP FUNCTION iam.session_mfa_elevations_guard();
DROP TABLE iam.session_mfa_elevations;
ALTER TABLE iam.sessions DROP CONSTRAINT sessions_id_account_id_key;
