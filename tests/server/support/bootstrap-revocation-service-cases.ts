import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../../server/src/app.ts";
import { loadConfig, type MfaConfig } from "../../../server/src/config/env.ts";
import { Secret } from "../../../server/src/config/secret.ts";
import { createPostgresDatabase, type Database, type DatabaseTransaction } from "../../../server/src/infra/database/postgres.ts";
import { createAttemptKeys } from "../../../server/src/modules/auth/login/attempt-keys.ts";
import {
  createBootstrapRevocationService,
  type BootstrapRevocationResult,
  type BootstrapRevocationServiceOptions,
} from "../../../server/src/modules/auth/mfa/mfa-bootstrap-revocation-service.ts";
import { BOOTSTRAP_AUTHORIZATIONS_URL } from "../../../server/src/modules/auth/mfa/mfa-bootstrap.routes.ts";
import { REVOKE_BOOTSTRAP_SQL, revokeMfaBootstrapAuthorization } from "../../../server/src/modules/auth/mfa/mfa-bootstrap.ts";
import { sqlMfaRepository, type MfaRepository } from "../../../server/src/modules/auth/mfa/mfa-repository.ts";
import { mfaSubjectOf } from "../../../server/src/modules/auth/mfa/mfa-subject.ts";
import { sealTotpSecret } from "../../../server/src/modules/auth/mfa/totp-secret-box.ts";
import { totpAt } from "../../../server/src/modules/auth/mfa/totp.ts";
import { authorizeRecentMfa, createRecentMfaService } from "../../../server/src/modules/auth/session/recent-mfa.ts";
import { insertMfaElevation, MFA_ELEVATION_TTL_MS } from "../../../server/src/modules/auth/session/session-elevation-repository.ts";
import { generateSessionToken, hashSessionToken } from "../../../server/src/modules/auth/session/session-token.ts";
import {
  attempt,
  deleteAccount,
  INSERT_LOGIN_SESSION,
  inTx,
  newAdmin,
  newChallenge,
  OK,
  openAuthorization,
  pidOf,
  proofsOf,
  recordStep,
  revocationEventsOf,
  rollback,
  TIMEOUT_MS,
  type Client,
  type Fixture,
  type Outcome,
} from "./mfa-operation-proofs-cases.ts";
import { fakeMfaKeyRing } from "./mfa-keys.ts";
import { newSession, openSessionDbHarness, RUNTIME_GROUP, type SessionDbHarness } from "./session-db.ts";
import type { TestDatabaseResolution } from "./test-database.ts";

/**
 * P1.5.2.5.6 — serviço e rotas de revogação N5 no PostgreSQL REAL, só em bancos TEMPORÁRIOS
 * `torres_selvtest_<aleatório>` (nunca torres_dev), removidos ao final. Registrado por
 * session-elevation.integration.test.ts: a lista de arquivos do wrapper aprovado é fixa.
 *
 * O serviço roda como a API: pool próprio com `current_user = torres_runtime` e código TOTP de verdade (segredo
 * cifrado com chaves fictícias). O dono só prepara cenários, observa e faz o papel da administração do banco.
 *
 * Concorrência: a espera é comprovada no servidor (`pg_blocking_pids`), nunca por tempo.
 */

const KEYS: MfaConfig = { encryptionKeys: fakeMfaKeyRing(1, [1, 71]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 81]) };
const ATTEMPT_KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-p15256-integracao-01")));
const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const STEP_MS = 30_000;
const IP = "198.51.100.56";
const silent = { error: () => undefined };

interface ServiceAdmin extends Fixture {
  secret: Buffer;
  /** Token da sessão (só o hash está no banco). */
  token: string;
}

