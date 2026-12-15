-- Up Migration
--
-- P1.5.2.5.4 (etapa 1) — prova MFA de operação crítica (nível N5). Ver docs/backend-mfa.md, "Prova de operação
-- crítica (N5)". Só a ESTRUTURA: nenhuma rota, serviço ou operação a usa ainda.
--
-- N5 = N4 (elevação recente) + um código TOTP enviado na própria requisição, conferido e consumido na MESMA
-- transação da operação. Uma linha por operação concluída: quem (conta e sessão), com que prova (fator e passo),
-- o quê (operação) e sobre quem (alvo). Operação desfeita → a prova também é desfeita (mesma transação).
--
-- Só TOTP: não há coluna para código de recuperação. Vale em todos os ambientes (nenhuma exceção no banco).
--
-- Regras impostas pelo banco, para QUALQUER papel:
-- - operation: lista FECHADA. Hoje só 'mfa_bootstrap_revoke' (revogar autorização de bootstrap do MFA; target_id =
--   iam.mfa_bootstrap_authorizations.id). Cada operação N5 nova exige a própria migration.
-- - target_id não tem FK: o alvo depende da operação. Ligar a operação à prova (o banco recusar a revogação sem
--   ela) é da etapa que implementar a operação.
-- - Na criação (gatilho), nesta ordem de travas: fator → sessão (a ordem global do MFA):
--   - fator ATIVO da conta, travado FOR NO KEY UPDATE (desativação concorrente espera ou é vista);
--   - totp_step = last_used_step do fator, gravado depois do INÍCIO desta transação e há no máximo 30 s. O passo
--     do cadastro e o de uma verificação anterior não servem;
--   - sessão da MESMA conta, não revogada, nos dois prazos, com conta ativa, travada FOR SHARE, e NASCIDA do login
--     com MFA (mfa_challenge_id gravado). Sucessora de rotação ou troca de empresa copia mfa_verified_at sem a
--     prova, então é recusada (falha fechada);
-- - Um passo TOTP, um uso, em QUALQUER ordem (23505): login, elevação N4 ou operação N5.
--   - aqui: UNIQUE (factor_id, totp_step) e recusa do passo que já é prova de uma sessão ou de uma elevação;
--   - em iam.sessions e iam.session_mfa_elevations: um gatilho NOVO em cada uma (as funções existentes não mudam)
--     recusa o passo já usado pelas outras. A elevação 'login' com o passo da PRÓPRIA sessão continua aceita: é a
--     mesma prova, conferida por session_mfa_elevations_proof.
--   Conferir não basta sob concorrência (uma transação não vê a outra antes do COMMIT): os três gatilhos travam
--   antes a linha do FATOR, em modos que conflitam entre tabelas diferentes — operação e sessão FOR NO KEY UPDATE,
--   elevação FOR SHARE. Quem chega depois espera e então vê o uso confirmado. Dentro da mesma tabela, o UNIQUE
--   resolve; por isso duas elevações com provas diferentes seguem simultâneas.
-- - Só acréscimo: UPDATE, DELETE e TRUNCATE recusados por gatilho. Exceção: a cascata da exclusão da CONTA. Não é
--   barreira contra quem administra o banco: o dono ou um superusuário pode desligar o gatilho ou apagar a tabela.
-- - FKs compostas pela conta. A da sessão e a do fator são verificadas no COMMIT (DEFERRABLE INITIALLY DEFERRED),
--   depois de todas as cascatas da exclusão da conta. Excluir SÓ a sessão de uma prova falha no COMMIT (23503).
--
-- Limites:
-- - o banco não confere o código TOTP (o segredo é cifrado com chaves da API): protege contra erro da aplicação,
--   não contra uma API comprometida;
-- - a elevação recente (N4) é conferida pela aplicação na mesma transação, não aqui;
-- - só os usos gravados nestas três tabelas contam aqui. O passo do cadastro ou de uma verificação sem registro é
--   barrado pela regra "gravado depois do início desta transação" e pelo avanço obrigatório de last_used_step.
--
-- Ordem de travas (a global): desafio → fator → sessão → elevação → prova. Na sessão, o gatilho novo roda DEPOIS de
-- sessions_mfa_proof (que consome o desafio); na elevação, ANTES de session_mfa_elevations_guard (que trava a
-- sessão). Os gatilhos BEFORE disparam em ordem alfabética: os nomes fazem parte do desenho. A API já tem o fator
-- travado (FOR NO KEY UPDATE) nos três fluxos, então para ela a trava é só uma reafirmação.
--
-- Privilégios do papel de execução (mínimos): INSERT só nas seis colunas da prova; SELECT de id (RETURNING id) e de
-- factor_id e totp_step (lidas pelos gatilhos de sessão e elevação, que rodam com o papel de quem insere). Sem
-- UPDATE, DELETE ou TRUNCATE. torres_app só por herança de torres_runtime. Nenhum privilégio novo em outra tabela:
-- SELECT ... FOR SHARE / FOR NO KEY UPDATE exige, além do SELECT, UPDATE em ao menos uma coluna da tabela travada,
-- e o papel já tem UPDATE (status, last_used_step) nos fatores e UPDATE (last_seen_at, idle_expires_at, revoked_at,
-- revoked_reason) nas sessões. Funções SECURITY INVOKER com search_path fixo.
-- Sem RLS, como as demais tabelas de iam sem coluna de empresa: a tabela não é de empresa, e a API não lê o conteúdo.
--
-- Pré-requisitos: torres_runtime existe (P1.5.1) e bind-session-mfa-elevation-proofs aplicada.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'torres_runtime') THEN
    RAISE EXCEPTION 'P1.5.2.5.4: o papel torres_runtime não existe (provisionamento da P1.5.1). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
