import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../../server/src/infra/database/migrations.ts";
import { insertMfaElevation, MFA_ELEVATION_TTL_MS } from "../../../server/src/modules/auth/session/session-elevation-repository.ts";
import { rotateSession } from "../../../server/src/modules/auth/session/session-repository.ts";
import { migrationsUpTo, type MigrationSubset } from "./migration-subset.ts";
import { migrationsLogger, newAccount, newSession, openSessionDbHarness, RUNTIME_GROUP, withOwnerClient, type SessionDbHarness } from "./session-db.ts";
import type { TestDatabaseResolution } from "./test-database.ts";

/**
 * P1.5.2.5.4 (etapa 2) — prova de operação N5 (migration create-mfa-operation-proofs) no PostgreSQL REAL, só em
 * bancos TEMPORÁRIOS `torres_selvtest_<aleatório>` (nunca torres_dev), removidos ao final.
 *
 * Desde require-proof-for-bootstrap-revocation (P1.5.2.5.5), a prova só é confirmada junto com a revogação que ela
 * autoriza, e só vale com o passo consumido na PRÓPRIA transação. Por isso toda prova confirmada aqui é a operação
 * inteira (`operate`: passo, prova e revogação). As garantias novas têm casos próprios em
 * bootstrap-revocation-proof-cases.ts; só o Down de create-mfa-operation-proofs usa o esquema anterior.
 *
 * Por que um módulo de apoio: o wrapper aprovado executa uma lista FIXA de arquivos. Os casos são registrados por
 * session-elevation.integration.test.ts, que está na lista; um arquivo `.integration.test.ts` novo não rodaria.
 *
 * Papéis: tudo o que a API faria roda em conexões com `current_user = torres_runtime`. O dono (papel de teste) só
 * prepara cenários, observa o catálogo e prova o que os GATILHOS barram até para ele.
 *
 * Concorrência: duas conexões independentes. A espera é comprovada no servidor, não por tempo: `pg_blocking_pids`
 * diz que A conexão B espera A conexão A, e `pg_locks` diz em que tabela está a linha disputada. A sondagem só
 * repete a pergunta; sem a espera comprovada no prazo, o teste falha.
 */

export type Client = pg.Client;

export interface Outcome {
  code: string;
  message: string;
  constraint: string | undefined;
}
export const OK: Outcome = { code: "ok", message: "", constraint: undefined };
const outcomeOf = (error: unknown): Outcome => {
  const { code, message, constraint } = error as { code?: string; message?: string; constraint?: string };
  return { code: code ?? "erro", message: message ?? "", constraint };
};
/** Resultado de uma instrução: nunca rejeita (a promessa pode ficar pendente enquanto espera uma trava). */
export const attempt = (work: Promise<unknown>): Promise<Outcome> => work.then(() => OK, outcomeOf);
/** Transação completa (o COMMIT faz parte: é quando as FKs adiadas são conferidas). */
export async function inTx(client: Client, work: (client: Client) => Promise<unknown>): Promise<Outcome> {
  await client.query("BEGIN");
  try {
    await work(client);
    await client.query("COMMIT");
    return OK;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    return outcomeOf(error);
  }
}
export const rollback = async (client: Client | undefined) => {
  await client?.query("ROLLBACK").catch(() => undefined);
};

export const TAG = "selv-n5";
export const TIMEOUT_MS = 30_000;
const NEW_MIGRATION = "create-mfa-operation-proofs";
const PREVIOUS_MIGRATION = "bind-session-mfa-elevation-proofs";

const INSERT_PROOF = `INSERT INTO iam.mfa_operation_proofs (account_id, session_id, factor_id, totp_step, operation, target_id)
  VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`;
/** Revogação como a API fará: só a autorização ainda aberta. O vínculo com a prova e o evento são do banco. */
const REVOKE_AUTHORIZATION = `UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now(), revoked_by_account_id = $2
  WHERE id = $1 AND revoked_at IS NULL RETURNING revocation_proof_id`;
const INSERT_TOTP_ELEVATION = `INSERT INTO iam.session_mfa_elevations (session_id, account_id, source, expires_at, factor_id, totp_step)
  VALUES ($1, $2, 'totp', clock_timestamp() + interval '10 minutes', $3, $4)`;
export const INSERT_LOGIN_SESSION = `INSERT INTO iam.sessions
    (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at, mfa_verified_at, mfa_challenge_id, mfa_factor_id, mfa_totp_step, mfa_recovery_code_id)
  VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '30 minutes', now() + interval '12 hours', now(), $3, $4, $5, $6) RETURNING id`;

/** Avança o passo TOTP do fator ativo (o gatilho carimba last_used_at), como recordTotpStep da API. */
export const recordStep = async (client: Client, accountId: string): Promise<string> =>
  (
    await client.query<{ step: string }>(
      "UPDATE iam.mfa_totp_factors SET last_used_step = last_used_step + 1 WHERE account_id = $1 AND status = 'active' RETURNING last_used_step::text AS step",
      [accountId],
    )
  ).rows[0]!.step;

/** Grava ESTE passo no fator ativo. Duas transações com o mesmo código disputam a linha: só uma avança. */
const takeStep = (client: Client, accountId: string, step: string) =>
  client.query("UPDATE iam.mfa_totp_factors SET last_used_step = $2 WHERE account_id = $1 AND status = 'active'", [accountId, step]);

export const newChallenge = async (client: Client, accountId: string): Promise<string> =>
  (
    await client.query<{ id: string }>("INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash) VALUES ($1, 'login', $2) RETURNING id", [
      accountId,
      randomBytes(32),
    ])
  ).rows[0]!.id;

export const consumedRecoveryCode = async (client: Client, accountId: string, factorId: string): Promise<string> => {
  const id = (
    await client.query<{ id: string }>("INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1) RETURNING id", [
      accountId,
      factorId,
      randomBytes(32),
    ])
  ).rows[0]!.id;
  await client.query("UPDATE iam.mfa_recovery_codes SET used_at = now() WHERE id = $1", [id]);
  return id;
};

/** Administrador ativo da plataforma: quem pode ser autor de uma revogação (com fator ativo) ou alvo de uma autorização (sem). */
export async function newAdmin(owner: Client, factor: "active" | "pending" | "none"): Promise<string> {
  const accountId = await newAccount(owner, { factor, tag: TAG });
  await owner.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [accountId]);
  return accountId;
}

/** Exclusão legítima da conta: a administração da plataforma é ON DELETE RESTRICT e sai antes. */
export async function deleteAccount(owner: Client, accountId: string): Promise<void> {
  await owner.query("DELETE FROM iam.platform_admins WHERE account_id = $1", [accountId]);
  await owner.query("DELETE FROM iam.accounts WHERE id = $1", [accountId]);
}

/** Autorização de bootstrap aberta para um alvo novo. Sem emissor: origem 'emergency'; com emissor: 'administrator'. */
export async function openAuthorization(owner: Client, issuerId: string | null = null): Promise<{ authorizationId: string; targetId: string }> {
  const targetId = await newAdmin(owner, "none");
  const result = await owner.query<{ id: string }>(
    "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, issued_by_account_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour') RETURNING id",
    [targetId, randomBytes(32), issuerId],
  );
  return { authorizationId: result.rows[0]!.id, targetId };
}

/** Administrador com fator ativo e uma sessão NASCIDA do login com MFA (passo próprio, já consumido; sem elevação). */
export interface Fixture {
  accountId: string;
  factorId: string;
  sessionId: string;
  loginStep: string;
}

export async function loginFixture(h: SessionDbHarness): Promise<Fixture> {
  const accountId = await newAdmin(h.owner, "active");
  const factorId = (await h.owner.query<{ id: string }>("SELECT id FROM iam.mfa_totp_factors WHERE account_id = $1", [accountId])).rows[0]!.id;
  const challengeId = await newChallenge(h.runtime, accountId);
  let loginStep = "";
  let sessionId = "";
  const created = await inTx(h.runtime, async (c) => {
    loginStep = await recordStep(c, accountId);
    sessionId = (await c.query<{ id: string }>(INSERT_LOGIN_SESSION, [accountId, randomBytes(32), challengeId, factorId, loginStep, null])).rows[0]!.id;
  });
  if (created.code !== "ok") throw new Error(`Fixture de login com MFA recusada: ${created.code} ${created.message}`);
  return { accountId, factorId, sessionId, loginStep };
}

