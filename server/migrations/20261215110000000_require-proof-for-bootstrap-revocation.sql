-- Up Migration
--
-- P1.5.2.5.5 (etapa 1) — a API passa a poder REVOGAR uma autorização de bootstrap do MFA, mas só com a prova de
-- operação (N5) daquela revogação. Consumo do TOTP, prova, revogação e evento ficam presos à MESMA transação. Ver
-- docs/backend-mfa.md, "Revogação de bootstrap com prova". Só a estrutura: nenhum serviço ou rota a usa ainda.
--
-- "Mesma transação" é comparada pelo IDENTIFICADOR dela (pg_current_xact_id(), xid8, 64 bits), nunca pelo relógio:
-- uma prova confirmada por outra transação depois do nosso início também passaria numa comparação de horário. Dentro
-- de um SAVEPOINT a função devolve o identificador da transação principal, então o fluxo com savepoint é válido.
--
-- A. Prova (iam.mfa_operation_proofs.transaction_id): carimbada pelo gatilho na criação, sobrescrevendo qualquer valor.
--    UNIQUE (transação, operação, alvo). A prova já era só de acréscimo, então o carimbo não muda depois.
-- B. Consumo do TOTP (iam.mfa_totp_factors.last_used_transaction_id): carimbado pelo gatilho só quando last_used_step
--    muda num fator já ATIVO. A prova exige que o carimbo do fator seja o desta transação.
--    - NULL (fator anterior a esta migration, ou o passo da ATIVAÇÃO) não autoriza: falha fechada até o próximo uso.
--    - Login e elevação N4 continuam com as regras deles; a exclusividade do passo entre os três não muda.
-- C. Nenhuma prova órfã: gatilho de restrição adiado. No COMMIT, a prova precisa estar vinculada à revogação do alvo;
--    senão a transação inteira falha (23514). Operação nova na lista sem regra aqui também falha (falha fechada).
--    - Não é uma FK da prova para a autorização: ela impediria excluir a conta alvo depois (a autorização sai em
--      cascata). O gatilho só confere a transação que CRIA a prova.
-- D. Vínculo iam.mfa_bootstrap_authorizations.revocation_proof_id, gravado só pelo GATILHO: ele localiza a prova desta
--    transação, desta autorização e do MESMO autor. Valor informado na instrução é recusado, para qualquer papel.
--    - FK composta (prova, autor, autorização) → (id, account_id, target_id) da prova, verificada no COMMIT, e UNIQUE:
--      uma prova, uma revogação.
-- E. Quem precisa da prova: todo papel que NÃO seja dono da tabela (torres_runtime e quem o herda, torres_app), para
--    autorização 'administrator' ou 'emergency'. Exceção: o dono (papel de migrations, ou superusuário) continua
--    revogando sem prova, pelas regras de autoria de antes (mfa_bootstrap_authorizations_revoker). A API recusa subir
--    com um papel que seja dono ou membro do dono (runtime-role-guard.ts).
-- F. Auditoria: o BANCO grava 'mfa_bootstrap_revoked' na revogação, nos dois caminhos. Quem revoga não grava o evento.
--    - iam.auth_events.bootstrap_authorization_id identifica a autorização (sempre) e operation_proof_id, a prova
--      (NULL na revogação administrativa). account_id é a conta ALVO; session_id é a sessão do AUTOR, vinda da prova.
--      Sem FK, como as outras colunas de auditoria: o evento sobrevive às exclusões.
--    - Índice único pela autorização, que só pode ser revogada uma vez: no máximo um evento, com ou sem prova.
--    - Gatilho em iam.auth_events, só para este evento e para QUALQUER papel: recusa a gravação direta (só vale a
--      aninhada, feita pelo gatilho da revogação) e confere autorização, conta, prova e sessão.
--    - Política de INSERT NOVA e separada para torres_runtime (a dos 14 eventos não muda), também por transaction_id.
--    - Eventos anteriores a esta migration ficam sem os identificadores (NULL); nada é preenchido retroativamente.
--
-- Ordem dos gatilhos BEFORE (alfabética; os nomes fazem parte do desenho):
-- - fator: guard → step_guard → step_transaction;
-- - prova: guard (trava o fator e a sessão, confere o passo) → transaction;
-- - autorização: eligibility → guard (carimba revoked_at) → [origin] → revocation_proof → revoker; AFTER: evento.
-- Nenhuma trava nova: a ordem global (fator → sessão → elevação → prova) continua.
--
-- Limites:
-- - o banco não confere o código TOTP em si nem a elevação N4 (aplicação, na mesma transação);
-- - a elevação N4 continua aceitando um passo gravado há até 30 s por OUTRA transação, se ninguém o usou;
-- - a recusa de prova órfã só aparece no COMMIT: o serviço precisa tratar o erro nele. Revogação que não encontra a
--   autorização aberta (0 linhas) tem de desfazer a transação;
-- - criar a prova, revogar e excluir a conta alvo na MESMA transação falha no COMMIT; em outra transação, não;
-- - restauração lógica em outro cluster recomeça a numeração de transações. As provas restauradas já estão vinculadas,
--   e o passo do fator continua limitado a 30 s;
-- - se a conta do autor for excluída, a prova sai em cascata e revoked_by_account_id vira NULL (regra anterior);
--   revocation_proof_id fica como registro de que houve prova (a FK composta não se aplica com autor NULL);
-- - o dono ou um superusuário pode desligar gatilhos.
--
-- Privilégios novos de torres_runtime (por coluna; torres_app só por herança). Gatilhos e políticas rodam com o papel
-- de quem executa (SECURITY DEFINER não é usado neste projeto), por isso as leituras:
-- - fator: SELECT (last_used_transaction_id);
-- - provas: SELECT (account_id, session_id, operation, target_id, transaction_id);
-- - autorizações: SELECT (revocation_proof_id) e UPDATE (revoked_at, revoked_by_account_id).
-- Sem escrita nos identificadores de transação nem no vínculo. Em iam.auth_events nada é concedido: o INSERT de tabela
-- já alcança as colunas novas, e o gatilho e o CHECK é que as protegem.
--
-- Pré-requisitos: create-mfa-operation-proofs e add-mfa-bootstrap-origin aplicadas; nenhuma prova gravada. Aplicar com
-- a API parada (ACCESS EXCLUSIVE em quatro tabelas).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'torres_runtime') THEN
    RAISE EXCEPTION 'P1.5.2.5.5: o papel torres_runtime não existe (provisionamento da P1.5.1). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
