import { randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../../server/src/infra/database/migrations.ts";
import { insertMfaElevation, MFA_ELEVATION_TTL_MS } from "../../../server/src/modules/auth/session/session-elevation-repository.ts";
import { rotateSession } from "../../../server/src/modules/auth/session/session-repository.ts";
import { migrationsUpTo, type MigrationSubset } from "./migration-subset.ts";
import { migrationsLogger, newAccount, newSession, openSessionDbHarness, RUNTIME_GROUP, type SessionDbHarness } from "./session-db.ts";
import type { TestDatabaseResolution } from "./test-database.ts";

/**
 * P1.5.2.5.4 (etapa 2) — prova de operação N5 (migration create-mfa-operation-proofs) no PostgreSQL REAL, só em
 * bancos TEMPORÁRIOS `torres_selvtest_<aleatório>` (nunca torres_dev), removidos ao final.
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

type Client = pg.Client;

interface Outcome {
  code: string;
  message: string;
  constraint: string | undefined;
}
const OK: Outcome = { code: "ok", message: "", constraint: undefined };
const outcomeOf = (error: unknown): Outcome => {
  const { code, message, constraint } = error as { code?: string; message?: string; constraint?: string };
  return { code: code ?? "erro", message: message ?? "", constraint };
};
/** Resultado de uma instrução: nunca rejeita (a promessa pode ficar pendente enquanto espera uma trava). */
const attempt = (work: Promise<unknown>): Promise<Outcome> => work.then(() => OK, outcomeOf);
/** Transação completa (o COMMIT faz parte: é quando as FKs adiadas são conferidas). */
async function inTx(client: Client, work: (client: Client) => Promise<unknown>): Promise<Outcome> {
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
const rollback = async (client: Client | undefined) => {
  await client?.query("ROLLBACK").catch(() => undefined);
};

const TAG = "selv-n5";
const TIMEOUT_MS = 30_000;
const NEW_MIGRATION = "create-mfa-operation-proofs";
const PREVIOUS_MIGRATION = "bind-session-mfa-elevation-proofs";

const INSERT_PROOF = `INSERT INTO iam.mfa_operation_proofs (account_id, session_id, factor_id, totp_step, operation, target_id)
  VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`;
const INSERT_TOTP_ELEVATION = `INSERT INTO iam.session_mfa_elevations (session_id, account_id, source, expires_at, factor_id, totp_step)
  VALUES ($1, $2, 'totp', clock_timestamp() + interval '10 minutes', $3, $4)`;
const INSERT_LOGIN_SESSION = `INSERT INTO iam.sessions
    (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at, mfa_verified_at, mfa_challenge_id, mfa_factor_id, mfa_totp_step, mfa_recovery_code_id)
  VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '30 minutes', now() + interval '12 hours', now(), $3, $4, $5, $6) RETURNING id`;

/** Avança o passo TOTP do fator ativo (o gatilho carimba last_used_at), como recordTotpStep da API. */
const recordStep = async (client: Client, accountId: string): Promise<string> =>
  (
    await client.query<{ step: string }>(
      "UPDATE iam.mfa_totp_factors SET last_used_step = last_used_step + 1 WHERE account_id = $1 AND status = 'active' RETURNING last_used_step::text AS step",
      [accountId],
    )
  ).rows[0]!.step;

const newChallenge = async (client: Client, accountId: string): Promise<string> =>
  (
    await client.query<{ id: string }>("INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash) VALUES ($1, 'login', $2) RETURNING id", [
      accountId,
      randomBytes(32),
    ])
  ).rows[0]!.id;

const consumedRecoveryCode = async (client: Client, accountId: string, factorId: string): Promise<string> => {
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

/** Conta com fator ativo e uma sessão NASCIDA do login com MFA (passo próprio, já consumido; sem elevação). */
interface Fixture {
  accountId: string;
  factorId: string;
  sessionId: string;
  loginStep: string;
}

async function loginFixture(h: SessionDbHarness): Promise<Fixture> {
  const accountId = await newAccount(h.owner, { factor: "active", tag: TAG });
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

type ProofOwner = Pick<Fixture, "accountId" | "sessionId" | "factorId">;

const insertProof = (client: Client, f: ProofOwner, step: string, operation = "mfa_bootstrap_revoke") =>
  client.query<{ id: string }>(INSERT_PROOF, [f.accountId, f.sessionId, f.factorId, step, operation, randomUUID()]);

/** Operação N5 como a API fará: passo e prova na mesma transação. */
async function prove(client: Client, f: ProofOwner): Promise<{ proofId: string; step: string }> {
  let proofId = "";
  let step = "";
  const result = await inTx(client, async (c) => {
    step = await recordStep(c, f.accountId);
    proofId = (await insertProof(c, f, step)).rows[0]!.id;
  });
  if (result.code !== "ok") throw new Error(`Prova válida recusada: ${result.code} ${result.message}`);
  return { proofId, step };
}

const proofsOf = async (h: SessionDbHarness, accountId: string) =>
  (await h.owner.query<{ id: string; totp_step: string }>("SELECT id, totp_step::text FROM iam.mfa_operation_proofs WHERE account_id = $1", [accountId])).rows;

/** Usos do passo nas TRÊS tabelas. */
const usesOf = async (h: SessionDbHarness, factorId: string, step: string) =>
  (
    await h.owner.query<{ login: number; elevation: number; proof: number }>(
      `SELECT (SELECT count(*) FROM iam.sessions WHERE mfa_factor_id = $1 AND mfa_totp_step = $2)::int AS login,
              (SELECT count(*) FROM iam.session_mfa_elevations WHERE factor_id = $1 AND totp_step = $2)::int AS elevation,
              (SELECT count(*) FROM iam.mfa_operation_proofs WHERE factor_id = $1 AND totp_step = $2)::int AS proof`,
      [factorId, step],
    )
  ).rows[0]!;

const pidOf = async (client: Client) => (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;

/**
 * Espera até o SERVIDOR confirmar que `waiter` está bloqueado por `holder` numa linha de `table`. Quem espera uma
 * linha segura, enquanto isso, a trava `tuple` dela: é o que identifica a tabela disputada.
 */
async function waitUntilBlocked(observer: Client, input: { waiter: number; holder: number; table: string }): Promise<void> {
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
type ConsumeInput = ProofOwner & { challengeId: string; step: string };
const consume: Record<Origin, (client: Client, input: ConsumeInput) => Promise<unknown>> = {
  login: (c, r) => c.query(INSERT_LOGIN_SESSION, [r.accountId, randomBytes(32), r.challengeId, r.factorId, r.step, null]),
  elevation: (c, r) => c.query(INSERT_TOTP_ELEVATION, [r.sessionId, r.accountId, r.factorId, r.step]),
  proof: (c, r) => insertProof(c, r, r.step),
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

const expectRefused = (result: Outcome, code: string, message: RegExp) => {
  expect(result.code, result.message).toBe(code);
  expect(result.message).toMatch(message);
};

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
      ]);
      expect(
        await list(
          "SELECT conname || ' ' || pg_get_constraintdef(oid) AS v FROM pg_constraint WHERE conrelid = 'iam.mfa_operation_proofs'::regclass AND contype IN ('p', 'u', 'f') ORDER BY conname",
        ),
      ).toEqual([
        "mfa_operation_proofs_account_fkey FOREIGN KEY (account_id) REFERENCES iam.accounts(id) ON DELETE CASCADE",
        "mfa_operation_proofs_factor_fkey FOREIGN KEY (account_id, factor_id) REFERENCES iam.mfa_totp_factors(account_id, id) DEFERRABLE INITIALLY DEFERRED",
        "mfa_operation_proofs_pkey PRIMARY KEY (id)",
        "mfa_operation_proofs_session_fkey FOREIGN KEY (session_id, account_id) REFERENCES iam.sessions(id, account_id) DEFERRABLE INITIALLY DEFERRED",
        "mfa_operation_proofs_totp_step_key UNIQUE (factor_id, totp_step)",
      ]);
      expect(await list("SELECT indexname AS v FROM pg_indexes WHERE schemaname = 'iam' AND tablename = 'mfa_operation_proofs' ORDER BY indexname")).toEqual([
        "mfa_operation_proofs_account_idx",
        "mfa_operation_proofs_pkey",
        "mfa_operation_proofs_session_idx",
        "mfa_operation_proofs_totp_step_key",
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
          ...["id", "factor_id", "totp_step"].map((column) => `${RUNTIME_GROUP}:${column}:SELECT`),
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
          ["account_id", "SELECT", false],
          ["session_id", "SELECT", false],
          ["target_id", "SELECT", false],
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
        const result = await inTx(h.runtime, async (c) => insertProof(c, f, await recordStep(c, f.accountId), operation));
        expect([result.code, result.constraint], operation).toEqual(["23514", "mfa_operation_proofs_operation_check"]);
      }
      expect(await proofsOf(h, f.accountId)).toEqual([]);
      await prove(h.runtime, f);
    });

    // -------------------------------------------------------------------------------------------------------
    // 2. Prova N5
    // -------------------------------------------------------------------------------------------------------

    it("P1. passo consumido e prova na MESMA transação → gravada uma vez; created_at é do banco, mesmo se o dono enviar outro", async () => {
      const f = await loginFixture(h);
      const { proofId, step } = await prove(h.runtime, f);
      expect(await proofsOf(h, f.accountId)).toEqual([{ id: proofId, totp_step: step }]);
      let forged = "";
      const result = await inTx(h.owner, async (c) => {
        const next = await recordStep(c, f.accountId);
        forged = (
          await c.query<{ id: string }>(
            "INSERT INTO iam.mfa_operation_proofs (account_id, session_id, factor_id, totp_step, operation, target_id, created_at) VALUES ($1, $2, $3, $4, 'mfa_bootstrap_revoke', $5, '2020-01-01') RETURNING id",
            [f.accountId, f.sessionId, f.factorId, next, randomUUID()],
          )
        ).rows[0]!.id;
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
      const disabled = await inTx(h.runtime, async (c) => {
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
      await h.runtime.query("BEGIN");
      const step = await recordStep(h.runtime, f.accountId);
      await insertProof(h.runtime, f, step);
      await h.runtime.query("ROLLBACK");
      expect(await proofsOf(h, f.accountId)).toEqual([]);
      expect((await prove(h.runtime, f)).step).toBe(step);
    });

    // -------------------------------------------------------------------------------------------------------
    // 3. Um passo, um uso, nas seis direções
    // -------------------------------------------------------------------------------------------------------

    /**
     * As duas transações começam ANTES de o passo ser gravado (por uma terceira conexão, já confirmada). Assim as
     * duas o veem como último, recente e posterior ao próprio início: nenhuma outra regra as barra, e o que decide
     * é só a exclusividade. É mais severo que a API, em que cada fluxo grava o próprio passo.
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

    for (const [first, second] of DIRECTIONS) {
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
        const step = await recordStep(h.owner, f.accountId);
        await h.runtime.query("BEGIN");
        await h.runtime.query(`SELECT id FROM ${rows[blocked][0]} WHERE id = $1 FOR NO KEY UPDATE`, [rows[blocked][1]]);
        pending = attempt(consume[origin](h.runtime2, { ...f, challengeId, step }));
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
      "O2. prova N5: fator ANTES da sessão",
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
      const accountId = await newAccount(h.owner, { factor: "active", tag: TAG });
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
      await prove(h.runtime, { accountId, factorId, sessionId });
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
        let revoking: Promise<Outcome> | undefined;
        try {
          await h.runtime.query("BEGIN");
          await insertProof(h.runtime, a, await recordStep(h.runtime, a.accountId));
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
        let proving: Promise<Outcome> | undefined;
        try {
          await h.runtime2.query("BEGIN");
          await h.runtime2.query(REVOKE, [b.sessionId]);
          proving = inTx(h.runtime, async (c) => insertProof(c, b, await recordStep(c, b.accountId)));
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
      "O6. fator desativado durante a espera: a prova espera no fator e é recusada",
      async () => {
        const f = await loginFixture(h);
        const holder = await pidOf(h.runtime);
        const waiter = await pidOf(h.runtime2);
        let proving: Promise<Outcome> | undefined;
        try {
          await h.runtime2.query("BEGIN");
          const step = await recordStep(h.owner, f.accountId);
          await h.runtime.query("BEGIN");
          await h.runtime.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [f.factorId]);
          proving = attempt(insertProof(h.runtime2, f, step));
          await waitUntilBlocked(h.owner, { waiter, holder, table: "iam.mfa_totp_factors" });
          await h.runtime.query("COMMIT");
          expectRefused(await proving, "23514", /fator TOTP ATIVO/);
        } finally {
          await rollback(h.runtime);
          await proving;
          await rollback(h.runtime2);
        }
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
      const { proofId, step } = await prove(h.runtime, f);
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

    it("R2. recusado por PRIVILÉGIO (42501): UPDATE, DELETE, TRUNCATE, travar a prova, ler as demais colunas e informar id ou created_at", async () => {
      const f = await loginFixture(h);
      const { proofId } = await prove(h.runtime, f);
      const id = randomUUID();
      for (const [text, values] of [
        ["UPDATE iam.mfa_operation_proofs SET target_id = $2 WHERE id = $1", [proofId, id]],
        ["DELETE FROM iam.mfa_operation_proofs WHERE id = $1", [proofId]],
        ["TRUNCATE iam.mfa_operation_proofs", []],
        ["SELECT id FROM iam.mfa_operation_proofs WHERE id = $1 FOR SHARE", [proofId]],
        ["SELECT account_id FROM iam.mfa_operation_proofs WHERE id = $1", [proofId]],
        ["SELECT session_id FROM iam.mfa_operation_proofs WHERE id = $1", [proofId]],
        ["SELECT operation, target_id, created_at FROM iam.mfa_operation_proofs WHERE id = $1", [proofId]],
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

    it("I1. recusado pelo GATILHO, até para o dono (que tem o privilégio): UPDATE, DELETE e TRUNCATE", async () => {
      const f = await loginFixture(h);
      const { proofId } = await prove(h.runtime, f);
      for (const [verb, text, values] of [
        ["UPDATE", "UPDATE iam.mfa_operation_proofs SET target_id = $2 WHERE id = $1", [proofId, randomUUID()]],
        ["DELETE", "DELETE FROM iam.mfa_operation_proofs WHERE id = $1", [proofId]],
        ["TRUNCATE", "TRUNCATE iam.mfa_operation_proofs", []],
      ] as Array<[string, string, unknown[]]>) {
        const result = await inTx(h.owner, (c) => c.query(text, values));
        expect([result.code, result.message]).toEqual(["23514", `Prova de operação é só acréscimo: ${verb} não é permitido.`]);
      }
      expect(await proofsOf(h, f.accountId)).toHaveLength(1);
    });

    it("I2. excluir SÓ a sessão da prova: para o dono, o DELETE passa e o COMMIT falha (23503); o papel de execução nem tem DELETE (42501)", async () => {
      const f = await loginFixture(h);
      await prove(h.runtime, f);
      expect((await attempt(h.runtime.query("DELETE FROM iam.sessions WHERE id = $1", [f.sessionId]))).code).toBe("42501");
      await h.owner.query("BEGIN");
      expect((await h.owner.query("DELETE FROM iam.sessions WHERE id = $1", [f.sessionId])).rowCount).toBe(1);
      const commit = await attempt(h.owner.query("COMMIT"));
      expect([commit.code, commit.constraint]).toEqual(["23503", "mfa_operation_proofs_session_fkey"]);
      expect((await h.owner.query("SELECT 1 FROM iam.sessions WHERE id = $1", [f.sessionId])).rowCount).toBe(1);
      expect(await proofsOf(h, f.accountId)).toHaveLength(1);
    });

    it("I3. excluir a CONTA remove a prova em cascata, com sessão, fator, elevação e desafio; a prova de outra conta fica", async () => {
      const f = await loginFixture(h);
      const other = await loginFixture(h);
      await prove(h.runtime, f);
      await prove(h.runtime, other);
      expect(await inTx(h.runtime, async (c) => consume.elevation(c, { ...f, challengeId: "", step: await recordStep(c, f.accountId) }))).toEqual(OK);
      expect((await attempt(h.runtime.query("DELETE FROM iam.accounts WHERE id = $1", [f.accountId]))).code).toBe("42501");
      expect(await inTx(h.owner, (c) => c.query("DELETE FROM iam.accounts WHERE id = $1", [f.accountId]))).toEqual(OK);
      for (const table of ["mfa_operation_proofs", "sessions", "mfa_totp_factors", "session_mfa_elevations", "mfa_challenges"]) {
        expect((await h.owner.query(`SELECT 1 FROM iam.${table} WHERE account_id = $1`, [f.accountId])).rowCount, table).toBe(0);
      }
      expect(await proofsOf(h, other.accountId)).toHaveLength(1);
    });

    it("I4. LIMITE da proteção: o dono pode desligar o gatilho e apagar (aqui, desfeito no fim); o papel de execução não pode", async () => {
      const f = await loginFixture(h);
      const { proofId } = await prove(h.runtime, f);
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

    /** Catálogo inteiro do esquema iam: qualquer resíduo (objeto, definição ou privilégio) aparece na comparação. */
    const snapshot = async () => {
      const list = async (text: string) => (await h.owner.query<{ v: string }>(text)).rows.map((row) => row.v);
      const ns = "(SELECT oid FROM pg_namespace WHERE nspname = 'iam')";
      return {
        relations: await list(
          `SELECT concat_ws(' ', c.relkind, c.relname, c.relrowsecurity, c.relforcerowsecurity) AS v FROM pg_class c WHERE c.relnamespace = ${ns} ORDER BY 1`,
        ),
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
        privileges: await list(
          `SELECT concat_ws(':', x.relname, x.scope, coalesce(r.rolname::text, 'PUBLIC'), x.privilege_type) AS v
             FROM (
               SELECT c.relname, '*'::text AS scope, (aclexplode(c.relacl)).* FROM pg_class c WHERE c.relnamespace = ${ns}
               UNION ALL
               SELECT c.relname, a.attname::text, (aclexplode(a.attacl)).* FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid WHERE c.relnamespace = ${ns}
             ) x LEFT JOIN pg_roles r ON r.oid = x.grantee ORDER BY 1`,
        ),
      };
    };
    const lastApplied = async () => (await h.owner.query<{ name: string }>("SELECT name FROM public.pgmigrations ORDER BY id DESC LIMIT 1")).rows[0]!.name;
    const up = () => runMigrations({ config: h.config.database, direction: "up", logger: migrationsLogger, dir: after!.dir });
    const down = () => runMigrations({ config: h.config.database, direction: "down", count: 1, logger: migrationsLogger, dir: after!.dir });
    const deleteAccount = (accountId: string) => h.owner.query("DELETE FROM iam.accounts WHERE id = $1", [accountId]);
    /** Elevação TOTP com o passo do login da própria sessão: recusada só enquanto os gatilhos novos existem. */
    const elevateWithLoginStep = async () => {
      const f = await loginFixture(h);
      const result = await inTx(h.runtime, (c) => consume.elevation(c, { ...f, challengeId: "", step: f.loginStep }));
      await deleteAccount(f.accountId);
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
        const { proofId } = await prove(h.runtime, f);
        await expect(down()).rejects.toThrow(/Rollback de create-mfa-operation-proofs interrompido/);
        expect(await snapshot()).toEqual(applied);
        expect(await lastApplied()).toMatch(/_create-mfa-operation-proofs$/);
        expect((await proofsOf(h, f.accountId)).map((row) => row.id)).toEqual([proofId]);

        // Sem provas (a conta sai em cascata): remove tudo o que criou, sem resíduo.
        await deleteAccount(f.accountId);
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