export type ProofOwner = Pick<Fixture, "accountId" | "sessionId" | "factorId">;

/** Só a prova. Sem alvo informado, o alvo não existe: serve a casos recusados ou desfeitos antes do COMMIT. */
export const insertProof = (client: Client, f: ProofOwner, step: string, options: { operation?: string; targetId?: string } = {}) =>
  client.query<{ id: string }>(INSERT_PROOF, [f.accountId, f.sessionId, f.factorId, step, options.operation ?? "mfa_bootstrap_revoke", options.targetId ?? randomUUID()]);

/** Revoga a autorização, se ainda aberta. Devolve o vínculo gravado pelo banco; `undefined` = nenhuma linha. */
export const revoke = async (client: Client, authorizationId: string, authorId: string | null): Promise<{ revocation_proof_id: string | null } | undefined> =>
  (await client.query<{ revocation_proof_id: string | null }>(REVOKE_AUTHORIZATION, [authorizationId, authorId])).rows[0];

/** A operação N5 inteira, na transação ABERTA de quem chama: passo, prova e revogação. */
export async function operate(client: Client, f: ProofOwner, authorizationId: string, step?: string): Promise<{ proofId: string; step: string }> {
  if (step !== undefined) await takeStep(client, f.accountId, step);
  const used = step ?? (await recordStep(client, f.accountId));
  const proofId = (await insertProof(client, f, used, { targetId: authorizationId })).rows[0]!.id;
  const linked = await revoke(client, authorizationId, f.accountId);
  if (linked && linked.revocation_proof_id !== proofId) throw new Error("A revogação não foi vinculada à prova desta transação.");
  return { proofId, step: used };
}

/** Operação N5 confirmada, sobre uma autorização nova. */
export async function prove(h: SessionDbHarness, f: ProofOwner): Promise<{ proofId: string; step: string; authorizationId: string; targetId: string }> {
  const authorization = await openAuthorization(h.owner);
  let done = { proofId: "", step: "" };
  const result = await inTx(h.runtime, async (c) => {
    done = await operate(c, f, authorization.authorizationId);
  });
  if (result.code !== "ok") throw new Error(`Operação N5 válida recusada: ${result.code} ${result.message}`);
  return { ...done, ...authorization };
}

/** Prova confirmada SEM revogação: só existe no esquema anterior a require-proof-for-bootstrap-revocation. */
export async function proveWithoutRevocation(h: SessionDbHarness, f: ProofOwner): Promise<string> {
  let proofId = "";
  const result = await inTx(h.runtime, async (c) => {
    proofId = (await insertProof(c, f, await recordStep(c, f.accountId))).rows[0]!.id;
  });
  if (result.code !== "ok") throw new Error(`Prova isolada recusada: ${result.code} ${result.message}`);
  return proofId;
}

/** Eventos de revogação da autorização (lidos pelo dono: a API não lê a trilha). */
export const revocationEventsOf = async (owner: Client, authorizationId: string) =>
  (
    await owner.query<{ account_id: string | null; session_id: string | null; operation_proof_id: string | null; event: string }>(
      "SELECT account_id, session_id, operation_proof_id, event FROM iam.auth_events WHERE bootstrap_authorization_id = $1 AND event = 'mfa_bootstrap_revoked'",
      [authorizationId],
    )
  ).rows;

export const proofsOf = async (h: SessionDbHarness, accountId: string) =>
  (await h.owner.query<{ id: string; totp_step: string }>("SELECT id, totp_step::text FROM iam.mfa_operation_proofs WHERE account_id = $1", [accountId])).rows;

/** Usos do passo nas TRÊS tabelas. */
export const usesOf = async (h: SessionDbHarness, factorId: string, step: string) =>
  (
    await h.owner.query<{ login: number; elevation: number; proof: number }>(
      `SELECT (SELECT count(*) FROM iam.sessions WHERE mfa_factor_id = $1 AND mfa_totp_step = $2)::int AS login,
              (SELECT count(*) FROM iam.session_mfa_elevations WHERE factor_id = $1 AND totp_step = $2)::int AS elevation,
              (SELECT count(*) FROM iam.mfa_operation_proofs WHERE factor_id = $1 AND totp_step = $2)::int AS proof`,
      [factorId, step],
    )
  ).rows[0]!;