END
$$;

LOCK TABLE iam.mfa_totp_factors, iam.mfa_bootstrap_authorizations, iam.mfa_operation_proofs, iam.auth_events IN ACCESS EXCLUSIVE MODE;

-- Prova anterior não tem como receber a transação que a criou, e nenhuma operação podia usá-la.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.mfa_operation_proofs) THEN
    RAISE EXCEPTION 'P1.5.2.5.5: já existem provas de operação, sem a transação de origem. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

-- ---------------------------------------------------------------------------
-- B. Fator: transação que consumiu o último passo
-- ---------------------------------------------------------------------------
ALTER TABLE iam.mfa_totp_factors ADD COLUMN last_used_transaction_id xid8;

COMMENT ON COLUMN iam.mfa_totp_factors.last_used_transaction_id IS
  'Transação que gravou last_used_step com o fator já ativo (gatilho). NULL: passo da ativação ou anterior a esta coluna; não serve para N5.';

CREATE FUNCTION iam.mfa_totp_factors_step_transaction() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- O valor nunca vem de quem executa.
  IF TG_OP = 'INSERT' THEN
    NEW.last_used_transaction_id := NULL;
  ELSIF NEW.last_used_step IS NOT DISTINCT FROM OLD.last_used_step THEN
    NEW.last_used_transaction_id := OLD.last_used_transaction_id;
  ELSIF OLD.status = 'active' THEN
    NEW.last_used_transaction_id := pg_current_xact_id();
  ELSE
    NEW.last_used_transaction_id := NULL; -- passo da ativação: não autoriza operação
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_totp_factors_step_transaction
  BEFORE INSERT OR UPDATE ON iam.mfa_totp_factors
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_totp_factors_step_transaction();

-- ---------------------------------------------------------------------------
-- A. Prova: transação que a criou, a mesma do consumo do passo
-- ---------------------------------------------------------------------------
ALTER TABLE iam.mfa_operation_proofs
  ADD COLUMN transaction_id xid8 NOT NULL,
  ADD CONSTRAINT mfa_operation_proofs_transaction_operation_target_key UNIQUE (transaction_id, operation, target_id),
  -- Alvo da FK composta da autorização (id já é único; a combinação também é).
  ADD CONSTRAINT mfa_operation_proofs_id_account_id_target_id_key UNIQUE (id, account_id, target_id);

COMMENT ON COLUMN iam.mfa_operation_proofs.transaction_id IS
  'Transação que criou a prova (gatilho; valor enviado é sobrescrito). Só vale para a operação feita nela.';