END
$$;

CREATE TABLE iam.mfa_operation_proofs (
  id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id  uuid        NOT NULL,
  session_id  uuid        NOT NULL,
  factor_id   uuid        NOT NULL,
  totp_step   bigint      NOT NULL,
  operation   text        NOT NULL,
  target_id   uuid        NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT mfa_operation_proofs_account_fkey
    FOREIGN KEY (account_id) REFERENCES iam.accounts (id) ON DELETE CASCADE,
  CONSTRAINT mfa_operation_proofs_session_fkey
    FOREIGN KEY (session_id, account_id) REFERENCES iam.sessions (id, account_id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT mfa_operation_proofs_factor_fkey
    FOREIGN KEY (account_id, factor_id) REFERENCES iam.mfa_totp_factors (account_id, id) DEFERRABLE INITIALLY DEFERRED,
  CONSTRAINT mfa_operation_proofs_totp_step_key UNIQUE (factor_id, totp_step),
  CONSTRAINT mfa_operation_proofs_totp_step_check CHECK (totp_step >= 0),
  CONSTRAINT mfa_operation_proofs_operation_check CHECK (operation IN ('mfa_bootstrap_revoke'))
);

COMMENT ON TABLE iam.mfa_operation_proofs IS
  'Prova MFA (TOTP) consumida por uma operação crítica (N5), gravada na mesma transação da operação. Só acréscimo; um passo TOTP, uma operação.';
COMMENT ON COLUMN iam.mfa_operation_proofs.target_id IS
  'Alvo da operação. mfa_bootstrap_revoke: iam.mfa_bootstrap_authorizations.id.';

-- Cascata da exclusão da conta e verificação das FKs (conta; sessão + conta).
CREATE INDEX mfa_operation_proofs_account_idx ON iam.mfa_operation_proofs (account_id);
CREATE INDEX mfa_operation_proofs_session_idx ON iam.mfa_operation_proofs (session_id, account_id);

CREATE FUNCTION iam.mfa_operation_proofs_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  -- Início desta transação: o passo precisa ter sido gravado depois dele.
  started timestamptz := now();
  factor_status text;
  factor_step bigint;
  factor_used_at timestamptz;
BEGIN
  -- 1. Fator da MESMA conta, travado primeiro (ordem global: fator → sessão). FOR NO KEY UPDATE: em série com a
  --    criação de sessão e de elevação que usem um passo deste fator.
  SELECT f.status, f.last_used_step, f.last_used_at
    INTO factor_status, factor_step, factor_used_at
    FROM iam.mfa_totp_factors f
   WHERE f.account_id = NEW.account_id AND f.id = NEW.factor_id
     FOR NO KEY UPDATE;
  IF factor_status IS DISTINCT FROM 'active' THEN
    RAISE EXCEPTION 'Prova de operação exige o fator TOTP ATIVO da própria conta.' USING ERRCODE = 'check_violation';
  END IF;

  -- 2. Passo: o último gravado no fator, nesta transação (ou depois do início dela) e há no máximo 30 s.
  IF (factor_step = NEW.totp_step
      AND factor_used_at >= started
      AND factor_used_at >= clock_timestamp() - interval '30 seconds') IS NOT TRUE THEN
    RAISE EXCEPTION 'Prova TOTP da operação ausente, diferente do último passo gravado ou fora desta transação.' USING ERRCODE = 'check_violation';
  END IF;

  -- 3. Sessão ativa da MESMA conta, nascida do login com MFA, travada: revogação concorrente espera ou é vista.
  PERFORM 1
     FROM iam.sessions s
     JOIN iam.accounts a ON a.id = s.account_id
    WHERE s.id = NEW.session_id
      AND s.account_id = NEW.account_id
      AND s.revoked_at IS NULL
      AND s.idle_expires_at > clock_timestamp()
      AND s.absolute_expires_at > clock_timestamp()
      AND s.mfa_verified_at IS NOT NULL
      AND s.mfa_challenge_id IS NOT NULL
      AND a.status = 'active'
      FOR SHARE OF s;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Prova de operação só para sessão ativa da própria conta, nascida do login com MFA.' USING ERRCODE = 'check_violation';
  END IF;

  -- 4. Um passo, um uso: o do login e o de uma elevação não servem (outra operação: UNIQUE).
  IF EXISTS (SELECT 1 FROM iam.sessions s WHERE s.mfa_factor_id = NEW.factor_id AND s.mfa_totp_step = NEW.totp_step)
     OR EXISTS (SELECT 1 FROM iam.session_mfa_elevations e WHERE e.factor_id = NEW.factor_id AND e.totp_step = NEW.totp_step) THEN
    RAISE EXCEPTION 'Passo TOTP já usado em login ou elevação.' USING ERRCODE = 'unique_violation';
  END IF;

  NEW.created_at := clock_timestamp(); -- relógio do banco, nunca o valor enviado
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_operation_proofs_guard
  BEFORE INSERT ON iam.mfa_operation_proofs
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_operation_proofs_guard();

-- ---------------------------------------------------------------------------
-- Exclusividade no sentido inverso: login e elevação não usam o passo de uma operação (nem um o do outro)
-- ---------------------------------------------------------------------------

-- 'exclusive_step' < 'guard' < 'proof': o fator é travado ANTES da sessão.
CREATE FUNCTION iam.session_mfa_elevations_exclusive_step() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM iam.mfa_totp_factors f
    WHERE f.account_id = NEW.account_id AND f.id = NEW.factor_id
      FOR SHARE;
  IF EXISTS (SELECT 1 FROM iam.mfa_operation_proofs p WHERE p.factor_id = NEW.factor_id AND p.totp_step = NEW.totp_step)
     OR (NEW.source <> 'login'
         AND EXISTS (SELECT 1 FROM iam.sessions s WHERE s.mfa_factor_id = NEW.factor_id AND s.mfa_totp_step = NEW.totp_step)) THEN
    RAISE EXCEPTION 'Passo TOTP já usado em login ou operação.' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER session_mfa_elevations_exclusive_step
  BEFORE INSERT ON iam.session_mfa_elevations
  FOR EACH ROW WHEN (NEW.totp_step IS NOT NULL)
  EXECUTE FUNCTION iam.session_mfa_elevations_exclusive_step();

-- 'sessions_mfa_proof' < 'sessions_mfa_step_exclusive': o desafio é consumido ANTES de travar o fator.
CREATE FUNCTION iam.sessions_mfa_step_exclusive() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  PERFORM 1 FROM iam.mfa_totp_factors f
    WHERE f.account_id = NEW.account_id AND f.id = NEW.mfa_factor_id
      FOR NO KEY UPDATE;
  IF EXISTS (SELECT 1 FROM iam.mfa_operation_proofs p WHERE p.factor_id = NEW.mfa_factor_id AND p.totp_step = NEW.mfa_totp_step)
     OR EXISTS (SELECT 1 FROM iam.session_mfa_elevations e WHERE e.factor_id = NEW.mfa_factor_id AND e.totp_step = NEW.mfa_totp_step) THEN
    RAISE EXCEPTION 'Passo TOTP já usado em elevação ou operação.' USING ERRCODE = 'unique_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER sessions_mfa_step_exclusive
  BEFORE INSERT ON iam.sessions
  FOR EACH ROW WHEN (NEW.mfa_totp_step IS NOT NULL)
  EXECUTE FUNCTION iam.sessions_mfa_step_exclusive();

-- ---------------------------------------------------------------------------
-- Só acréscimo (os gatilhos valem também para o dono, que pode desligá-los)
-- ---------------------------------------------------------------------------
CREATE FUNCTION iam.mfa_operation_proofs_append_only() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Cascata da exclusão da conta: chamada aninhada (ação da FK) E a conta já não existe.
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 AND NOT EXISTS (SELECT 1 FROM iam.accounts a WHERE a.id = OLD.account_id) THEN
      RETURN OLD;
    END IF;
  END IF;
  RAISE EXCEPTION 'Prova de operação é só acréscimo: % não é permitido.', TG_OP USING ERRCODE = 'check_violation';
END;
$$;

CREATE TRIGGER mfa_operation_proofs_append_only
  BEFORE UPDATE OR DELETE ON iam.mfa_operation_proofs
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_operation_proofs_append_only();
CREATE TRIGGER mfa_operation_proofs_no_truncate
  BEFORE TRUNCATE ON iam.mfa_operation_proofs
  FOR EACH STATEMENT EXECUTE FUNCTION iam.mfa_operation_proofs_append_only();

GRANT SELECT (id, factor_id, totp_step) ON iam.mfa_operation_proofs TO torres_runtime;
GRANT INSERT (account_id, session_id, factor_id, totp_step, operation, target_id) ON iam.mfa_operation_proofs TO torres_runtime;

-- Down Migration
--
-- Recusa se existir QUALQUER prova (desfazer apagaria o registro de operações críticas; decisão manual). Sem elas:
-- revoga os privilégios e remove só o que o Up criou (gatilhos, funções e a tabela, com índices e restrições). Em
-- iam.sessions e iam.session_mfa_elevations saem só os gatilhos novos; como as funções antigas não foram tocadas, o
-- comportamento volta a ser exatamente o anterior. DROP TABLE não dispara os gatilhos de só acréscimo.

LOCK TABLE iam.sessions, iam.session_mfa_elevations, iam.mfa_operation_proofs IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.mfa_operation_proofs) THEN
    RAISE EXCEPTION 'Rollback de create-mfa-operation-proofs interrompido: existem provas de operação gravadas. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

REVOKE ALL ON iam.mfa_operation_proofs FROM torres_runtime;
DROP TRIGGER sessions_mfa_step_exclusive ON iam.sessions;
DROP FUNCTION iam.sessions_mfa_step_exclusive();
DROP TRIGGER session_mfa_elevations_exclusive_step ON iam.session_mfa_elevations;
DROP FUNCTION iam.session_mfa_elevations_exclusive_step();
DROP TRIGGER mfa_operation_proofs_no_truncate ON iam.mfa_operation_proofs;
DROP TRIGGER mfa_operation_proofs_append_only ON iam.mfa_operation_proofs;
DROP TRIGGER mfa_operation_proofs_guard ON iam.mfa_operation_proofs;
DROP FUNCTION iam.mfa_operation_proofs_append_only();
DROP FUNCTION iam.mfa_operation_proofs_guard();
DROP TABLE iam.mfa_operation_proofs;