/** Administrador com segredo TOTP conhecido, sessão nascida do login com MFA e elevação válida. */
async function serviceAdmin(h: SessionDbHarness): Promise<ServiceAdmin> {
  const accountId = await newAdmin(h.owner, "none");
  const factorId = randomUUID();
  const secret = randomBytes(20);
  const sealed = sealTotpSecret(secret, { accountId, factorId }, KEYS.encryptionKeys!);
  await h.owner.query("INSERT INTO iam.mfa_totp_factors (id, account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, $4, $5)", [
    factorId,
    accountId,
    sealed.ciphertext,
    sealed.nonce,
    sealed.keyVersion,
  ]);
  await h.owner.query("UPDATE iam.mfa_totp_factors SET status = 'active', last_used_step = 1 WHERE id = $1", [factorId]);
  const challengeId = await newChallenge(h.runtime, accountId);
  const token = generateSessionToken().reveal();
  let sessionId = "";
  let loginStep = "";
  const login = await inTx(h.runtime, async (c) => {
    loginStep = await recordStep(c, accountId); // passo pequeno: todo código real ainda é novo
    sessionId = (await c.query<{ id: string }>(INSERT_LOGIN_SESSION, [accountId, hashSessionToken(token), challengeId, factorId, loginStep, null])).rows[0]!.id;
    await insertMfaElevation(c as never, {
      sessionId,
      accountId,
      ttlMs: MFA_ELEVATION_TTL_MS,
      proof: { source: "login", factorId, loginChallengeId: challengeId, totpStep: Number(loginStep), recoveryCodeId: null },
    });
  });
  if (login.code !== "ok") throw new Error(`Preparação do administrador recusada: ${login.code} ${login.message}`);
  return { accountId, factorId, sessionId, loginStep, secret, token };
}

/** Espera até alguma conexão estar bloqueada por `holder`. Visível a qualquer papel. */
async function waitUntilBlocking(observer: Client, holder: number): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const waiting = await observer.query("SELECT 1 FROM pg_locks l WHERE NOT l.granted AND $1::int = ANY (pg_blocking_pids(l.pid))", [holder]);
    if (waiting.rows.length > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("Ninguém ficou bloqueado pela conexão esperada: a corrida não foi exercitada.");
}