-- 'guard' < 'transaction': o fator já está travado e o passo já foi conferido.
CREATE FUNCTION iam.mfa_operation_proofs_transaction() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  consumed_in xid8;
BEGIN
  NEW.transaction_id := pg_current_xact_id();
  SELECT f.last_used_transaction_id INTO consumed_in
    FROM iam.mfa_totp_factors f
   WHERE f.account_id = NEW.account_id AND f.id = NEW.factor_id;
  IF consumed_in IS DISTINCT FROM NEW.transaction_id THEN
    RAISE EXCEPTION 'Prova de operação exige o passo TOTP consumido nesta transação.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_operation_proofs_transaction
  BEFORE INSERT ON iam.mfa_operation_proofs
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_operation_proofs_transaction();

-- ---------------------------------------------------------------------------
-- D e E. Autorização: vínculo com a prova
-- ---------------------------------------------------------------------------
ALTER TABLE iam.mfa_bootstrap_authorizations
  ADD COLUMN revocation_proof_id uuid,
  ADD CONSTRAINT mfa_bootstrap_authorizations_revocation_proof_fkey
    FOREIGN KEY (revocation_proof_id, revoked_by_account_id, id)
    REFERENCES iam.mfa_operation_proofs (id, account_id, target_id) DEFERRABLE INITIALLY DEFERRED,
  ADD CONSTRAINT mfa_bootstrap_authorizations_revocation_proof_key UNIQUE (revocation_proof_id),
  ADD CONSTRAINT mfa_bootstrap_authorizations_revocation_proof_state_check
    CHECK (revocation_proof_id IS NULL OR revoked_at IS NOT NULL);

COMMENT ON COLUMN iam.mfa_bootstrap_authorizations.revocation_proof_id IS
  'Prova N5 da revogação, gravada pelo gatilho. NULL: não revogada, ou revogada pelo dono do banco (procedimento administrativo, sem prova).';

CREATE FUNCTION iam.mfa_bootstrap_authorizations_revocation_proof() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  proof_id uuid;
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revocation_proof_id IS NOT NULL THEN
      RAISE EXCEPTION 'Autorização de bootstrap nasce sem prova de revogação.' USING ERRCODE = 'check_violation';
    END IF;
    RETURN NEW;
  END IF;

  -- O vínculo nunca vem de quem executa (nem do dono) e não muda depois.
  IF NEW.revocation_proof_id IS DISTINCT FROM OLD.revocation_proof_id THEN
    RAISE EXCEPTION 'Prova da revogação é definida só pelo banco e não muda.' USING ERRCODE = 'check_violation';
  END IF;

  IF OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL THEN
    -- No máximo uma linha: UNIQUE (transaction_id, operation, target_id).
    SELECT p.id INTO proof_id
      FROM iam.mfa_operation_proofs p
     WHERE p.transaction_id = pg_current_xact_id()
       AND p.operation = 'mfa_bootstrap_revoke'
       AND p.target_id = OLD.id
       AND p.account_id = NEW.revoked_by_account_id;
    -- Sem prova (inclusive sem autor): só o dono da tabela, no procedimento administrativo.
    IF proof_id IS NULL
       AND (SELECT pg_has_role(current_user, c.relowner, 'USAGE') FROM pg_class c WHERE c.oid = TG_RELID) IS NOT TRUE THEN
      RAISE EXCEPTION 'Revogação de autorização de bootstrap exige a prova de operação do autor, nesta transação.' USING ERRCODE = 'check_violation';
    END IF;
    NEW.revocation_proof_id := proof_id;
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER mfa_bootstrap_authorizations_revocation_proof
  BEFORE INSERT OR UPDATE ON iam.mfa_bootstrap_authorizations
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_revocation_proof();

-- ---------------------------------------------------------------------------
-- F. Auditoria automática e única
-- ---------------------------------------------------------------------------
ALTER TABLE iam.auth_events
  ADD COLUMN bootstrap_authorization_id uuid,
  ADD COLUMN operation_proof_id uuid,
  -- Só este evento usa as colunas; evento antigo, sem elas, continua válido (inclusive no SET NULL da conta).
  ADD CONSTRAINT auth_events_bootstrap_revocation_check CHECK (
    (bootstrap_authorization_id IS NULL AND operation_proof_id IS NULL)
    OR (event = 'mfa_bootstrap_revoked' AND bootstrap_authorization_id IS NOT NULL)
  );

COMMENT ON COLUMN iam.auth_events.bootstrap_authorization_id IS
  'Autorização de bootstrap revogada (só mfa_bootstrap_revoked; NULL em eventos anteriores à coluna). Sem FK: a auditoria sobrevive à exclusão.';
