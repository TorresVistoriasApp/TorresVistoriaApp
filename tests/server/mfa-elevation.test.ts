import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { loadConfig, type MfaConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { DatabaseQueryError } from "../../server/src/infra/database/postgres.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { CREATE_LOGIN_SESSION_SQL, FIND_LOGIN_ACCOUNT_BY_ID_SQL } from "../../server/src/modules/auth/login/login-repository.ts";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import {
  FIND_LOGIN_CHALLENGE_SQL,
  INCREMENT_CHALLENGE_ATTEMPT_SQL,
  LOCK_LOGIN_CHALLENGE_SQL,
} from "../../server/src/modules/auth/mfa/mfa-challenge-repository.ts";
import { createMfaElevationService } from "../../server/src/modules/auth/mfa/mfa-elevation-service.ts";
import { createMfaLoginService } from "../../server/src/modules/auth/mfa/mfa-login-service.ts";
import { createMfaService } from "../../server/src/modules/auth/mfa/mfa-service.ts";
import { mfaSubjectOf } from "../../server/src/modules/auth/mfa/mfa-subject.ts";
import { totpAt } from "../../server/src/modules/auth/mfa/totp.ts";
import type { AuthenticatedPrincipal } from "../../server/src/modules/auth/principal/load-principal.ts";
import { INSERT_MFA_ELEVATION_SQL, MFA_ELEVATION_TTL_MS } from "../../server/src/modules/auth/session/session-elevation-repository.ts";
import type { SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { generateSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import { createMemoryMfa, type MemoryMfa } from "./support/memory-mfa.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";

/**
 * P1.5.2.5.3 — elevação MFA nos serviços, sem banco real (banco do MFA em memória + respostas do teste ao SQL
 * de desafio, sessão e elevação):
 * - bloco A: o login com MFA cria a elevação inicial (`source = 'login'`) com a MESMA prova gravada na sessão,
 *   na mesma transação; falha na elevação desfaz tudo (código, passo, eventos);
 * - bloco B: elevação posterior por TOTP ou código de recuperação; reuso recusado; sessão inativa desfaz tudo;
 *   nenhuma resposta ou log contém código.
 * Os gatilhos reais (igualdade da prova, sessão ativa, UNIQUE, concorrência) estão em
 * session-elevation.integration.test.ts.
 */

const KEYS = (): MfaConfig => ({ encryptionKeys: fakeMfaKeyRing(1, [1, 11]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 21]) });
const ATTEMPT_KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-p15253-elevacao-0001")));
const IP = "192.0.2.44";
const STEP_MS = 30_000;
const SESSION_CONFIG = loadConfig({ NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: "http://localhost:3000", AUTH_CONSULTA_ORIGINS: "http://localhost:3001" }).session;
const LIMITS = { accountMax: 5, ipMax: 1000, windowMs: 15 * 60_000 };

interface SqlLog {
  text: string;
  values: unknown[];
  inTransaction: boolean;
}

/** Conta com fator ATIVO (cadastro pelo serviço real sobre o banco em memória). */
async function enrolledAccount() {
  const memory = createMemoryMfa();
  const accountId = memory.addAccount({ email: "ana@exemplo.test" });
  const sessionId = memory.addSession(accountId);
  const principal: AuthenticatedPrincipal = {
    type: "TENANT_MEMBER",
    accountId,
    sessionId,
    tenantId: randomUUID(),
    membershipId: randomUUID(),
    role: "SUPER_ADMIN",
  };
  const subject = mfaSubjectOf({ auth: { product: "vistoria", session: null, principal, recentMfa: null } } as unknown as FastifyRequest);
  const mfa = createMfaService({ db: memory.db, repository: memory.repository, keys: KEYS(), attemptKeys: ATTEMPT_KEYS });
  const started = await mfa.startEnrollment(subject, { ip: IP });
  const secret = decodeBase32(started.manualEntryKey.reveal());
  const confirmed = await mfa.confirmEnrollment(subject, { ip: IP, code: totpAt(secret, memory.clock.now()) });
  memory.state.events.length = 0; // só os eventos do teste
  return { memory, accountId, sessionId, secret, codes: [...confirmed.recoveryCodes.reveal()] };
}

function nextCode(memory: MemoryMfa, secret: Buffer): string {
  memory.clock.advance(STEP_MS);
  return totpAt(secret, memory.clock.now());
}

const factorOf = (memory: MemoryMfa, accountId: string) => memory.factorsOf(accountId).find((factor) => factor.status === "active")!;

// ---------------------------------------------------------------------------
// Bloco A — login com MFA
// ---------------------------------------------------------------------------

function loginHarness(context: Awaited<ReturnType<typeof enrolledAccount>>, options: { elevationError?: string; sessionCreated?: boolean } = {}) {
  const { memory, accountId } = context;
  const challenge = { id: randomUUID(), account_id: accountId, attempt_count: 0, usable: true };
  const log: SqlLog[] = [];
  memory.setSqlHandler((text, values, inTransaction) => {
    log.push({ text, values, inTransaction });
    if (text === FIND_LOGIN_CHALLENGE_SQL || text === LOCK_LOGIN_CHALLENGE_SQL) return { rows: [challenge] };
    if (text === INCREMENT_CHALLENGE_ATTEMPT_SQL) return { rows: [{ attempt_count: 1 }] };
    if (text === FIND_LOGIN_ACCOUNT_BY_ID_SQL) {
      return {
        rows: [
          {
            id: accountId,
            password_hash: null,
            password_algo: null,
            account_status: "active",
            locked: false,
            platform_admin_status: null,
            has_active_membership: true,
            eligible_tenants: [{ tenantId: randomUUID(), role: "SUPER_ADMIN", usable: true }],
            mfa_active: true,
          },
        ],
      };
    }
    if (text === CREATE_LOGIN_SESSION_SQL) {
      if (options.sessionCreated === false) return { rows: [] };
      const now = new Date(memory.clock.now());
      return {
        rows: [
          {
            id: "00000000-0000-4000-8000-00000000c0de",
            account_id: values[0],
            family_id: randomUUID(),
            principal_type: values[2],
            active_tenant_id: values[3],
            mfa_verified_at: now,
            created_at: now,
            last_seen_at: now,
            idle_expires_at: new Date(now.getTime() + 60_000),
            absolute_expires_at: new Date(now.getTime() + 120_000),
            revoked_at: null,
            revoked_reason: null,
            previous_revoked: 0,
            audit_count: 1,
          },
        ],
      };
    }
    if (text === INSERT_MFA_ELEVATION_SQL) {
      if (options.elevationError) throw new DatabaseQueryError(options.elevationError);
      return { rows: [{ id: randomUUID(), created_at: new Date(memory.clock.now()), expires_at: new Date(memory.clock.now() + MFA_ELEVATION_TTL_MS) }] };
    }
    throw new Error(`SQL inesperado: ${text.slice(0, 50)}`);
  });
  const logs: Array<Record<string, unknown>> = [];
  const service = createMfaLoginService({
    db: memory.db,
    keys: KEYS(),
    attemptKeys: ATTEMPT_KEYS,
    sessionConfig: SESSION_CONFIG,
    repository: memory.repository,
    limits: LIMITS,
    logger: { warn: (object) => logs.push(object) },
  });
  const verify = (proof: { type: "totp" | "recovery_code"; code: string }) =>
    service.verify({ product: "vistoria", token: generateSessionToken().reveal(), proof, ip: IP, previousToken: null });
  const texts = () => log.filter((entry) => entry.inTransaction).map((entry) => entry.text);
  return { verify, log, texts, challenge, logs };
}

describe("bloco A — elevação inicial no login com MFA", () => {
  it("TOTP: sessão + elevação 'login' com a MESMA prova (desafio, fator, passo), 10 min, na mesma transação; eventos na ordem", async () => {
    const context = await enrolledAccount();
    const harness = loginHarness(context);
    const result = await harness.verify({ type: "totp", code: nextCode(context.memory, context.secret) });
    expect(result.ok).toBe(true);

    const session = harness.log.find((entry) => entry.text === CREATE_LOGIN_SESSION_SQL)!;
    const elevation = harness.log.find((entry) => entry.text === INSERT_MFA_ELEVATION_SQL)!;
    const factor = factorOf(context.memory, context.accountId);
    const [challengeId, factorId, step, codeId] = session.values.slice(10, 14);
    expect([challengeId, factorId, step, codeId]).toEqual([harness.challenge.id, factor.id, factor.lastUsedStep, null]);
    expect(elevation.values).toEqual(["00000000-0000-4000-8000-00000000c0de", context.accountId, "login", MFA_ELEVATION_TTL_MS, factorId, step, null, challengeId]);
    // Mesma transação, sessão ANTES da elevação.
    expect(session.inTransaction && elevation.inTransaction).toBe(true);
    expect(harness.texts().indexOf(INSERT_MFA_ELEVATION_SQL)).toBeGreaterThan(harness.texts().indexOf(CREATE_LOGIN_SESSION_SQL));
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_verified", "mfa_elevated"]);
    expect(context.memory.state.events.every((event) => event.sessionId === "00000000-0000-4000-8000-00000000c0de")).toBe(true);
  });

  it("código de recuperação: elevação 'login' com o MESMO código gravado na sessão; código consumido; eventos", async () => {
    const context = await enrolledAccount();
    const harness = loginHarness(context);
    const result = await harness.verify({ type: "recovery_code", code: context.codes[0]! });
    expect(result.ok).toBe(true);
    const session = harness.log.find((entry) => entry.text === CREATE_LOGIN_SESSION_SQL)!;
    const elevation = harness.log.find((entry) => entry.text === INSERT_MFA_ELEVATION_SQL)!;
    const used = context.memory.codesOf(context.accountId).filter((code) => code.usedAt !== null);
    expect(used).toHaveLength(1);
    expect(session.values.slice(12, 14)).toEqual([null, used[0]!.id]);
    expect(elevation.values.slice(2, 8)).toEqual(["login", MFA_ELEVATION_TTL_MS, used[0]!.factorId, null, used[0]!.id, harness.challenge.id]);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_recovery_used", "mfa_elevated"]);
  });

  it("falha ao criar a ELEVAÇÃO (prova divergente no banco, 23514) → rollback completo: código não gasto, passo não gravado, nenhum evento", async () => {
    const context = await enrolledAccount();
    const stepBefore = factorOf(context.memory, context.accountId).lastUsedStep;
    const harness = loginHarness(context, { elevationError: "23514" });
    await expect(harness.verify({ type: "totp", code: nextCode(context.memory, context.secret) })).rejects.toBeInstanceOf(DatabaseQueryError);
    expect(factorOf(context.memory, context.accountId).lastUsedStep).toBe(stepBefore);
    expect(context.memory.eventsOf(context.accountId)).toEqual([]);
    expect(context.memory.stats.rolledBack).toBeGreaterThan(0);

    const recovery = loginHarness(context, { elevationError: "23505" });
    await expect(recovery.verify({ type: "recovery_code", code: context.codes[1]! })).rejects.toBeInstanceOf(DatabaseQueryError);
    expect(context.memory.codesOf(context.accountId).filter((code) => code.usedAt !== null)).toEqual([]);
    expect(context.memory.eventsOf(context.accountId)).toEqual([]);
  });

  it("falha ao criar a SESSÃO → nenhuma elevação tentada; rollback (código intacto), resposta genérica", async () => {
    const context = await enrolledAccount();
    const harness = loginHarness(context, { sessionCreated: false });
    const result = await harness.verify({ type: "recovery_code", code: context.codes[2]! });
    expect(result).toMatchObject({ ok: false, kind: "invalid", reason: "account_not_eligible" });
    expect(harness.texts()).not.toContain(INSERT_MFA_ELEVATION_SQL);
    expect(context.memory.codesOf(context.accountId).filter((code) => code.usedAt !== null)).toEqual([]);
    expect(context.memory.eventsOf(context.accountId)).toEqual([]);
  });

  it("código inválido → nenhuma sessão nem elevação; só a falha é registrada", async () => {
    const context = await enrolledAccount();
    const harness = loginHarness(context);
    const result = await harness.verify({ type: "totp", code: "000000" === nextCode(context.memory, context.secret) ? "111111" : "000000" });
    expect(result).toMatchObject({ ok: false, kind: "invalid", reason: "invalid_code" });
    expect(harness.texts()).not.toContain(CREATE_LOGIN_SESSION_SQL);
    expect(harness.texts()).not.toContain(INSERT_MFA_ELEVATION_SQL);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_failed"]);
  });
});

// ---------------------------------------------------------------------------
// Bloco B — elevação posterior
// ---------------------------------------------------------------------------

function elevationHarness(context: Awaited<ReturnType<typeof enrolledAccount>>, options: { insertError?: string } = {}) {
  const { memory } = context;
  const log: SqlLog[] = [];
  memory.setSqlHandler((text, values, inTransaction) => {
    log.push({ text, values, inTransaction });
    if (text === INSERT_MFA_ELEVATION_SQL) {
      if (options.insertError) throw new DatabaseQueryError(options.insertError);
      return { rows: [{ id: randomUUID(), created_at: new Date(memory.clock.now()), expires_at: new Date(memory.clock.now() + MFA_ELEVATION_TTL_MS) }] };
    }
    throw new Error(`SQL inesperado: ${text.slice(0, 50)}`);
  });
  const logs: Array<Record<string, unknown>> = [];
  const service = createMfaElevationService({
    db: memory.db,
    keys: KEYS(),
    attemptKeys: ATTEMPT_KEYS,
    repository: memory.repository,
    limits: LIMITS,
    logger: { warn: (object) => logs.push(object) },
  });
  const session = { sessionId: context.sessionId, accountId: context.accountId, product: "vistoria" } as SessionPrincipal;
  const elevate = (proof: { type: "totp" | "recovery_code"; code: string }, target: SessionPrincipal = session) =>
    service.elevate(target, { proof, ip: IP });
  const inserts = () => log.filter((entry) => entry.text === INSERT_MFA_ELEVATION_SQL);
  return { elevate, log, inserts, logs, session };
}

describe("bloco B — elevação posterior (sessão atual)", () => {
  it("TOTP: grava o passo e a elevação 'totp' DESTA sessão e conta (10 min); evento mfa_elevated", async () => {
    const context = await enrolledAccount();
    const harness = elevationHarness(context);
    const code = nextCode(context.memory, context.secret);
    const result = await harness.elevate({ type: "totp", code });
    expect(result).toMatchObject({ ok: true, method: "totp", recoveryCodesRemaining: null });
    const factor = factorOf(context.memory, context.accountId);
    expect(harness.inserts().map((entry) => entry.values)).toEqual([
      [context.sessionId, context.accountId, "totp", MFA_ELEVATION_TTL_MS, factor.id, factor.lastUsedStep, null, null],
    ]);
    expect(harness.inserts()[0]!.inTransaction).toBe(true);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_elevated"]);
    expect(context.memory.state.events[0]!.sessionId).toBe(context.sessionId);
    expect(JSON.stringify(result) + JSON.stringify(harness.logs)).not.toContain(code);
  });

  it("código de recuperação: consumido, elevação 'recovery_code' com o id do código; eventos mfa_recovery_used e mfa_elevated", async () => {
    const context = await enrolledAccount();
    const harness = elevationHarness(context);
    const result = await harness.elevate({ type: "recovery_code", code: context.codes[0]! });
    expect(result).toMatchObject({ ok: true, method: "recovery_code", recoveryCodesRemaining: 9 });
    const used = context.memory.codesOf(context.accountId).filter((code) => code.usedAt !== null);
    expect(used).toHaveLength(1);
    expect(harness.inserts()[0]!.values.slice(2, 8)).toEqual(["recovery_code", MFA_ELEVATION_TTL_MS, used[0]!.factorId, null, used[0]!.id, null]);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_recovery_used", "mfa_elevated"]);
  });

  it("prova repetida: o mesmo TOTP e o mesmo código de recuperação não elevam de novo (falha contada, nenhuma elevação)", async () => {
    const context = await enrolledAccount();
    const harness = elevationHarness(context);
    const code = nextCode(context.memory, context.secret);
    expect((await harness.elevate({ type: "totp", code })).ok).toBe(true);
    expect(await harness.elevate({ type: "totp", code })).toMatchObject({ ok: false, kind: "invalid", reason: "code_already_used" });
    expect((await harness.elevate({ type: "recovery_code", code: context.codes[0]! })).ok).toBe(true);
    expect(await harness.elevate({ type: "recovery_code", code: context.codes[0]! })).toMatchObject({ ok: false, kind: "invalid", reason: "code_already_used" });
    expect(harness.inserts()).toHaveLength(2);
    expect(context.memory.eventsOf(context.accountId)).toEqual(["mfa_elevated", "mfa_failed", "mfa_recovery_used", "mfa_elevated", "mfa_failed"]);
  });

  it("código errado repetido → bloqueio progressivo (rate_limited) sem verificar mais nada", async () => {
    const context = await enrolledAccount();
    const harness = elevationHarness(context);
    for (let attempt = 0; attempt < LIMITS.accountMax; attempt++) {
      expect(await harness.elevate({ type: "totp", code: "12345" })).toMatchObject({ ok: false, kind: "invalid", reason: "invalid_code" });
    }
    expect(await harness.elevate({ type: "totp", code: nextCode(context.memory, context.secret) })).toMatchObject({ ok: false, kind: "rate_limited", scope: "mfa_account" });
    expect(harness.inserts()).toEqual([]);
  });

  it("sessão revogada/expirada no meio (guarda do banco, 23514) → session_inactive e ROLLBACK: código de recuperação não é gasto", async () => {
    const context = await enrolledAccount();
    const harness = elevationHarness(context, { insertError: "23514" });
    expect(await harness.elevate({ type: "recovery_code", code: context.codes[0]! })).toEqual({ ok: false, kind: "session_inactive" });
    expect(context.memory.codesOf(context.accountId).filter((code) => code.usedAt !== null)).toEqual([]);
    expect(context.memory.eventsOf(context.accountId)).toEqual([]);
  });

  it("prova já usada por outra elevação (UNIQUE, 23505) → inválido e rollback (passo não avança)", async () => {
    const context = await enrolledAccount();
    const stepBefore = factorOf(context.memory, context.accountId).lastUsedStep;
    const harness = elevationHarness(context, { insertError: "23505" });
    expect(await harness.elevate({ type: "totp", code: nextCode(context.memory, context.secret) })).toMatchObject({
      ok: false,
      kind: "invalid",
      reason: "code_already_used",
    });
    expect(factorOf(context.memory, context.accountId).lastUsedStep).toBe(stepBefore);
  });

  it("conta sem fator ativo (outra conta, sessão de outra conta) → inválido genérico; nada gravado", async () => {
    const context = await enrolledAccount();
    const harness = elevationHarness(context);
    const stranger = context.memory.addAccount();
    const strangerSession = context.memory.addSession(stranger);
    const result = await harness.elevate(
      { type: "totp", code: nextCode(context.memory, context.secret) },
      { sessionId: strangerSession, accountId: stranger, product: "vistoria" } as SessionPrincipal,
    );
    expect(result).toEqual({ ok: false, kind: "invalid", reason: "factor_unavailable" });
    expect(harness.inserts()).toEqual([]);
    // O código da conta A não elevou a conta B, nem a sessão de A.
    expect(context.memory.eventsOf(context.accountId)).toEqual([]);
  });

  it("sem chaves do MFA → unavailable, nada lido", async () => {
    const context = await enrolledAccount();
    const service = createMfaElevationService({ db: context.memory.db, keys: { encryptionKeys: null, recoveryHmacKeys: null } as never, attemptKeys: ATTEMPT_KEYS, repository: context.memory.repository });
    const calls = context.memory.calls.length;
    expect(await service.elevate({ sessionId: context.sessionId, accountId: context.accountId, product: "vistoria" } as SessionPrincipal, { proof: { type: "totp", code: "123456" }, ip: IP })).toEqual({
      ok: false,
      kind: "unavailable",
      reason: "keys_unavailable",
    });
    expect(context.memory.calls.length).toBe(calls);
  });

  it("prova ausente ou de tipo desconhecido → TypeError (erro de programação)", async () => {
    const context = await enrolledAccount();
    const harness = elevationHarness(context);
    await expect(harness.elevate({ type: "sms", code: "1" } as never)).rejects.toThrow(TypeError);
  });
});