/** Registra os casos. Sem banco de teste configurado, tudo é ignorado. */
export function describeBootstrapRevocationService(resolution: TestDatabaseResolution): void {
  describe.skipIf(resolution.status === "absent")("P1.5.2.5.6 — serviço e rotas da revogação N5 no PostgreSQL (integração, papel de execução)", () => {
    let opening: Promise<SessionDbHarness> | undefined;
    let h: SessionDbHarness;
    let runtimeDb: Database;
    let ownerDb: Database;
    const closing: Array<() => Promise<unknown>> = [];

    const databaseConfig = (options: string) => loadConfig({ ...ENV, DATABASE_URL: `${h.temp.url}${options}`, DATABASE_TLS: "disable" }).database!;

    beforeAll(async () => {
      opening = openSessionDbHarness(resolution, "selv", {});
      h = await opening;
      for (const client of [h.runtime, h.runtime2, h.owner]) await client.query("SET statement_timeout = '15s'");
      runtimeDb = createPostgresDatabase(databaseConfig(`?options=${encodeURIComponent(`-c role=${RUNTIME_GROUP}`)}`), { logger: silent });
      ownerDb = createPostgresDatabase(databaseConfig(""), { logger: silent });
      const role = await runtimeDb.query<{ role: string }>("SELECT current_user::text AS role");
      if (role.rows[0]!.role !== RUNTIME_GROUP) throw new Error("O pool do serviço não assumiu torres_runtime.");
    }, 60_000);

    afterEach(async () => {
      for (const close of closing.splice(0)) await close();
      for (const client of [h?.runtime, h?.runtime2, h?.owner]) await rollback(client);
    });

    afterAll(async () => {
      await runtimeDb?.close();
      await ownerDb?.close();
      await (await opening?.catch(() => undefined))?.close();
    }, 60_000);

    const serviceWith = (overrides: Partial<BootstrapRevocationServiceOptions> = {}) =>
      createBootstrapRevocationService({ db: runtimeDb, keys: KEYS, attemptKeys: ATTEMPT_KEYS, ...overrides });

    /** Código do relógio do BANCO. `offset` em passos: a verificação aceita o vizinho, então dá dois códigos novos seguidos. */
    const codeAt = async (admin: ServiceAdmin, offset = 0) => {
      const now = (await h.owner.query<{ ms: string }>("SELECT (extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS ms")).rows[0]!.ms;
      return totpAt(admin.secret, Number(now) + offset * STEP_MS);
    };

    /** Direito N4 pelo caminho real (estado lido do banco). */
    const inputFor = async (admin: ServiceAdmin) => {
      const { accountId, sessionId } = admin;
      const request = { auth: { product: "vistoria", session: null, principal: { type: "PLATFORM_ADMIN", accountId, sessionId }, recentMfa: null } } as unknown as FastifyRequest;
      const { grant } = await authorizeRecentMfa({ service: createRecentMfaService({ db: runtimeDb }), environment: "production", session: { accountId, sessionId } });
      if (!grant) throw new Error("Cenário sem elevação válida.");
      return { subject: mfaSubjectOf(request), recentMfa: grant, ip: IP };
    };

    const revoke = async (admin: ServiceAdmin, authorizationId: string, options: { code?: string; service?: ReturnType<typeof serviceWith> } = {}): Promise<BootstrapRevocationResult> =>
      (options.service ?? serviceWith()).revoke({ ...(await inputFor(admin)), authorizationId, code: options.code ?? (await codeAt(admin)) });

    const stepOf = async (admin: ServiceAdmin) =>
      (await h.owner.query<{ step: string }>("SELECT last_used_step::text AS step FROM iam.mfa_totp_factors WHERE id = $1", [admin.factorId])).rows[0]!.step;
    const failuresOf = async (admin: ServiceAdmin) =>
      (await h.owner.query("SELECT 1 FROM iam.auth_events WHERE account_id = $1 AND event = 'mfa_failed'", [admin.accountId])).rowCount;
    const isRevoked = async (authorizationId: string) =>
      (await h.owner.query<{ v: boolean }>("SELECT revoked_at IS NOT NULL AS v FROM iam.mfa_bootstrap_authorizations WHERE id = $1", [authorizationId])).rows[0]?.v;

    /** Conclui um cadastro por esta autorização, na transação aberta de quem chama. */
    const consumeAuthorization = async (c: Client, authorizationId: string, targetId: string) => {
      const challenge = await c.query<{ id: string }>(
        "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, bootstrap_id) VALUES ($1, 'enroll', $2, $3) RETURNING id",
        [targetId, randomBytes(32), authorizationId],
      );
      await c.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [challenge.rows[0]!.id]);
      await c.query("UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() WHERE id = $1", [authorizationId]);
    };

    /** Nada da operação ficou: passo, prova e evento como antes. */
    const expectUntouched = async (admin: ServiceAdmin, authorizationId: string, step: string) => {
      expect(await stepOf(admin)).toBe(step);
      expect(await proofsOf(h, admin.accountId)).toEqual([]);
      expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([]);
    };

    it("S1. administrador autorizado, nas duas origens: revoga com prova da SESSÃO e da AUTORIZAÇÃO, um evento automático; código reutilizado é recusado", async () => {
      const admin = await serviceAdmin(h);
      for (const [index, issuerId] of [null, admin.accountId].entries()) {
        const { authorizationId, targetId } = await openAuthorization(h.owner, issuerId);
        const code = await codeAt(admin, index);
        expect(await revoke(admin, authorizationId, { code })).toEqual({ ok: true });
        const linked = await h.owner.query(
          `SELECT b.revoked_by_account_id AS author, p.account_id, p.session_id, p.factor_id, p.target_id, p.totp_step::text AS step, p.id AS proof
             FROM iam.mfa_bootstrap_authorizations b JOIN iam.mfa_operation_proofs p ON p.id = b.revocation_proof_id WHERE b.id = $1`,
          [authorizationId],
        );
        expect(linked.rows).toEqual([
          {
            author: admin.accountId,
            account_id: admin.accountId,
            session_id: admin.sessionId,
            factor_id: admin.factorId,
            target_id: authorizationId,
            step: await stepOf(admin),
            proof: expect.any(String),
          },
        ]);
        expect(await revocationEventsOf(h.owner, authorizationId)).toEqual([
          { account_id: targetId, session_id: admin.sessionId, operation_proof_id: linked.rows[0]!.proof, event: "mfa_bootstrap_revoked" },
        ]);
        if (index === 1) {
          const other = await openAuthorization(h.owner);
          expect(await revoke(admin, other.authorizationId, { code })).toEqual({ ok: false, kind: "invalid", reason: "code_already_used" });
          expect(await isRevoked(other.authorizationId)).toBe(false);
        }
      }
    });

    it("S2. código errado: só a falha e mfa_failed são confirmadas", async () => {
      const admin = await serviceAdmin(h);
      const { authorizationId } = await openAuthorization(h.owner);
      const step = await stepOf(admin);
      const right = await codeAt(admin);
      expect(await revoke(admin, authorizationId, { code: right === "000000" ? "111111" : "000000" })).toEqual({ ok: false, kind: "invalid", reason: "invalid_code" });
      await expectUntouched(admin, authorizationId, step);
      expect(await failuresOf(admin)).toBe(1);
      expect(await isRevoked(authorizationId)).toBe(false);
    });

    it("S3. inexistente, consumida, expirada ou já revogada: recusada com o motivo, sem gastar o código, que ainda serve para uma aberta", async () => {
      const admin = await serviceAdmin(h);
      const step = await stepOf(admin);
      const consumed = await openAuthorization(h.owner);
      expect(await inTx(h.runtime, (c) => consumeAuthorization(c, consumed.authorizationId, consumed.targetId))).toEqual(OK);
      const revoked = await openAuthorization(h.owner);
      expect((await h.owner.query(REVOKE_BOOTSTRAP_SQL, [revoked.targetId, null])).rows).toEqual([{ revoked: 1 }]);
      const expired = (
        await h.owner.query<{ id: string }>(
          "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, created_at, expires_at) VALUES ($1, $2, now() - interval '2 hours', now() - interval '1 hour') RETURNING id",
          [await newAdmin(h.owner, "none"), randomBytes(32)],
        )
      ).rows[0]!.id;
      const code = await codeAt(admin);
      for (const [id, expected] of [
        [randomUUID(), { ok: false, kind: "not_found" }],
        [consumed.authorizationId, { ok: false, kind: "not_open", state: "consumed" }],
        [expired, { ok: false, kind: "not_open", state: "expired" }],
        [revoked.authorizationId, { ok: false, kind: "not_open", state: "revoked" }],
      ] as Array<[string, BootstrapRevocationResult]>) {
        expect(await revoke(admin, id, { code })).toEqual(expected);
        expect(await stepOf(admin)).toBe(step);
        expect(await proofsOf(h, admin.accountId)).toEqual([]);
      }
      expect(await failuresOf(admin)).toBe(0);
      const { authorizationId } = await openAuthorization(h.owner);
      expect(await revoke(admin, authorizationId, { code })).toEqual({ ok: true });
    });

    it("S4. autor: sem fator ativo, sem administração, ou sessão que não nasceu do login com MFA → recusado, sem resíduo", async () => {
      const { authorizationId } = await openAuthorization(h.owner);

      const demoted = await serviceAdmin(h);
      let step = await stepOf(demoted);
      await h.owner.query("UPDATE iam.platform_admins SET status = 'revoked', revoked_at = now() WHERE account_id = $1", [demoted.accountId]);
      expect(await revoke(demoted, authorizationId)).toEqual({ ok: false, kind: "not_allowed", reason: "author_not_authorized" });
      await expectUntouched(demoted, authorizationId, step);

      const disabled = await serviceAdmin(h);
      const ready = { ...(await inputFor(disabled)), authorizationId, code: await codeAt(disabled) };
      await h.owner.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [disabled.factorId]);
      expect(await serviceWith().revoke(ready)).toEqual({ ok: false, kind: "invalid", reason: "factor_unavailable" });

      const conventional = await serviceAdmin(h);
      const sessionId = await newSession(h.owner, conventional.accountId);
      const elevated = await inTx(h.runtime, async (c) =>
        insertMfaElevation(c as never, {
          sessionId,
          accountId: conventional.accountId,
          ttlMs: MFA_ELEVATION_TTL_MS,
          proof: { source: "totp", factorId: conventional.factorId, totpStep: Number(await recordStep(c, conventional.accountId)) },
        }),
      );
      expect(elevated).toEqual(OK);
      step = await stepOf(conventional);
      expect(await revoke({ ...conventional, sessionId }, authorizationId)).toEqual({ ok: false, kind: "mfa_login_required" });
      await expectUntouched(conventional, authorizationId, step);
    });

    it("S5. sessão revogada depois da conferência da requisição → 403 na transação, sem resíduo", async () => {
      const admin = await serviceAdmin(h);
      const { authorizationId } = await openAuthorization(h.owner);
      const ready = { ...(await inputFor(admin)), authorizationId, code: await codeAt(admin) };
      const step = await stepOf(admin);
      await h.runtime.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1", [admin.sessionId]);
      await expect(serviceWith().revoke(ready)).rejects.toMatchObject({ statusCode: 403, code: "MFA_ELEVATION_REQUIRED" });
      await expectUntouched(admin, authorizationId, step);
    });

    it("S6. falha depois da revogação e antes do COMMIT → rollback de tudo, e o mesmo código conclui depois", async () => {
      const admin = await serviceAdmin(h);
      const { authorizationId } = await openAuthorization(h.owner);
      const step = await stepOf(admin);
      const code = await codeAt(admin);
      const failing: Pick<Database, "query" | "transaction"> = {
        query: (text, values) => runtimeDb.query(text, values),
        transaction: (work) =>
          runtimeDb.transaction(async (tx) => {
            await work(tx);
            throw new Error("falha simulada antes do COMMIT");
          }),
      };
      await expect(revoke(admin, authorizationId, { code, service: serviceWith({ db: failing }) })).rejects.toThrow("falha simulada");
      await expectUntouched(admin, authorizationId, step);
      expect(await isRevoked(authorizationId)).toBe(false);
      expect(await revoke(admin, authorizationId, { code })).toEqual({ ok: true });
    });

    it("S7. prova gravada e revogação pulada: o banco recusa o COMMIT e o serviço devolve conflito na etapa commit", async () => {
      const admin = await serviceAdmin(h);
      const { authorizationId } = await openAuthorization(h.owner);
      const step = await stepOf(admin);
      const skipping: Pick<Database, "query" | "transaction"> = {
        query: (text, values) => runtimeDb.query(text, values),
        transaction: (work) =>
          runtimeDb.transaction((tx) =>
            work({
              query: ((text: string, values?: unknown[]) =>
                text === REVOKE_BOOTSTRAP_SQL ? Promise.resolve({ rows: [{ revoked: 1 }], rowCount: 1 }) : tx.query(text, values)) as DatabaseTransaction["query"],
            }),
          ),
      };
      expect(await revoke(admin, authorizationId, { service: serviceWith({ db: skipping }) })).toEqual({ ok: false, kind: "conflict", stage: "commit" });
      await expectUntouched(admin, authorizationId, step);
      expect(await isRevoked(authorizationId)).toBe(false);
    });

    it(
      "S8. dois administradores ao mesmo tempo: um revoga; o outro recebe 'já revogada' e não gasta o código; um evento",
      async () => {
        const a = await serviceAdmin(h);
        const b = await serviceAdmin(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const steps = [await stepOf(a), await stepOf(b)];
        const results = await Promise.all([revoke(a, authorizationId), revoke(b, authorizationId)]);
        expect(results.filter((result) => result.ok)).toHaveLength(1);
        const loser = results.findIndex((result) => !result.ok);
        expect(results[loser]).toEqual({ ok: false, kind: "not_open", state: "revoked" });
        expect(await stepOf([a, b][loser]!)).toBe(steps[loser]);
        expect([...(await proofsOf(h, a.accountId)), ...(await proofsOf(h, b.accountId))]).toHaveLength(1);
        expect(await revocationEventsOf(h.owner, authorizationId)).toHaveLength(1);
      },
      TIMEOUT_MS,
    );

    for (const end of ["COMMIT", "ROLLBACK"] as const) {
      it(
        `S9. autorização sendo CONSUMIDA por um cadastro (${end}): a revogação espera e ${end === "COMMIT" ? "encontra 'já usada'" : "então revoga"}`,
        async () => {
          const admin = await serviceAdmin(h);
          const { authorizationId, targetId } = await openAuthorization(h.owner);
          const step = await stepOf(admin);
          let pending: Promise<BootstrapRevocationResult> | undefined;
          try {
            await h.runtime.query("BEGIN");
            await consumeAuthorization(h.runtime, authorizationId, targetId);
            pending = revoke(admin, authorizationId);
            await waitUntilBlocking(h.runtime2, await pidOf(h.runtime));
            await h.runtime.query(end);
            const result = await pending;
            if (end === "COMMIT") {
              expect(result).toEqual({ ok: false, kind: "not_open", state: "consumed" });
              await expectUntouched(admin, authorizationId, step);
            } else {
              expect(result).toEqual({ ok: true });
              expect(await revocationEventsOf(h.owner, authorizationId)).toHaveLength(1);
            }
          } finally {
            await rollback(h.runtime);
            await pending?.catch(() => undefined);
          }
        },
        TIMEOUT_MS,
      );
    }

    it(
      "S10. B1: exclusão da conta ALVO em andamento → a revogação espera na conta, sem deadlock, e então não encontra a autorização",
      async () => {
        const admin = await serviceAdmin(h);
        const { authorizationId, targetId } = await openAuthorization(h.owner);
        const step = await stepOf(admin);
        let pending: Promise<BootstrapRevocationResult> | undefined;
        try {
          await h.owner.query("BEGIN");
          // Só a CONTA travada (como no início do DELETE): a cascata ainda vai precisar da autorização.
          await h.owner.query("SELECT 1 FROM iam.accounts WHERE id = $1 FOR UPDATE", [targetId]);
          const holder = await pidOf(h.owner);
          const ready = serviceWith().revoke({ ...(await inputFor(admin)), authorizationId, code: await codeAt(admin) });
          pending = ready;
          await waitUntilBlocking(h.runtime2, holder);
          await deleteAccount(h.owner, targetId);
          await h.owner.query("COMMIT");
          expect(await pending).toEqual({ ok: false, kind: "not_found" });
        } finally {
          await rollback(h.owner);
          await pending?.catch(() => undefined);
        }
        await expectUntouched(admin, authorizationId, step);
      },
      TIMEOUT_MS,
    );

    it(
      "S11. B1: revogação em andamento → a exclusão da conta alvo espera, e as duas concluem; o evento fica",
      async () => {
        const admin = await serviceAdmin(h);
        const { authorizationId, targetId } = await openAuthorization(h.owner);
        let reached!: () => void;
        let release!: () => void;
        const paused = new Promise<void>((resolve) => (reached = resolve));
        const opened = new Promise<void>((resolve) => (release = resolve));
        // Pausa depois das travas das contas, do fator e da sessão, e antes de tocar na autorização.
        const repository: MfaRepository = {
          ...sqlMfaRepository,
          recordTotpStep: async (tx, input) => {
            reached();
            await opened;
            return sqlMfaRepository.recordTotpStep(tx, input);
          },
        };
        const pending = revoke(admin, authorizationId, { service: serviceWith({ repository }) });
        let deleting: Promise<Outcome> | undefined;
        try {
          await Promise.race([paused, pending.then((result) => Promise.reject(new Error(`A revogação terminou antes da pausa: ${JSON.stringify(result)}`)))]);
          await h.owner.query("DELETE FROM iam.platform_admins WHERE account_id = $1", [targetId]);
          const waiter = await pidOf(h.owner);
          deleting = attempt(h.owner.query("DELETE FROM iam.accounts WHERE id = $1", [targetId]));
          const deadline = Date.now() + 8_000;
          while ((await h.runtime2.query<{ n: number }>("SELECT cardinality(pg_blocking_pids($1)) AS n", [waiter])).rows[0]!.n === 0) {
            if (Date.now() > deadline) throw new Error("A exclusão não esperou a revogação: a corrida não foi exercitada.");
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
        } finally {
          release();
          await pending.catch(() => undefined);
          await deleting;
        }
        expect(await pending).toEqual({ ok: true });
        expect(await deleting).toEqual(OK);
        expect((await revocationEventsOf(h.owner, authorizationId)).map((event) => [event.account_id, event.session_id])).toEqual([[null, admin.sessionId]]);
      },
      TIMEOUT_MS,
    );

    it(
      "S12. B1 no procedimento administrativo: com a conta alvo travada por uma exclusão, a revogação do dono espera nela e não revoga nada",
      async () => {
        const admin = await serviceAdmin(h);
        const { targetId } = await openAuthorization(h.owner);
        let pending: Promise<number> | undefined;
        try {
          await h.owner.query("BEGIN");
          await h.owner.query("SELECT 1 FROM iam.accounts WHERE id = $1 FOR UPDATE", [targetId]);
          pending = revokeMfaBootstrapAuthorization({ db: ownerDb, accountId: targetId, revokedByAccountId: admin.accountId });
          await waitUntilBlocking(h.runtime2, await pidOf(h.owner));
          await deleteAccount(h.owner, targetId);
          await h.owner.query("COMMIT");
          expect(await pending).toBe(0);
        } finally {
          await rollback(h.owner);
          await pending?.catch(() => undefined);
        }
      },
      TIMEOUT_MS,
    );

    it("S13. listagem com o papel de execução: só as abertas, com o e-mail do alvo", async () => {
      const open = await openAuthorization(h.owner);
      const revoked = await openAuthorization(h.owner);
      await h.owner.query(REVOKE_BOOTSTRAP_SQL, [revoked.targetId, null]);
      const consumed = await openAuthorization(h.owner);
      expect(await inTx(h.runtime, (c) => consumeAuthorization(c, consumed.authorizationId, consumed.targetId))).toEqual(OK);
      const { authorizations } = await serviceWith().listOpen();
      const email = (await h.owner.query<{ email: string }>("SELECT email FROM iam.accounts WHERE id = $1", [open.targetId])).rows[0]!.email;
      expect(authorizations.find((item) => item.id === open.authorizationId)).toEqual({
        id: open.authorizationId,
        accountEmail: email,
        createdAt: expect.any(Date),
        expiresAt: expect.any(Date),
      });
      const ids = authorizations.map((item) => item.id);
      for (const closed of [revoked, consumed]) expect(ids).not.toContain(closed.authorizationId);
    });

    it(
      "S14. pela API inteira (cookie, identidade, N4 e papel de execução): lista, revoga (204) e repete (409); conta sem administração → 401",
      async () => {
        const admin = await serviceAdmin(h);
        const { authorizationId } = await openAuthorization(h.owner);
        const config = { ...loadConfig({ ...ENV, DATABASE_URL: h.temp.url, DATABASE_TLS: "disable" }), mfa: KEYS };
        // O pool é deste bloco: fechar a aplicação não o fecha.
        const app = await buildApp({ config, database: { ...runtimeDb, close: async () => undefined }, logDestination: { write: () => undefined } });
        closing.push(() => app.close());
        const headers = { cookie: `torres_vistoria_sid=${admin.token}`, origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
        const post = (code: string) => app.inject({ method: "POST", url: `${BOOTSTRAP_AUTHORIZATIONS_URL}/${authorizationId}/revoke`, headers, payload: { code } });
        const list = () => app.inject({ method: "GET", url: BOOTSTRAP_AUTHORIZATIONS_URL, headers: { cookie: headers.cookie } });

        const before = await list();
        expect(before.statusCode).toBe(200);
        expect((before.json() as { authorizations: Array<{ id: string }> }).authorizations.map((item) => item.id)).toContain(authorizationId);
        expect((await post(await codeAt(admin))).statusCode).toBe(204);
        const again = await post(await codeAt(admin, 1));
        expect([again.statusCode, again.json().error.code]).toEqual([409, "BOOTSTRAP_AUTHORIZATION_REVOKED"]);
        expect((await list()).body).not.toContain(authorizationId);
        expect(await revocationEventsOf(h.owner, authorizationId)).toHaveLength(1);

        await h.owner.query("UPDATE iam.platform_admins SET status = 'revoked', revoked_at = now() WHERE account_id = $1", [admin.accountId]);
        expect([(await list()).statusCode, (await post(await codeAt(admin, 1))).statusCode]).toEqual([401, 401]);
      },
      TIMEOUT_MS,
    );
  });
}