COMMENT ON COLUMN iam.auth_events.operation_proof_id IS
  'Prova N5 da revogação (só mfa_bootstrap_revoked; NULL = procedimento administrativo do dono do banco). Sem FK.';

CREATE UNIQUE INDEX auth_events_bootstrap_authorization_key ON iam.auth_events (bootstrap_authorization_id)
  WHERE bootstrap_authorization_id IS NOT NULL;

CREATE FUNCTION iam.auth_events_bootstrap_revoked_guard() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- Profundidade 1 = INSERT direto, inclusive na mesma instrução da revogação (CTE). A profundidade sozinha não é
  -- barreira; os dados também precisam corresponder a uma revogação, e o índice único impede o segundo evento.
  IF pg_trigger_depth() < 2 OR NOT EXISTS (
       SELECT 1
         FROM iam.mfa_bootstrap_authorizations b
         LEFT JOIN iam.mfa_operation_proofs p ON p.id = b.revocation_proof_id
        WHERE b.id = NEW.bootstrap_authorization_id
          AND b.account_id = NEW.account_id
          AND b.revoked_at IS NOT NULL
          AND b.revocation_proof_id IS NOT DISTINCT FROM NEW.operation_proof_id
          AND p.session_id IS NOT DISTINCT FROM NEW.session_id
     ) THEN
    RAISE EXCEPTION 'O evento mfa_bootstrap_revoked é gravado só pelo banco, na revogação da autorização.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER auth_events_bootstrap_revoked_guard
  BEFORE INSERT ON iam.auth_events
  FOR EACH ROW WHEN (NEW.event = 'mfa_bootstrap_revoked')
  EXECUTE FUNCTION iam.auth_events_bootstrap_revoked_guard();

CREATE FUNCTION iam.mfa_bootstrap_authorizations_revocation_event() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO iam.auth_events (account_id, event, session_id, bootstrap_authorization_id, operation_proof_id)
  VALUES (
    NEW.account_id,
    'mfa_bootstrap_revoked',
    (SELECT p.session_id FROM iam.mfa_operation_proofs p WHERE p.id = NEW.revocation_proof_id),
    NEW.id,
    NEW.revocation_proof_id
  );
  RETURN NULL;
END;
$$;

-- AFTER: a linha já revogada e vinculada é visível para o gatilho e a política de iam.auth_events.
CREATE TRIGGER mfa_bootstrap_authorizations_revocation_event
  AFTER UPDATE ON iam.mfa_bootstrap_authorizations
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_revocation_event();

-- Permissiva e só para este evento: soma-se a auth_events_runtime_insert, que não muda.
CREATE POLICY auth_events_runtime_bootstrap_revoked ON iam.auth_events
  FOR INSERT TO torres_runtime
  WITH CHECK (
    event = 'mfa_bootstrap_revoked'
    AND EXISTS (
      SELECT 1
        FROM iam.mfa_bootstrap_authorizations b
        JOIN iam.mfa_operation_proofs p ON p.id = b.revocation_proof_id AND p.target_id = b.id
       WHERE b.id = auth_events.bootstrap_authorization_id
         AND b.account_id = auth_events.account_id
         AND b.revoked_at IS NOT NULL
         AND p.id = auth_events.operation_proof_id
         AND p.operation = 'mfa_bootstrap_revoke'
         AND p.session_id = auth_events.session_id
         AND p.transaction_id = pg_current_xact_id()
    )
  );

-- ---------------------------------------------------------------------------
-- C. Nenhuma prova sem a operação (conferido no COMMIT)
-- ---------------------------------------------------------------------------
CREATE FUNCTION iam.mfa_operation_proofs_completed() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  -- A conta do autor foi excluída nesta mesma transação: a prova já não existe.
  IF NOT EXISTS (SELECT 1 FROM iam.mfa_operation_proofs p WHERE p.id = NEW.id) THEN
    RETURN NULL;
  END IF;
  IF NEW.operation = 'mfa_bootstrap_revoke' AND EXISTS (
       SELECT 1 FROM iam.mfa_bootstrap_authorizations b
        WHERE b.id = NEW.target_id AND b.revocation_proof_id = NEW.id AND b.revoked_at IS NOT NULL
     ) THEN
    RETURN NULL;
  END IF;
  RAISE EXCEPTION 'Prova de operação sem a operação correspondente na mesma transação.' USING ERRCODE = 'check_violation';
END;
$$;

CREATE CONSTRAINT TRIGGER mfa_operation_proofs_completed
  AFTER INSERT ON iam.mfa_operation_proofs
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION iam.mfa_operation_proofs_completed();