export const pidOf = async (client: Client) => (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;

/**
 * Espera até o SERVIDOR confirmar que `waiter` está bloqueado por `holder` numa linha de `table`. Quem espera uma
 * linha segura, enquanto isso, a trava `tuple` dela: é o que identifica a tabela disputada.
 */
export async function waitUntilBlocked(observer: Client, input: { waiter: number; holder: number; table: string }): Promise<void> {
  const deadline = Date.now() + 8_000;
  let last: unknown;
  while (Date.now() < deadline) {
    const state = (
      await observer.query<{ by_holder: boolean; tables: string[] | null }>(
        `SELECT $2::int = ANY (pg_blocking_pids($1::int)) AS by_holder,
                (SELECT array_agg(l.relation::regclass::text) FROM pg_locks l WHERE l.pid = $1::int AND l.locktype = 'tuple') AS tables`,
        [input.waiter, input.holder],
      )
    ).rows[0]!;
    if (state.by_holder && state.tables?.includes(input.table)) return;
    last = state;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`A espera em ${input.table} não aconteceu: a corrida não foi exercitada (${JSON.stringify(last)}).`);
}

/** A linha está travada por outra transação? Sonda sem esperar (55P03 = travada). */
const rowLocked = async (observer: Client, table: string, id: string): Promise<boolean> => {
  const result = await attempt(observer.query(`SELECT 1 FROM ${table} WHERE id = $1 FOR NO KEY UPDATE NOWAIT`, [id]));
  if (result.code !== "ok" && result.code !== "55P03") throw new Error(`Sonda de trava inesperada: ${result.code} ${result.message}`);
  return result.code === "55P03";
};

// ---------------------------------------------------------------------------
// As três origens de consumo de um passo TOTP
// ---------------------------------------------------------------------------

type Origin = "login" | "elevation" | "proof";
/** `authorizationId`: alvo da operação N5 (só a origem `proof` a usa). */
type ConsumeInput = ProofOwner & { challengeId: string; step: string; authorizationId?: string };
const consume: Record<Origin, (client: Client, input: ConsumeInput) => Promise<unknown>> = {
  login: (c, r) => c.query(INSERT_LOGIN_SESSION, [r.accountId, randomBytes(32), r.challengeId, r.factorId, r.step, null]),
  elevation: (c, r) => c.query(INSERT_TOTP_ELEVATION, [r.sessionId, r.accountId, r.factorId, r.step]),
  proof: async (c, r) => {
    await insertProof(c, r, r.step, { targetId: r.authorizationId });
    if (r.authorizationId) await revoke(c, r.authorizationId, r.accountId);
  },
};
/** Mensagem do gatilho de exclusividade de cada tabela (distingue-o do UNIQUE e das outras recusas). */
const REUSED: Record<Origin, string> = {
  login: "Passo TOTP já usado em elevação ou operação.",
  elevation: "Passo TOTP já usado em login ou operação.",
  proof: "Passo TOTP já usado em login ou elevação.",
};
const LABEL: Record<Origin, string> = { login: "login", elevation: "elevação", proof: "prova N5" };
const DIRECTIONS: ReadonlyArray<readonly [Origin, Origin]> = [
  ["login", "elevation"],
  ["elevation", "login"],
  ["login", "proof"],
  ["proof", "login"],
  ["elevation", "proof"],
  ["proof", "elevation"],
];

export const expectRefused = (result: Outcome, code: string, message: RegExp) => {
  expect(result.code, result.message).toBe(code);
  expect(result.message).toMatch(message);
};

/** Catálogo inteiro do esquema iam: qualquer resíduo (objeto, definição, comentário ou privilégio) aparece na comparação. */
export async function iamCatalog(owner: Client) {
  const list = async (text: string) => (await owner.query<{ v: string }>(text)).rows.map((row) => row.v);
  const ns = "(SELECT oid FROM pg_namespace WHERE nspname = 'iam')";
  return {
    relations: await list(`SELECT concat_ws(' ', c.relkind, c.relname, c.relrowsecurity, c.relforcerowsecurity) AS v FROM pg_class c WHERE c.relnamespace = ${ns} ORDER BY 1`),
    columns: await list(
      "SELECT concat_ws(' ', table_name, column_name, data_type, is_nullable, column_default) AS v FROM information_schema.columns WHERE table_schema = 'iam' ORDER BY 1",
    ),
    constraints: await list(`SELECT concat_ws(' ', conrelid::regclass, conname, pg_get_constraintdef(oid)) AS v FROM pg_constraint WHERE connamespace = ${ns} ORDER BY 1`),
    indexes: await list("SELECT indexdef AS v FROM pg_indexes WHERE schemaname = 'iam' ORDER BY 1"),
    triggers: await list(
      `SELECT concat_ws(' ', pg_get_triggerdef(t.oid), t.tgenabled) AS v FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = ${ns} AND NOT t.tgisinternal ORDER BY 1`,
    ),
    functions: await list(`SELECT concat_ws(' ', pg_get_functiondef(p.oid), p.proacl) AS v FROM pg_proc p WHERE p.pronamespace = ${ns} ORDER BY 1`),
    policies: await list("SELECT concat_ws(' ', tablename, policyname, cmd, roles, qual, with_check) AS v FROM pg_policies WHERE schemaname = 'iam' ORDER BY 1"),
    comments: await list(
      `SELECT concat_ws(' ', c.relname, a.attname, d.description) AS v
         FROM pg_description d JOIN pg_class c ON c.oid = d.objoid LEFT JOIN pg_attribute a ON a.attrelid = c.oid AND a.attnum = d.objsubid AND d.objsubid > 0
        WHERE d.classoid = 'pg_class'::regclass AND c.relnamespace = ${ns} ORDER BY 1`,
    ),
    privileges: await list(
      `SELECT concat_ws(':', x.relname, x.scope, coalesce(r.rolname::text, 'PUBLIC'), x.privilege_type, x.is_grantable) AS v
         FROM (
           SELECT c.relname, '*'::text AS scope, (aclexplode(c.relacl)).* FROM pg_class c WHERE c.relnamespace = ${ns}
           UNION ALL
           SELECT c.relname, a.attname::text, (aclexplode(a.attacl)).* FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = ${ns}
         ) x LEFT JOIN pg_roles r ON r.oid = x.grantee ORDER BY 1`,
    ),
  };
}

/** Registra os casos. Sem banco de teste configurado, tudo é ignorado. */
export function describeMfaOperationProofs(resolution: TestDatabaseResolution): void {
  describe.skipIf(resolution.status === "absent")("P1.5.2.5.4 — prova de operação N5 no PostgreSQL (integração, papel de execução)", () => {
    let opening: Promise<SessionDbHarness> | undefined;
    let h: SessionDbHarness;

    beforeAll(async () => {
      opening = openSessionDbHarness(resolution, "selv", {});
      h = await opening;
      // Rede de segurança: uma espera que nunca acabe vira erro (57014), não um teste pendurado.
      for (const client of [h.runtime, h.runtime2]) await client.query("SET statement_timeout = '15s'");
    }, 60_000);

    afterEach(async () => {
      // Nenhuma transação aberta passa para o próximo caso, mesmo depois de uma falha.
      for (const client of [h?.runtime, h?.runtime2, h?.owner]) await rollback(client);
    });

    afterAll(async () => {
      // Mesmo que o beforeAll tenha estourado o prazo, o banco criado é removido.
      await (await opening?.catch(() => undefined))?.close();
    }, 60_000);

    // -------------------------------------------------------------------------------------------------------
    // 1. Estrutura e privilégios no catálogo
    // -------------------------------------------------------------------------------------------------------

    it("E1. tabela, restrições e índices existem como definidos", async () => {
      const list = async (text: string) => (await h.owner.query<{ v: string }>(text)).rows.map((row) => row.v);
      expect(
        await list(
          "SELECT column_name || ' ' || data_type || ' ' || is_nullable AS v FROM information_schema.columns WHERE table_schema = 'iam' AND table_name = 'mfa_operation_proofs' ORDER BY ordinal_position",
        ),
      ).toEqual([
        "id uuid NO",
        "account_id uuid NO",
        "session_id uuid NO",
        "factor_id uuid NO",
        "totp_step bigint NO",
        "operation text NO",
        "target_id uuid NO",
        "created_at timestamp with time zone NO",
        "transaction_id xid8 NO",
      ]);
      expect(
        await list(
          "SELECT conname || ' ' || pg_get_constraintdef(oid) AS v FROM pg_constraint WHERE conrelid = 'iam.mfa_operation_proofs'::regclass AND contype IN ('p', 'u', 'f') ORDER BY conname",
        ),
      ).toEqual([
        "mfa_operation_proofs_account_fkey FOREIGN KEY (account_id) REFERENCES iam.accounts(id) ON DELETE CASCADE",
        "mfa_operation_proofs_factor_fkey FOREIGN KEY (account_id, factor_id) REFERENCES iam.mfa_totp_factors(account_id, id) DEFERRABLE INITIALLY DEFERRED",
        "mfa_operation_proofs_id_account_id_target_id_key UNIQUE (id, account_id, target_id)",
        "mfa_operation_proofs_pkey PRIMARY KEY (id)",
        "mfa_operation_proofs_session_fkey FOREIGN KEY (session_id, account_id) REFERENCES iam.sessions(id, account_id) DEFERRABLE INITIALLY DEFERRED",
        "mfa_operation_proofs_totp_step_key UNIQUE (factor_id, totp_step)",
        "mfa_operation_proofs_transaction_operation_target_key UNIQUE (transaction_id, operation, target_id)",
      ]);
      expect(await list("SELECT indexname AS v FROM pg_indexes WHERE schemaname = 'iam' AND tablename = 'mfa_operation_proofs' ORDER BY indexname")).toEqual([
        "mfa_operation_proofs_account_idx",
        "mfa_operation_proofs_id_account_id_target_id_key",
        "mfa_operation_proofs_pkey",
        "mfa_operation_proofs_session_idx",
        "mfa_operation_proofs_totp_step_key",
        "mfa_operation_proofs_transaction_operation_target_key",
      ]);
    });

    it("E2. concessões EXATAS na tabela: só torres_runtime, por coluna; nada para PUBLIC nem direto para torres_app", async () => {
      const grants = (
        await h.owner.query<{ v: string }>(
          `SELECT coalesce(r.rolname::text, 'PUBLIC') || ':' || x.scope || ':' || x.privilege_type AS v
             FROM (
               SELECT '*'::text AS scope, (aclexplode(c.relacl)).* FROM pg_class c WHERE c.oid = 'iam.mfa_operation_proofs'::regclass
               UNION ALL
               SELECT a.attname::text, (aclexplode(a.attacl)).* FROM pg_attribute a WHERE a.attrelid = 'iam.mfa_operation_proofs'::regclass
             ) x
             LEFT JOIN pg_roles r ON r.oid = x.grantee
            WHERE x.grantee <> (SELECT relowner FROM pg_class WHERE oid = 'iam.mfa_operation_proofs'::regclass)`,
        )
      ).rows.map((row) => row.v);
      expect(grants.sort()).toEqual(
        [
          ...["account_id", "session_id", "factor_id", "totp_step", "operation", "target_id"].map((column) => `${RUNTIME_GROUP}:${column}:INSERT`),
          ...["id", "factor_id", "totp_step", "account_id", "session_id", "operation", "target_id", "transaction_id"].map((column) => `${RUNTIME_GROUP}:${column}:SELECT`),
        ].sort(),
      );
    });

    it("E3. torres_app: os mesmos privilégios, só por herança de torres_runtime (sem SET)", async () => {
      const yes = async (expression: string) => (await h.owner.query<{ v: boolean }>(`SELECT ${expression} AS v`)).rows[0]!.v;
      expect(await yes("pg_has_role('torres_app', 'torres_runtime', 'USAGE')")).toBe(true);
      expect(await yes("pg_has_role('torres_app', 'torres_runtime', 'SET')")).toBe(false);
      for (const role of [RUNTIME_GROUP, "torres_app"]) {
        for (const [column, privilege, expected] of [
          ["account_id", "INSERT", true],
          ["target_id", "INSERT", true],
          ["id", "INSERT", false],
          ["created_at", "INSERT", false],
          ["id", "SELECT", true],
          ["factor_id", "SELECT", true],
          ["totp_step", "SELECT", true],
          ["account_id", "SELECT", true],
          ["session_id", "SELECT", true],
          ["operation", "SELECT", true],
          ["target_id", "SELECT", true],
          ["transaction_id", "SELECT", true],
          ["transaction_id", "INSERT", false],
          ["created_at", "SELECT", false],
        ] as const) {
          expect(await yes(`has_column_privilege('${role}', 'iam.mfa_operation_proofs', '${column}', '${privilege}')`), `${role} ${column} ${privilege}`).toBe(expected);
        }
        expect(await yes(`has_any_column_privilege('${role}', 'iam.mfa_operation_proofs', 'UPDATE')`), role).toBe(false);
        for (const privilege of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
          expect(await yes(`has_table_privilege('${role}', 'iam.mfa_operation_proofs', '${privilege}')`), `${role} ${privilege}`).toBe(false);
        }
      }
    });

    it("E4. operação fora da lista → CHECK (23514); a autorizada passa", async () => {
      const f = await loginFixture(h);
      for (const operation of ["mfa_bootstrap_issue", "outra", ""]) {
        const result = await inTx(h.runtime, async (c) => insertProof(c, f, await recordStep(c, f.accountId), { operation }));
        expect([result.code, result.constraint], operation).toEqual(["23514", "mfa_operation_proofs_operation_check"]);
      }
      expect(await proofsOf(h, f.accountId)).toEqual([]);
      await prove(h, f);
    });

    // -------------------------------------------------------------------------------------------------------
    // 2. Prova N5
    // -------------------------------------------------------------------------------------------------------

    it("P1. passo, prova e revogação na MESMA transação → gravada uma vez; created_at é do banco, mesmo se o dono enviar outro", async () => {
      const f = await loginFixture(h);
      const { proofId, step } = await prove(h, f);
      expect(await proofsOf(h, f.accountId)).toEqual([{ id: proofId, totp_step: step }]);
      const { authorizationId } = await openAuthorization(h.owner);
      let forged = "";
      const result = await inTx(h.owner, async (c) => {
        const next = await recordStep(c, f.accountId);
        forged = (
          await c.query<{ id: string }>(
            "INSERT INTO iam.mfa_operation_proofs (account_id, session_id, factor_id, totp_step, operation, target_id, created_at) VALUES ($1, $2, $3, $4, 'mfa_bootstrap_revoke', $5, '2020-01-01') RETURNING id",
            [f.accountId, f.sessionId, f.factorId, next, authorizationId],
          )
        ).rows[0]!.id;
        await revoke(c, authorizationId, f.accountId);
      });
      expect(result).toEqual(OK);
      const stamped = await h.owner.query<{ recent: boolean }>("SELECT created_at > clock_timestamp() - interval '1 minute' AS recent FROM iam.mfa_operation_proofs WHERE id = $1", [forged]);
      expect(stamped.rows[0]!.recent).toBe(true);
    });

    it("P2. fator pendente ou desativado → recusa do fator", async () => {
      const pending = await newAccount(h.owner, { factor: "pending", tag: TAG });
      const pendingFactor = (await h.owner.query<{ id: string }>("SELECT id FROM iam.mfa_totp_factors WHERE account_id = $1", [pending])).rows[0]!.id;
      const pendingSession = await newSession(h.owner, pending);
      expectRefused(await inTx(h.runtime, (c) => insertProof(c, { accountId: pending, sessionId: pendingSession, factorId: pendingFactor }, "1")), "23514", /fator TOTP ATIVO/);

      const f = await loginFixture(h);
      // O dono: a API não desativa fator ativo (42501), e a prova é recusada para qualquer papel.
      const disabled = await inTx(h.owner, async (c) => {
        const step = await recordStep(c, f.accountId);
        await c.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [f.factorId]);
        await insertProof(c, f, step);
      });
      expectRefused(disabled, "23514", /fator TOTP ATIVO/);
      expect(await proofsOf(h, f.accountId)).toEqual([]);
    });

    it("P3. passo anterior ou seguinte ao último gravado → recusa do passo", async () => {
      const f = await loginFixture(h);
      for (const offset of [-1n, 1n]) {
        const result = await inTx(h.runtime, async (c) => insertProof(c, f, String(BigInt(await recordStep(c, f.accountId)) + offset)));
        expectRefused(result, "23514", /diferente do último passo gravado/);
      }
    });

    it("P4. passo gravado ANTES do início da transação (ex.: só verificação) → recusa, mesmo sendo o último e recente", async () => {
      const f = await loginFixture(h);
      const step = await recordStep(h.runtime, f.accountId); // outra transação, já confirmada
      expectRefused(await inTx(h.runtime, (c) => insertProof(c, f, step)), "23514", /fora desta transação/);
      expect(await usesOf(h, f.factorId, step)).toEqual({ login: 0, elevation: 0, proof: 0 });
    });

    it("P5. sessão revogada, expirada por inatividade ou pelo prazo absoluto → recusa da sessão", async () => {
      for (const change of [
        "UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1",
        "UPDATE iam.sessions SET idle_expires_at = now() - interval '1 second' WHERE id = $1",
        "UPDATE iam.sessions SET created_at = now() - interval '13 hours', idle_expires_at = now() - interval '1 second', absolute_expires_at = now() - interval '1 second' WHERE id = $1",
      ]) {
        const f = await loginFixture(h);
        expect((await h.owner.query(change, [f.sessionId])).rowCount).toBe(1);
        const result = await inTx(h.runtime, async (c) => insertProof(c, f, await recordStep(c, f.accountId)));
        expectRefused(result, "23514", /só para sessão ativa da própria conta, nascida do login com MFA/);
      }
    });

    it("P6. sessão sem evidência de login MFA → recusa: convencional, e sucessora de rotação (mfa_verified_at copiado, sem desafio)", async () => {
      const f = await loginFixture(h);
      const conventional = await newSession(h.owner, f.accountId);
      const rotated = await rotateSession(h.runtime as never, f.sessionId, randomBytes(32), 30 * 60_000);
      expect(rotated!.mfaVerifiedAt).not.toBeNull();
      for (const sessionId of [conventional, rotated!.id]) {
        const result = await inTx(h.runtime, async (c) => insertProof(c, { ...f, sessionId }, await recordStep(c, f.accountId)));
        expectRefused(result, "23514", /nascida do login com MFA/);
      }
    });

    it("P7. conta inativa → recusa", async () => {
      const f = await loginFixture(h);
      await h.owner.query("UPDATE iam.accounts SET status = 'disabled' WHERE id = $1", [f.accountId]);
      const result = await inTx(h.runtime, async (c) => insertProof(c, f, await recordStep(c, f.accountId)));
      expectRefused(result, "23514", /só para sessão ativa da própria conta/);
    });

    it("P8. conta, sessão e fator incompatíveis → recusa em todas as combinações", async () => {
      const a = await loginFixture(h);
      const b = await loginFixture(h);
      const mixed = (mix: Partial<ProofOwner>, stepOf: Fixture) =>
        inTx(h.runtime, async (c) => insertProof(c, { ...a, ...mix }, await recordStep(c, stepOf.accountId)));
      expectRefused(await mixed({ sessionId: b.sessionId }, a), "23514", /só para sessão ativa da própria conta/);
      expectRefused(await mixed({ sessionId: randomUUID() }, a), "23514", /só para sessão ativa da própria conta/);
      expectRefused(await mixed({ factorId: b.factorId }, b), "23514", /fator TOTP ATIVO da própria conta/);
      expectRefused(await mixed({ accountId: b.accountId }, a), "23514", /fator TOTP ATIVO da própria conta/);
      expectRefused(await mixed({ accountId: b.accountId, factorId: b.factorId }, b), "23514", /só para sessão ativa da própria conta/);
      expect([...(await proofsOf(h, a.accountId)), ...(await proofsOf(h, b.accountId))]).toEqual([]);
    });

    it("P9. duas provas com o mesmo passo → UNIQUE (23505); a transação inteira é desfeita", async () => {
      const f = await loginFixture(h);
      const result = await inTx(h.runtime, async (c) => {
        const step = await recordStep(c, f.accountId);
        await insertProof(c, f, step);
        await insertProof(c, f, step); // outro alvo, mesmo passo
      });
      expect([result.code, result.constraint]).toEqual(["23505", "mfa_operation_proofs_totp_step_key"]);
      expect(await proofsOf(h, f.accountId)).toEqual([]);
    });

    it("P10. operação desfeita depois da prova → nem prova nem passo ficam, e o MESMO passo volta a servir", async () => {
      const f = await loginFixture(h);
      const { authorizationId } = await openAuthorization(h.owner);
      await h.runtime.query("BEGIN");
      const { step } = await operate(h.runtime, f, authorizationId);
      await h.runtime.query("ROLLBACK");
      expect(await proofsOf(h, f.accountId)).toEqual([]);
      expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([]);
      expect(await inTx(h.runtime, (c) => operate(c, f, authorizationId, step))).toEqual(OK); // mesmo passo, mesma autorização
    });

    // -------------------------------------------------------------------------------------------------------
    // 3. Um passo, um uso, nas seis direções
    // -------------------------------------------------------------------------------------------------------

    /**
     * Só login ↔ elevação. As duas transações começam ANTES de o passo ser gravado (por uma terceira conexão, já confirmada). Assim as
     * duas o veem como último, recente e posterior ao próprio início: nenhuma outra regra as barra, e o que decide
     * é só a exclusividade. É mais severo que a API, em que cada fluxo grava o próprio passo. A prova N5 não aceita
     * mais um passo gravado por outra transação: com ela, a corrida é `raceFlows`.
     */
    async function race(first: Origin, second: Origin, options: { concurrent: boolean; end: "COMMIT" | "ROLLBACK" }) {
      const f = await loginFixture(h);
      const challengeId = await newChallenge(h.runtime, f.accountId);
      const holder = await pidOf(h.runtime);
      const waiter = await pidOf(h.runtime2);
      let pending: Promise<Outcome> | undefined;
      try {
        await h.runtime.query("BEGIN");
        await h.runtime2.query("BEGIN");
        const step = await recordStep(h.owner, f.accountId);
        const input: ConsumeInput = { ...f, challengeId, step };
        await consume[first](h.runtime, input);
        expect(await rowLocked(h.owner, "iam.mfa_totp_factors", f.factorId), "a primeira segura a linha do fator").toBe(true);
        if (options.concurrent) {
          pending = attempt(consume[second](h.runtime2, input));
          await waitUntilBlocked(h.owner, { waiter, holder, table: "iam.mfa_totp_factors" });
        }
        await h.runtime.query(options.end);
        pending ??= attempt(consume[second](h.runtime2, input));
        const result = await pending;
        await h.runtime2.query(result.code === "ok" ? "COMMIT" : "ROLLBACK");
        const challenge = await h.owner.query<{ consumed: boolean }>("SELECT consumed_at IS NOT NULL AS consumed FROM iam.mfa_challenges WHERE id = $1", [challengeId]);
        return { result, uses: await usesOf(h, f.factorId, step), challengeConsumed: challenge.rows[0]!.consumed };
      } finally {
        // Em qualquer falha: solta a primeira, espera a segunda responder e desfaz as duas.
        await rollback(h.runtime);
        await pending;
        await rollback(h.runtime2);
      }
    }
    const onlyUse = (origin: Origin) => ({ login: 0, elevation: 0, proof: 0, [origin]: 1 });

    /**
     * Com a prova N5: cada transação grava o MESMO passo no fator e então o usa, como na API (dois pedidos com o
     * mesmo código). A disputa acontece na linha do fator.
     */
    async function raceFlows(first: Origin, second: Origin, options: { concurrent: boolean; end: "COMMIT" | "ROLLBACK" }) {
      const f = await loginFixture(h);
      const { authorizationId } = await openAuthorization(h.owner);
      const challengeId = await newChallenge(h.runtime, f.accountId);
      const step = String(BigInt(f.loginStep) + 1n);
      const flow = async (client: Client, origin: Origin) => {
        await takeStep(client, f.accountId, step);
        await consume[origin](client, { ...f, challengeId, step, authorizationId });
      };
      const holder = await pidOf(h.runtime);
      const waiter = await pidOf(h.runtime2);
      let pending: Promise<Outcome> | undefined;
      try {
        await h.runtime.query("BEGIN");
        await h.runtime2.query("BEGIN");
        await flow(h.runtime, first);
        if (options.concurrent) {
          pending = attempt(flow(h.runtime2, second));
          await waitUntilBlocked(h.owner, { waiter, holder, table: "iam.mfa_totp_factors" });
        }
        await h.runtime.query(options.end);
        pending ??= attempt(flow(h.runtime2, second));
        let result = await pending;
        // O COMMIT também pode recusar (prova sem revogação): faz parte do resultado.
        if (result.code === "ok") result = await attempt(h.runtime2.query("COMMIT"));
        else await h.runtime2.query("ROLLBACK");
        const challenge = await h.owner.query<{ consumed: boolean }>("SELECT consumed_at IS NOT NULL AS consumed FROM iam.mfa_challenges WHERE id = $1", [challengeId]);
        return {
          result,
          uses: await usesOf(h, f.factorId, step),
          challengeConsumed: challenge.rows[0]!.consumed,
          events: (await revocationEventsOf(h.owner, authorizationId)).length,
        };
      } finally {
        await rollback(h.runtime);
        await pending;
        await rollback(h.runtime2);
      }
    }
    /** Estado final quando só `origin` usou o passo: um uso, e desafio e revogação só se forem dela. */
    const onlyFlow = (origin: Origin) => ({ uses: onlyUse(origin), challengeConsumed: origin === "login", events: origin === "proof" ? 1 : 0 });

    for (const [first, second] of DIRECTIONS.filter((pair) => pair.includes("proof"))) {
      describe(`X. mesmo código TOTP: ${LABEL[first]} → ${LABEL[second]}`, () => {
        for (const concurrent of [false, true]) {
          it(
            concurrent
              ? "simultâneas: a segunda ESPERA a primeira no fator e, depois do COMMIT, não consegue gravar o passo (23514); fica um uso"
              : "em sequência: a segunda não consegue gravar o passo (23514); fica um uso",
            async () => {
              const { result, ...state } = await raceFlows(first, second, { concurrent, end: "COMMIT" });
              expectRefused(result, "23514", /último passo TOTP usado só pode avançar/);
              expect(state).toEqual(onlyFlow(first));
            },
            TIMEOUT_MS,
          );
        }

        it(
          "simultâneas, com a primeira DESFEITA: a segunda espera, usa o passo e confirma; nada da primeira fica",
          async () => {
            const { result, ...state } = await raceFlows(first, second, { concurrent: true, end: "ROLLBACK" });
            expect(result).toEqual(OK);
            expect(state).toEqual(onlyFlow(second));
          },
          TIMEOUT_MS,
        );
      });
    }

    describe("X. gatilho de exclusividade com a prova N5 (23505), quando o passo já está gravado no fator", () => {
      for (const origin of ["login", "elevation"] as const) {
        it(`${LABEL[origin]} → prova N5, na MESMA transação: a prova é recusada e tudo é desfeito`, async () => {
          const f = await loginFixture(h);
          const challengeId = await newChallenge(h.runtime, f.accountId);
          let step = "";
          const result = await inTx(h.runtime, async (c) => {
            step = await recordStep(c, f.accountId);
            await consume[origin](c, { ...f, challengeId, step });
            await insertProof(c, f, step);
          });
          expect(result).toEqual({ code: "23505", message: REUSED.proof, constraint: undefined });
          expect(await usesOf(h, f.factorId, step)).toEqual({ login: 0, elevation: 0, proof: 0 });
        });
      }

      it("prova N5 → login iniciado antes dela: o passo é recente para o login, mas já é de uma operação", async () => {
        const f = await loginFixture(h);
        const challengeId = await newChallenge(h.runtime, f.accountId);
        await h.runtime2.query("BEGIN"); // o início desta transação é anterior ao consumo
        const { step } = await prove(h, f);
        const result = await attempt(consume.login(h.runtime2, { ...f, challengeId, step }));
        await h.runtime2.query("ROLLBACK");
        expect(result).toEqual({ code: "23505", message: REUSED.login, constraint: undefined });
        expect(await usesOf(h, f.factorId, step)).toEqual(onlyUse("proof"));
      });

      it(
        "prova N5 → elevação simultânea com o passo alheio: espera no fator e é recusada",
        async () => {
          const f = await loginFixture(h);
          const { authorizationId } = await openAuthorization(h.owner);
          const holder = await pidOf(h.runtime);
          const waiter = await pidOf(h.runtime2);
          let pending: Promise<Outcome> | undefined;
          try {
            await h.runtime.query("BEGIN");
            const { step } = await operate(h.runtime, f, authorizationId);
            pending = attempt(consume.elevation(h.runtime2, { ...f, challengeId: "", step }));
            await waitUntilBlocked(h.owner, { waiter, holder, table: "iam.mfa_totp_factors" });
            await h.runtime.query("COMMIT");
            expect(await pending).toEqual({ code: "23505", message: REUSED.elevation, constraint: undefined });
            expect(await usesOf(h, f.factorId, step)).toEqual(onlyUse("proof"));
          } finally {
            await rollback(h.runtime);
            await pending;
          }
        },
        TIMEOUT_MS,
      );
    });

    for (const [first, second] of DIRECTIONS.filter((pair) => !pair.includes("proof"))) {
      describe(`X. mesmo passo TOTP: ${LABEL[first]} → ${LABEL[second]}`, () => {
        it(
          "em sequência: a segunda é recusada pelo gatilho de exclusividade; fica um uso",
          async () => {
            const { result, uses, challengeConsumed } = await race(first, second, { concurrent: false, end: "COMMIT" });
            expect(result).toEqual({ code: "23505", message: REUSED[second], constraint: undefined });
            expect(uses).toEqual(onlyUse(first));
            expect(challengeConsumed, "login recusado devolve o desafio").toBe(first === "login");
          },
          TIMEOUT_MS,
        );

        it(
          "simultâneas: a segunda ESPERA a primeira no fator e, depois do COMMIT, é recusada (23505); fica um uso",
          async () => {
            const { result, uses } = await race(first, second, { concurrent: true, end: "COMMIT" });
            expect(result).toEqual({ code: "23505", message: REUSED[second], constraint: undefined });
            expect(uses).toEqual(onlyUse(first));
          },
          TIMEOUT_MS,
        );

        it(
          "simultâneas, com a primeira DESFEITA: a segunda espera e então usa o passo; fica um uso",
          async () => {
            const { result, uses } = await race(first, second, { concurrent: true, end: "ROLLBACK" });
            expect(result).toEqual(OK);
            expect(uses).toEqual(onlyUse(second));
          },
          TIMEOUT_MS,
        );
      });
    }

    // -------------------------------------------------------------------------------------------------------
    // 4. Ordem REAL dos gatilhos: o que já está travado quando a instrução para
    // -------------------------------------------------------------------------------------------------------

    /**
     * Uma conexão trava uma linha; a instrução testada para nela. O que ela JÁ travou mostra quais gatilhos rodaram
     * antes. Não depende dos nomes: se a ordem mudar, a sonda vê outra trava.
     */
    async function stopAt(origin: Origin, blocked: "factor" | "session" | "challenge") {
      const f = await loginFixture(h);
      const challengeId = await newChallenge(h.runtime, f.accountId);
      const { authorizationId } = await openAuthorization(h.owner);
      const holder = await pidOf(h.runtime);
      const waiter = await pidOf(h.runtime2);
      const rows = {
        factor: ["iam.mfa_totp_factors", f.factorId],
        session: ["iam.sessions", f.sessionId],
        challenge: ["iam.mfa_challenges", challengeId],
      } as const;
      let pending: Promise<Outcome> | undefined;
      try {
        await h.runtime2.query("BEGIN");
        // A prova só aceita o passo gravado na própria transação; login e elevação usam o gravado pelo dono.
        const step = origin === "proof" ? null : await recordStep(h.owner, f.accountId);
        await h.runtime.query("BEGIN");
        await h.runtime.query(`SELECT id FROM ${rows[blocked][0]} WHERE id = $1 FOR NO KEY UPDATE`, [rows[blocked][1]]);
        pending = attempt(step === null ? operate(h.runtime2, f, authorizationId) : consume[origin](h.runtime2, { ...f, challengeId, step }));
        await waitUntilBlocked(h.owner, { waiter, holder, table: rows[blocked][0] });
        const alreadyLocked: string[] = [];
        for (const name of ["factor", "session", "challenge"] as const) {
          if (name !== blocked && (await rowLocked(h.owner, rows[name][0], rows[name][1]))) alreadyLocked.push(name);
        }
        await h.runtime.query("COMMIT");
        return { alreadyLocked, result: await pending };
      } finally {
        await rollback(h.runtime);
        await pending;
        await rollback(h.runtime2);
      }
    }

    it(
      "O1. elevação: fator ANTES da sessão (parada no fator não tem a sessão; parada na sessão já tem o fator)",
      async () => {
        expect(await stopAt("elevation", "factor")).toEqual({ alreadyLocked: [], result: OK });
        expect(await stopAt("elevation", "session")).toEqual({ alreadyLocked: ["factor"], result: OK });
      },
      TIMEOUT_MS,
    );

    it(
      "O2. operação N5 (passo, prova e revogação): fator ANTES da sessão",
      async () => {
        expect(await stopAt("proof", "factor")).toEqual({ alreadyLocked: [], result: OK });
        expect(await stopAt("proof", "session")).toEqual({ alreadyLocked: ["factor"], result: OK });
      },
      TIMEOUT_MS,
    );

    it(
      "O3. login: desafio ANTES do fator (parado no desafio não tem o fator; parado no fator já tem o desafio)",
      async () => {
        expect(await stopAt("login", "challenge")).toEqual({ alreadyLocked: [], result: OK });
        expect(await stopAt("login", "factor")).toEqual({ alreadyLocked: ["challenge"], result: OK });
      },
      TIMEOUT_MS,
    );

    it("O4. fluxos normais na mesma conta: login + elevação da MESMA prova, elevação TOTP, prova N5, e elevação e login por código de recuperação", async () => {
      const accountId = await newAdmin(h.owner, "active");
      const factorId = (await h.owner.query<{ id: string }>("SELECT id FROM iam.mfa_totp_factors WHERE account_id = $1", [accountId])).rows[0]!.id;
      const login = async (kind: "totp" | "recovery") => {
        const loginChallengeId = await newChallenge(h.runtime, accountId);
        let sessionId = "";
        const result = await inTx(h.runtime, async (c) => {
          const totpStep = kind === "totp" ? Number(await recordStep(c, accountId)) : null;
          const recoveryCodeId = kind === "recovery" ? await consumedRecoveryCode(c, accountId, factorId) : null;
          sessionId = (await c.query<{ id: string }>(INSERT_LOGIN_SESSION, [accountId, randomBytes(32), loginChallengeId, factorId, totpStep, recoveryCodeId])).rows[0]!.id;
          await insertMfaElevation(c as never, {
            sessionId,
            accountId,
            ttlMs: MFA_ELEVATION_TTL_MS,
            proof: { source: "login", factorId, loginChallengeId, totpStep, recoveryCodeId },
          });
        });
        expect(result).toEqual(OK);
        return sessionId;
      };
      const sessionId = await login("totp");
      const totp = await inTx(h.runtime, async (c) =>
        insertMfaElevation(c as never, {
          sessionId,
          accountId,
          ttlMs: MFA_ELEVATION_TTL_MS,
          proof: { source: "totp", factorId, totpStep: Number(await recordStep(c, accountId)) },
        }),
      );
      expect(totp).toEqual(OK);
      await prove(h, { accountId, factorId, sessionId });
      const recovery = await inTx(h.runtime, async (c) =>
        insertMfaElevation(c as never, {
          sessionId,
          accountId,
          ttlMs: MFA_ELEVATION_TTL_MS,
          proof: { source: "recovery_code", factorId, recoveryCodeId: await consumedRecoveryCode(c, accountId, factorId) },
        }),
      );
      expect(recovery).toEqual(OK);
      await login("recovery");
    });

    it(
      "O5. prova N5 × revogação da sessão, nos dois sentidos: uma espera a outra, sem deadlock observado neste cenário",
      async () => {
        const REVOKE = "UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'user_revoked' WHERE id = $1";
        const pid1 = await pidOf(h.runtime);
        const pid2 = await pidOf(h.runtime2);

        // Prova primeiro: a revogação espera o COMMIT e conclui; a prova fica.
        const a = await loginFixture(h);
        const ofA = await openAuthorization(h.owner);
        let revoking: Promise<Outcome> | undefined;
        try {
          await h.runtime.query("BEGIN");
          await operate(h.runtime, a, ofA.authorizationId);
          revoking = attempt(h.runtime2.query(REVOKE, [a.sessionId]));
          await waitUntilBlocked(h.owner, { waiter: pid2, holder: pid1, table: "iam.sessions" });
          await h.runtime.query("COMMIT");
        } finally {
          await rollback(h.runtime);
          await revoking;
        }
        expect(await revoking).toEqual(OK);
        expect(await proofsOf(h, a.accountId)).toHaveLength(1);

        // Revogação primeiro: a prova espera na sessão e é recusada.
        const b = await loginFixture(h);
        const ofB = await openAuthorization(h.owner);
        let proving: Promise<Outcome> | undefined;
        try {
          await h.runtime2.query("BEGIN");
          await h.runtime2.query(REVOKE, [b.sessionId]);
          proving = inTx(h.runtime, (c) => operate(c, b, ofB.authorizationId));
          await waitUntilBlocked(h.owner, { waiter: pid1, holder: pid2, table: "iam.sessions" });
          await h.runtime2.query("COMMIT");
        } finally {
          await rollback(h.runtime2);
          await proving;
        }
        expectRefused((await proving)!, "23514", /só para sessão ativa/);
        expect(await proofsOf(h, b.accountId)).toEqual([]);
      },
      TIMEOUT_MS,
    );

    it(
      "O6. fator desativado durante a espera: o consumo espera no fator e não encontra fator ativo; a prova é recusada",
      async () => {
        const f = await loginFixture(h);
        const waiter = await pidOf(h.runtime2);
        const step = String(BigInt(f.loginStep) + 1n);
        let taking: Promise<number | string> | undefined;
        // Quem desativa é o dono (recuperação administrativa); quem espera é a API.
        await withOwnerClient(h, async (admin) => {
          const holder = await pidOf(admin);
          try {
            await admin.query("BEGIN");
            await admin.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [f.factorId]);
            await h.runtime2.query("BEGIN");
            taking = takeStep(h.runtime2, f.accountId, step).then(
              (result) => result.rowCount ?? -1,
              (error: unknown) => outcomeOf(error).code,
            );
            await waitUntilBlocked(h.owner, { waiter, holder, table: "iam.mfa_totp_factors" });
            await admin.query("COMMIT");
            expect(await taking).toBe(0);
            expectRefused(await attempt(insertProof(h.runtime2, f, step)), "23514", /fator TOTP ATIVO/);
          } finally {
            await rollback(admin);
            await taking;
            await rollback(h.runtime2);
          }
        });
      },
      TIMEOUT_MS,
    );

    // -------------------------------------------------------------------------------------------------------
    // 5. Privilégios EFETIVOS (current_user = torres_runtime)
    // -------------------------------------------------------------------------------------------------------

    it("R1. o papel de execução trava fatores e sessões (FOR SHARE, FOR NO KEY UPDATE), lê o par do passo e grava a prova", async () => {
      for (const client of [h.runtime, h.runtime2]) {
        const role = await client.query<{ role: string; super: boolean; owner: boolean }>(
          `SELECT current_user::text AS role, (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) AS super,
                  pg_has_role(current_user, (SELECT relowner FROM pg_class WHERE oid = 'iam.mfa_operation_proofs'::regclass), 'USAGE') AS owner`,
        );
        expect(role.rows[0]).toEqual({ role: RUNTIME_GROUP, super: false, owner: false });
      }
      const f = await loginFixture(h);
      const { proofId, step } = await prove(h, f);
      for (const [table, id] of [
        ["iam.mfa_totp_factors", f.factorId],
        ["iam.sessions", f.sessionId],
      ] as const) {
        for (const mode of ["SHARE", "NO KEY UPDATE"]) {
          expect(await attempt(h.runtime.query(`SELECT id FROM ${table} WHERE id = $1 FOR ${mode}`, [id])), `${table} FOR ${mode}`).toEqual(OK);
        }
      }
      const read = await h.runtime.query("SELECT id, factor_id, totp_step::text FROM iam.mfa_operation_proofs WHERE factor_id = $1 AND totp_step = $2", [f.factorId, step]);
      expect(read.rows).toEqual([{ id: proofId, factor_id: f.factorId, totp_step: step }]);
    });

    it("R2. recusado por PRIVILÉGIO (42501): UPDATE, DELETE, TRUNCATE, travar a prova, ler created_at e informar id, created_at ou transaction_id", async () => {
      const f = await loginFixture(h);
      const { proofId } = await prove(h, f);
      const id = randomUUID();
      for (const [text, values] of [
        ["UPDATE iam.mfa_operation_proofs SET target_id = $2 WHERE id = $1", [proofId, id]],
        ["DELETE FROM iam.mfa_operation_proofs WHERE id = $1", [proofId]],
        ["TRUNCATE iam.mfa_operation_proofs", []],
        ["SELECT id FROM iam.mfa_operation_proofs WHERE id = $1 FOR SHARE", [proofId]],
        ["SELECT created_at FROM iam.mfa_operation_proofs WHERE id = $1", [proofId]],
        ["INSERT INTO iam.mfa_operation_proofs (account_id, session_id, factor_id, totp_step, operation, target_id, transaction_id) VALUES ($1, $1, $1, 1, 'mfa_bootstrap_revoke', $1, '1'::xid8)", [id]],
        ["INSERT INTO iam.mfa_operation_proofs (id, account_id, session_id, factor_id, totp_step, operation, target_id) VALUES ($1, $1, $1, $1, 1, 'mfa_bootstrap_revoke', $1)", [id]],
        ["INSERT INTO iam.mfa_operation_proofs (account_id, session_id, factor_id, totp_step, operation, target_id, created_at) VALUES ($1, $1, $1, 1, 'mfa_bootstrap_revoke', $1, now())", [id]],
      ] as Array<[string, unknown[]]>) {
        expect((await attempt(h.runtime.query(text, values))).code, text).toBe("42501");
      }
      expect(await proofsOf(h, f.accountId)).toHaveLength(1);
    });

    it("R3. SELECT (factor_id, totp_step) é NECESSÁRIO: sem ele, login e elevação por TOTP falham com 42501 (REVOKE desfeito no fim)", async () => {
      const f = await loginFixture(h);
      const challengeId = await newChallenge(h.runtime, f.accountId);
      for (const origin of ["elevation", "login"] as const) {
        // Na conexão do dono, só para revogar; a operação roda como torres_runtime (SET LOCAL ROLE).
        const result = await inTx(h.owner, async (c) => {
          await c.query(`REVOKE SELECT (factor_id, totp_step) ON iam.mfa_operation_proofs FROM ${RUNTIME_GROUP}`);
          await c.query(`SET LOCAL ROLE ${RUNTIME_GROUP}`);
          await consume[origin](c, { ...f, challengeId, step: await recordStep(c, f.accountId) });
        });
        expectRefused(result, "42501", /mfa_operation_proofs/);
      }
      expect(await attempt(h.runtime.query("SELECT factor_id, totp_step FROM iam.mfa_operation_proofs LIMIT 0"))).toEqual(OK); // o privilégio voltou
    });

    // -------------------------------------------------------------------------------------------------------
    // 6. Imutabilidade e cascata
    // -------------------------------------------------------------------------------------------------------

    it("I1. recusado até para o dono (que tem o privilégio): UPDATE, DELETE e TRUNCATE CASCADE pelo gatilho; TRUNCATE simples, já pela FK da autorização", async () => {
      const f = await loginFixture(h);
      const { proofId } = await prove(h, f);
      for (const [verb, text, values] of [
        ["UPDATE", "UPDATE iam.mfa_operation_proofs SET target_id = $2 WHERE id = $1", [proofId, randomUUID()]],
        ["DELETE", "DELETE FROM iam.mfa_operation_proofs WHERE id = $1", [proofId]],
        ["TRUNCATE", "TRUNCATE iam.mfa_operation_proofs CASCADE", []],
      ] as Array<[string, string, unknown[]]>) {
        const result = await inTx(h.owner, (c) => c.query(text, values));
        expect([result.code, result.message]).toEqual(["23514", `Prova de operação é só acréscimo: ${verb} não é permitido.`]);
      }
      expect((await inTx(h.owner, (c) => c.query("TRUNCATE iam.mfa_operation_proofs"))).code).toBe("0A000");
      expect(await proofsOf(h, f.accountId)).toHaveLength(1);
    });

    it("I2. excluir SÓ a sessão da prova: para o dono, o DELETE passa e o COMMIT falha (23503); o papel de execução nem tem DELETE (42501)", async () => {
      const f = await loginFixture(h);
      await prove(h, f);
      expect((await attempt(h.runtime.query("DELETE FROM iam.sessions WHERE id = $1", [f.sessionId]))).code).toBe("42501");
      await h.owner.query("BEGIN");
      expect((await h.owner.query("DELETE FROM iam.sessions WHERE id = $1", [f.sessionId])).rowCount).toBe(1);
      const commit = await attempt(h.owner.query("COMMIT"));
      expect([commit.code, commit.constraint]).toEqual(["23503", "mfa_operation_proofs_session_fkey"]);
      expect((await h.owner.query("SELECT 1 FROM iam.sessions WHERE id = $1", [f.sessionId])).rowCount).toBe(1);
      expect(await proofsOf(h, f.accountId)).toHaveLength(1);
    });

    it("I3. excluir a CONTA do autor remove a prova em cascata, com sessão, fator, elevação e desafio; a revogação e o evento ficam, e a prova de outra conta também", async () => {
      const f = await loginFixture(h);
      const other = await loginFixture(h);
      const { proofId, authorizationId, targetId } = await prove(h, f);
      await prove(h, other);
      expect(await inTx(h.runtime, async (c) => consume.elevation(c, { ...f, challengeId: "", step: await recordStep(c, f.accountId) }))).toEqual(OK);
      expect((await attempt(h.runtime.query("DELETE FROM iam.accounts WHERE id = $1", [f.accountId]))).code).toBe("42501");
      expect(await inTx(h.owner, (c) => deleteAccount(c, f.accountId))).toEqual(OK);
      for (const table of ["mfa_operation_proofs", "sessions", "mfa_totp_factors", "session_mfa_elevations", "mfa_challenges"]) {
        expect((await h.owner.query(`SELECT 1 FROM iam.${table} WHERE account_id = $1`, [f.accountId])).rowCount, table).toBe(0);
      }
      const left = await h.owner.query("SELECT revoked_at IS NOT NULL AS revoked, revoked_by_account_id, revocation_proof_id FROM iam.mfa_bootstrap_authorizations WHERE id = $1", [authorizationId]);
      expect(left.rows).toEqual([{ revoked: true, revoked_by_account_id: null, revocation_proof_id: proofId }]);
      expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([
        { account_id: targetId, session_id: f.sessionId, operation_proof_id: proofId, event: "mfa_bootstrap_revoked" },
      ]);
      expect(await proofsOf(h, other.accountId)).toHaveLength(1);
    });

    it("I4. LIMITE da proteção: o dono pode desligar o gatilho e apagar (aqui, desfeito no fim); o papel de execução não pode", async () => {
      const f = await loginFixture(h);
      const { proofId } = await prove(h, f);
      const disable = "ALTER TABLE iam.mfa_operation_proofs DISABLE TRIGGER mfa_operation_proofs_append_only";
      expect((await attempt(h.runtime.query(disable))).code).toBe("42501");
      await h.owner.query("BEGIN");
      await h.owner.query(disable);
      expect((await h.owner.query("DELETE FROM iam.mfa_operation_proofs WHERE id = $1", [proofId])).rowCount).toBe(1);
      await h.owner.query("ROLLBACK");
      expect(await proofsOf(h, f.accountId)).toHaveLength(1);
      expectRefused(await inTx(h.owner, (c) => c.query("DELETE FROM iam.mfa_operation_proofs WHERE id = $1", [proofId])), "23514", /só acréscimo/);
    });
  });

  // =========================================================================================================
  // 7. Down e reaplicação (banco temporário próprio)
  // =========================================================================================================

  describe.skipIf(resolution.status === "absent")("P1.5.2.5.4 — Down de create-mfa-operation-proofs (banco temporário)", () => {
    let opening: Promise<SessionDbHarness> | undefined;
    let h: SessionDbHarness;
    let before: MigrationSubset | undefined;
    let after: MigrationSubset | undefined;

    beforeAll(async () => {
      before = await migrationsUpTo(PREVIOUS_MIGRATION);
      after = await migrationsUpTo(NEW_MIGRATION); // `down --count 1` atinge sempre esta, mesmo com migrations futuras
      opening = openSessionDbHarness(resolution, "selv", { migrationsDir: before.dir });
      h = await opening;
    }, 60_000);

    afterAll(async () => {
      try {
        await (await opening?.catch(() => undefined))?.close();
      } finally {
        await before?.remove();
        await after?.remove();
      }
    }, 60_000);

    const snapshot = () => iamCatalog(h.owner);
    const lastApplied = async () => (await h.owner.query<{ name: string }>("SELECT name FROM public.pgmigrations ORDER BY id DESC LIMIT 1")).rows[0]!.name;
    const up = () => runMigrations({ config: h.config.database, direction: "up", logger: migrationsLogger, dir: after!.dir });
    const down = () => runMigrations({ config: h.config.database, direction: "down", count: 1, logger: migrationsLogger, dir: after!.dir });
    /** Elevação TOTP com o passo do login da própria sessão: recusada só enquanto os gatilhos novos existem. */
    const elevateWithLoginStep = async () => {
      const f = await loginFixture(h);
      const result = await inTx(h.runtime, (c) => consume.elevation(c, { ...f, challengeId: "", step: f.loginStep }));
      await deleteAccount(h.owner, f.accountId);
      return result;
    };

    it(
      "D1. com prova, recusa e nada muda; sem prova, volta EXATAMENTE ao catálogo e ao comportamento anteriores; o Up reaplica igual",
      async () => {
        const original = await snapshot();
        for (const part of Object.values(original)) expect(part.length).toBeGreaterThan(0); // retrato não vazio
        expect(JSON.stringify(original)).not.toMatch(/mfa_operation_proofs|exclusive/);
        expect(await elevateWithLoginStep()).toEqual(OK); // comportamento anterior

        await up();
        expect(await lastApplied()).toMatch(/_create-mfa-operation-proofs$/);
        const applied = await snapshot();
        expect(applied).not.toEqual(original);
        expect((await elevateWithLoginStep()).code).toBe("23505");

        // Com uma prova gravada: recusa, e catálogo, histórico e a própria prova ficam intactos.
        const f = await loginFixture(h);
        const proofId = await proveWithoutRevocation(h, f);
        await expect(down()).rejects.toThrow(/Rollback de create-mfa-operation-proofs interrompido/);
        expect(await snapshot()).toEqual(applied);
        expect(await lastApplied()).toMatch(/_create-mfa-operation-proofs$/);
        expect((await proofsOf(h, f.accountId)).map((row) => row.id)).toEqual([proofId]);

        // Sem provas (a conta sai em cascata): remove tudo o que criou, sem resíduo.
        await deleteAccount(h.owner, f.accountId);
        await down();
        expect(await snapshot()).toEqual(original);
        expect(await lastApplied()).toMatch(/_bind-session-mfa-elevation-proofs$/);
        expect(await elevateWithLoginStep()).toEqual(OK);

        await up();
        expect(await snapshot()).toEqual(applied);
        expect((await elevateWithLoginStep()).code).toBe("23505");
      },
      60_000,
    );
  });
}