GRANT SELECT (last_used_transaction_id) ON iam.mfa_totp_factors TO torres_runtime;
GRANT SELECT (account_id, session_id, operation, target_id, transaction_id) ON iam.mfa_operation_proofs TO torres_runtime;
GRANT SELECT (revocation_proof_id) ON iam.mfa_bootstrap_authorizations TO torres_runtime;
GRANT UPDATE (revoked_at, revoked_by_account_id) ON iam.mfa_bootstrap_authorizations TO torres_runtime;

-- Down Migration
--
-- Recusa se existir QUALQUER prova, revogação vinculada ou evento com a autorização identificada (a ligação se
-- perderia; decisão manual). Isso inclui a revogação administrativa feita depois do Up. Sem elas: retira os
-- privilégios e a política novos e remove só o que o Up criou. A API volta a não revogar (42501), o dono continua
-- revogando pelas regras anteriores e o evento volta a depender de quem revoga: REVOKE_BOOTSTRAP_SQL
-- (mfa-bootstrap.ts) não o grava mais e falha sem a coluna nova, então o código precisa voltar junto.
-- Só se perde last_used_transaction_id, que não tem valor depois da transação.

LOCK TABLE iam.mfa_totp_factors, iam.mfa_bootstrap_authorizations, iam.mfa_operation_proofs, iam.auth_events IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.mfa_operation_proofs)
     OR EXISTS (SELECT 1 FROM iam.mfa_bootstrap_authorizations WHERE revocation_proof_id IS NOT NULL)
     OR EXISTS (SELECT 1 FROM iam.auth_events WHERE bootstrap_authorization_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Rollback de require-proof-for-bootstrap-revocation interrompido: há provas, revogações vinculadas ou eventos de revogação identificados. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

REVOKE UPDATE (revoked_at, revoked_by_account_id) ON iam.mfa_bootstrap_authorizations FROM torres_runtime;
REVOKE SELECT (revocation_proof_id) ON iam.mfa_bootstrap_authorizations FROM torres_runtime;
DROP POLICY auth_events_runtime_bootstrap_revoked ON iam.auth_events;
REVOKE SELECT (account_id, session_id, operation, target_id, transaction_id) ON iam.mfa_operation_proofs FROM torres_runtime;
REVOKE SELECT (last_used_transaction_id) ON iam.mfa_totp_factors FROM torres_runtime;

DROP TRIGGER mfa_operation_proofs_completed ON iam.mfa_operation_proofs;
DROP FUNCTION iam.mfa_operation_proofs_completed();
DROP TRIGGER mfa_bootstrap_authorizations_revocation_event ON iam.mfa_bootstrap_authorizations;
DROP FUNCTION iam.mfa_bootstrap_authorizations_revocation_event();
DROP TRIGGER auth_events_bootstrap_revoked_guard ON iam.auth_events;
DROP FUNCTION iam.auth_events_bootstrap_revoked_guard();
DROP TRIGGER mfa_bootstrap_authorizations_revocation_proof ON iam.mfa_bootstrap_authorizations;
DROP FUNCTION iam.mfa_bootstrap_authorizations_revocation_proof();
DROP TRIGGER mfa_operation_proofs_transaction ON iam.mfa_operation_proofs;
DROP FUNCTION iam.mfa_operation_proofs_transaction();
DROP TRIGGER mfa_totp_factors_step_transaction ON iam.mfa_totp_factors;
DROP FUNCTION iam.mfa_totp_factors_step_transaction();

DROP INDEX iam.auth_events_bootstrap_authorization_key;
ALTER TABLE iam.auth_events
  DROP CONSTRAINT auth_events_bootstrap_revocation_check,
  DROP COLUMN operation_proof_id,
  DROP COLUMN bootstrap_authorization_id;

ALTER TABLE iam.mfa_bootstrap_authorizations
  DROP CONSTRAINT mfa_bootstrap_authorizations_revocation_proof_state_check,
  DROP CONSTRAINT mfa_bootstrap_authorizations_revocation_proof_key,
  DROP CONSTRAINT mfa_bootstrap_authorizations_revocation_proof_fkey,
  DROP COLUMN revocation_proof_id;

ALTER TABLE iam.mfa_operation_proofs
  DROP CONSTRAINT mfa_operation_proofs_id_account_id_target_id_key,
  DROP CONSTRAINT mfa_operation_proofs_transaction_operation_target_key,
  DROP COLUMN transaction_id;

ALTER TABLE iam.mfa_totp_factors DROP COLUMN last_used_transaction_id;
