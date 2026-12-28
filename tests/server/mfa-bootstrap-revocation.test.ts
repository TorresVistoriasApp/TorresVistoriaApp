import { randomUUID } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type MfaConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { DatabaseQueryError } from "../../server/src/infra/database/postgres.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import {
  FIND_BOOTSTRAP_TARGET_SQL,
  INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL,
  LIST_OPEN_BOOTSTRAP_SQL,
  listOpenBootstrapAuthorizations,
  LOCK_BOOTSTRAP_AUTHORIZATION_SQL,
  LOCK_REVOCATION_ACCOUNTS_SQL,
  OPEN_BOOTSTRAP_LIST_LIMIT,
  SESSION_BORN_WITH_MFA_SQL,
} from "../../server/src/modules/auth/mfa/mfa-bootstrap-revocation-repository.ts";
import {
  createBootstrapRevocationService,
  type BootstrapRevocationResult,
  type BootstrapRevocationService,
} from "../../server/src/modules/auth/mfa/mfa-bootstrap-revocation-service.ts";
import { BOOTSTRAP_AUTHORIZATIONS_URL, BOOTSTRAP_REVOCATION_LIMITS } from "../../server/src/modules/auth/mfa/mfa-bootstrap.routes.ts";
import { BOOTSTRAP_ISSUER_SQL, REVOKE_BOOTSTRAP_SQL } from "../../server/src/modules/auth/mfa/mfa-bootstrap.ts";
import { HAS_ACTIVE_FACTOR_SQL } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import { createMfaService } from "../../server/src/modules/auth/mfa/mfa-service.ts";
import { mfaSubjectOf, type MfaSubject } from "../../server/src/modules/auth/mfa/mfa-subject.ts";
import { totpAt } from "../../server/src/modules/auth/mfa/totp.ts";
import type { AuthenticatedPrincipal, PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import { authorizeRecentMfa, type RecentMfaGrant } from "../../server/src/modules/auth/session/recent-mfa.ts";
import { LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, RECHECK_LOCKED_MFA_ELEVATION_SQL, type RecentMfaState } from "../../server/src/modules/auth/session/session-elevation-repository.ts";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";
import { createMemoryMfa } from "./support/memory-mfa.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";

/**
 * P1.5.2.5.6 — revogação N5 de autorização de bootstrap, sem banco real:
 * - serviço: ordem das travas, TOTP conferido ANTES de revelar o estado da autorização, rollback completo em toda
 *   recusa posterior, classificação dos erros do banco por etapa (B2), sujeito e direito N4 nominais;
 * - rotas: só PLATFORM_ADMIN, N4 exigido, contratos, respostas genéricas e nada sensível na resposta ou no log.
 * A semântica real (gatilhos, travas, concorrência, evento automático) está em bootstrap-revocation-service-cases.ts,
 * no PostgreSQL.
 */

const KEYS = (): MfaConfig => ({ encryptionKeys: fakeMfaKeyRing(1, [1, 11]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 21]) });
const ATTEMPT_KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-p15256-bootstrap-001")));
const LIMITS = { accountMax: 5, ipMax: 1000, windowMs: 15 * 60_000 };
const IP = "192.0.2.56";
const STEP_MS = 30_000;
const TARGET = "00000000-0000-4000-8000-0000000000d1";
const AUTHORIZATION = "00000000-0000-4000-8000-0000000000f1";
const FUTURE = new Date(Date.now() + 5 * 60_000);

const requestOf = (accountId: string, sessionId: string) =>
  ({ auth: { product: "vistoria", session: null, principal: { type: "PLATFORM_ADMIN", accountId, sessionId } satisfies AuthenticatedPrincipal, recentMfa: null } }) as unknown as FastifyRequest;

const grantFor = async (accountId: string, sessionId: string, state: RecentMfaState = { factorActive: true, elevatedUntil: FUTURE }) =>
  (await authorizeRecentMfa({ service: { readState: async () => state }, environment: "test", session: { sessionId, accountId } })).grant!;

interface Answers {
  target?: string | null;
  /** Autorização lida com a trava; `null` = não existe. */
  authorization?: { account_id: string; state: string } | null;
  sessionActive?: boolean;
  elevated?: boolean;
  bornWithMfa?: boolean;
  authorized?: boolean;
  revoked?: number;
  /** SQLSTATE lançado pela instrução. */
  fail?: { sql: string; state: string };
}

/** Administrador com fator ATIVO (cadastro pelo serviço real sobre o banco em memória). */
async function admin(answers: Answers = {}) {
  const memory = createMemoryMfa();
  const accountId = memory.addAccount({ email: "admin@exemplo.test" });
  const sessionId = memory.addSession(accountId);
  const subject = mfaSubjectOf(requestOf(accountId, sessionId));
  const mfa = createMfaService({ db: memory.db, repository: memory.repository, keys: KEYS(), attemptKeys: ATTEMPT_KEYS });
  const started = await mfa.startEnrollment(subject, { ip: IP });
  const secret = decodeBase32(started.manualEntryKey.reveal());
  const confirmed = await mfa.confirmEnrollment(subject, { ip: IP, code: totpAt(secret, memory.clock.now()) });
  memory.state.events.length = 0;
  memory.calls.length = 0;

  const log: Array<{ text: string; values: unknown[]; tx: boolean }> = [];
  memory.setSqlHandler((text, values, tx) => {
    log.push({ text, values, tx });
    if (answers.fail?.sql === text) throw new DatabaseQueryError(answers.fail.state);
    if (text === FIND_BOOTSTRAP_TARGET_SQL) return { rows: answers.target === null ? [] : [{ account_id: answers.target ?? TARGET }] };
    if (text === LOCK_REVOCATION_ACCOUNTS_SQL) return { rows: [] };
    if (text === LOCK_ACTIVE_SESSION_SQL) return { rows: answers.sessionActive === false ? [] : [{ id: sessionId }] };
    if (text === LOCK_RECENT_MFA_ELEVATION_SQL) return { rows: answers.elevated === false ? [] : [{ id: "e1", expires_at: FUTURE }] };
    if (text === RECHECK_LOCKED_MFA_ELEVATION_SQL) return { rows: [{ id: "e1" }] };
    if (text === HAS_ACTIVE_FACTOR_SQL) return { rows: [{ has_active: true }] };
    if (text === SESSION_BORN_WITH_MFA_SQL) return { rows: [{ born_with_mfa: answers.bornWithMfa ?? true }] };
    if (text === BOOTSTRAP_ISSUER_SQL) return { rows: [{ authorized: answers.authorized ?? true }] };
    if (text === LOCK_BOOTSTRAP_AUTHORIZATION_SQL) return { rows: answers.authorization === null ? [] : [answers.authorization ?? { account_id: TARGET, state: "open" }] };
    if (text === INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL) return { rows: [{ id: randomUUID() }] };
    if (text === REVOKE_BOOTSTRAP_SQL) return { rows: [{ revoked: answers.revoked ?? 1 }] };
    throw new Error(`SQL inesperado: ${text.slice(0, 50)}`);
  });

  const logs: Array<Record<string, unknown>> = [];
  const create = (overrides: Partial<Parameters<typeof createBootstrapRevocationService>[0]> = {}) =>
    createBootstrapRevocationService({
      db: memory.db,
      keys: KEYS(),
      attemptKeys: ATTEMPT_KEYS,
      repository: memory.repository,
      limits: LIMITS,
      logger: { warn: (object) => logs.push(object) },
      ...overrides,
    });
  const recentMfa = await grantFor(accountId, sessionId);
  const nextCode = () => {
    memory.clock.advance(STEP_MS);
    return totpAt(secret, memory.clock.now());
  };
  const revoke = (code: string, service = create()) => service.revoke({ subject, recentMfa, authorizationId: AUTHORIZATION, code, ip: IP });
  const step = () => memory.factorsOf(accountId).find((factor) => factor.status === "active")?.lastUsedStep ?? null;
  return {
    memory,
    accountId,
    sessionId,
    subject,
    recentMfa,
    recoveryCode: confirmed.recoveryCodes.reveal()[0]!,
    nextCode,
    revoke,
    create,
    step,
    log,
    logs,
    texts: () => log.map((entry) => entry.text),
  };
}

const wrongCode = (right: string) => (right === "000000" ? "111111" : "000000");

describe("serviço: operação N5", () => {
  it("código válido: passo, prova e revogação numa transação, com conta e sessão do SUJEITO; travas na ordem; nenhum evento gravado pela API", async () => {
    const a = await admin();
    const before = a.step();
    const committed = a.memory.stats.committed;
    expect(await a.revoke(a.nextCode())).toEqual({ ok: true });
    expect(a.memory.stats.committed).toBe(committed + 1);
    expect(a.step()).toBeGreaterThan(before!);

    expect(a.texts()).toEqual([
      FIND_BOOTSTRAP_TARGET_SQL,
      LOCK_REVOCATION_ACCOUNTS_SQL,
      LOCK_ACTIVE_SESSION_SQL,
      LOCK_RECENT_MFA_ELEVATION_SQL,
      RECHECK_LOCKED_MFA_ELEVATION_SQL,
      SESSION_BORN_WITH_MFA_SQL,
      BOOTSTRAP_ISSUER_SQL,
      LOCK_BOOTSTRAP_AUTHORIZATION_SQL,
      INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL,
      REVOKE_BOOTSTRAP_SQL,
    ]);
    expect(a.log.every((entry) => entry.tx)).toBe(true);
    const valuesOf = (sql: string) => a.log.find((entry) => entry.text === sql)!.values;
    const factor = a.memory.factorsOf(a.accountId).find((item) => item.status === "active")!;
    expect(valuesOf(LOCK_REVOCATION_ACCOUNTS_SQL)).toEqual([[a.accountId, TARGET]]);
    expect(valuesOf(INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL)).toEqual([a.accountId, a.sessionId, factor.id, a.step(), AUTHORIZATION]);
    expect(valuesOf(REVOKE_BOOTSTRAP_SQL)).toEqual([TARGET, a.accountId]);
    expect(a.memory.eventsOf(a.accountId)).toEqual([]); // mfa_bootstrap_revoked é do gatilho
  });

  it("contas travadas ANTES do fator (B1); fator antes da sessão", async () => {
    const a = await admin();
    const order: string[] = [];
    a.memory.setHook((method) => void order.push(method));
    const transaction = a.memory.db.transaction;
    a.memory.db.transaction = (work) =>
      transaction((tx) => {
        const original = tx.query.bind(tx);
        tx.query = ((text: string, values?: unknown[]) => {
          order.push(text);
          return original(text, values);
        }) as typeof tx.query;
        return work(tx);
      });
    expect(await a.revoke(a.nextCode())).toEqual({ ok: true });
    const at = (name: string) => order.indexOf(name);
    expect(at(LOCK_REVOCATION_ACCOUNTS_SQL)).toBeGreaterThan(-1);
    expect(at(LOCK_REVOCATION_ACCOUNTS_SQL)).toBeLessThan(at("lockFactor"));
    expect(at("lockFactor")).toBeLessThan(at(LOCK_ACTIVE_SESSION_SQL));
    expect(at("recordTotpStep")).toBeLessThan(at(LOCK_BOOTSTRAP_AUTHORIZATION_SQL));
  });

  it("código errado: só a falha e mfa_failed ficam; nada sobre a autorização é lido nem revelado, exista ela ou não", async () => {
    for (const answers of [{}, { target: null, authorization: null }, { authorization: { account_id: TARGET, state: "revoked" } }] satisfies Answers[]) {
      const a = await admin(answers);
      const before = a.step();
      expect(await a.revoke(wrongCode(a.nextCode()))).toEqual({ ok: false, kind: "invalid", reason: "invalid_code" });
      expect(a.step()).toBe(before);
      expect(a.memory.eventsOf(a.accountId)).toEqual(["mfa_failed"]);
      for (const sql of [LOCK_BOOTSTRAP_AUTHORIZATION_SQL, INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL, REVOKE_BOOTSTRAP_SQL]) expect(a.texts()).not.toContain(sql);
    }
  });

  it("código reutilizado → recusado e contado; código de recuperação não é aceito e não é consumido", async () => {
    const a = await admin();
    const code = a.nextCode();
    expect(await a.revoke(code)).toEqual({ ok: true });
    expect(await a.revoke(code)).toEqual({ ok: false, kind: "invalid", reason: "code_already_used" });
    expect(await a.revoke(a.recoveryCode)).toEqual({ ok: false, kind: "invalid", reason: "invalid_code" });
    expect(a.memory.codesOf(a.accountId).every((item) => item.usedAt === null)).toBe(true);
    expect(a.memory.eventsOf(a.accountId)).toEqual(["mfa_failed", "mfa_failed"]);
  });

  it.each([
    ["inexistente", { target: null, authorization: null }, { ok: false, kind: "not_found" }],
    ["consumida", { authorization: { account_id: TARGET, state: "consumed" } }, { ok: false, kind: "not_open", state: "consumed" }],
    ["expirada", { authorization: { account_id: TARGET, state: "expired" } }, { ok: false, kind: "not_open", state: "expired" }],
    ["já revogada", { authorization: { account_id: TARGET, state: "revoked" } }, { ok: false, kind: "not_open", state: "revoked" }],
  ] satisfies Array<[string, Answers, BootstrapRevocationResult]>)("autorização %s, com código válido → recusa e rollback: o código não é gasto", async (_label, answers, expected) => {
    const a = await admin(answers);
    const before = a.step();
    expect(await a.revoke(a.nextCode())).toEqual(expected);
    expect(a.step()).toBe(before);
    expect(a.memory.eventsOf(a.accountId)).toEqual([]);
    expect(a.texts()).not.toContain(INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL);
  });

  it("autorização da própria conta → recusa e rollback", async () => {
    const answers: Answers = {};
    const a = await admin(answers);
    answers.authorization = { account_id: a.accountId, state: "open" };
    const before = a.step();
    expect(await a.revoke(a.nextCode())).toEqual({ ok: false, kind: "not_allowed", reason: "own_account" });
    expect(a.step()).toBe(before);
  });

  it.each([
    ["sessão que não nasceu do login com MFA", { bornWithMfa: false }, { ok: false, kind: "mfa_login_required" }],
    ["autor que deixou de ser administrador", { authorized: false }, { ok: false, kind: "not_allowed", reason: "author_not_authorized" }],
  ] satisfies Array<[string, Answers, BootstrapRevocationResult]>)("%s → recusado antes de conferir o código", async (_label, answers, expected) => {
    const a = await admin(answers);
    const before = a.step();
    expect(await a.revoke(a.nextCode())).toEqual(expected);
    expect(a.step()).toBe(before);
    expect(a.memory.eventsOf(a.accountId)).toEqual([]);
  });

  it.each([
    ["sessão revogada ou expirada no meio do caminho", { sessionActive: false }],
    ["elevação revogada ou expirada no meio do caminho", { elevated: false }],
  ] satisfies Array<[string, Answers]>)("%s → 403 MFA_ELEVATION_REQUIRED e rollback", async (_label, answers) => {
    const a = await admin(answers);
    const before = a.step();
    await expect(a.revoke(a.nextCode())).rejects.toMatchObject({ statusCode: 403, code: "MFA_ELEVATION_REQUIRED" });
    expect(a.step()).toBe(before);
  });

  it("sem fator ativo → recusado, mesmo com o direito N4 dispensado fora de production (sem bypass em desenvolvimento)", async () => {
    const memory = createMemoryMfa();
    const accountId = memory.addAccount({ email: "sem-mfa@exemplo.test" });
    const sessionId = memory.addSession(accountId);
    const recentMfa = await grantFor(accountId, sessionId, { factorActive: false, elevatedUntil: null });
    expect(recentMfa.mode).toBe("not_required");
    memory.setSqlHandler((text) => {
      if (text === FIND_BOOTSTRAP_TARGET_SQL) return { rows: [{ account_id: TARGET }] };
      if (text === LOCK_REVOCATION_ACCOUNTS_SQL) return { rows: [] };
      throw new Error("nada mais pode ser consultado");
    });
    const service = createBootstrapRevocationService({ db: memory.db, keys: KEYS(), attemptKeys: ATTEMPT_KEYS, repository: memory.repository });
    const result = await service.revoke({ subject: mfaSubjectOf(requestOf(accountId, sessionId)), recentMfa, authorizationId: AUTHORIZATION, code: "123456", ip: IP });
    expect(result).toEqual({ ok: false, kind: "invalid", reason: "factor_unavailable" });
  });

  it("limite de falhas: depois de 5 códigos errados, nem o código certo é conferido", async () => {
    const a = await admin();
    for (let i = 0; i < LIMITS.accountMax; i++) await a.revoke(wrongCode(a.nextCode()));
    const transactions = a.memory.stats.committed + a.memory.stats.rolledBack;
    expect(await a.revoke(a.nextCode())).toMatchObject({ ok: false, kind: "rate_limited", scope: "mfa_account" });
    expect(a.memory.stats.committed + a.memory.stats.rolledBack).toBe(transactions);
  });

  it("sem chaves do MFA → indisponível, sem abrir transação", async () => {
    const a = await admin();
    const service = a.create({ keys: { encryptionKeys: null, recoveryHmacKeys: null } as unknown as MfaConfig });
    expect(await a.revoke("123456", service)).toEqual({ ok: false, kind: "unavailable", reason: "keys_unavailable" });
    expect(a.log).toEqual([]);
  });

  it("sujeito ou direito N4 forjado, ou de outra sessão → erro de programação, sem tocar no banco", async () => {
    const a = await admin();
    const service = a.create();
    const base = { subject: a.subject, recentMfa: a.recentMfa, authorizationId: AUTHORIZATION, code: "123456", ip: IP };
    await expect(service.revoke({ ...base, subject: { ...a.subject } as MfaSubject })).rejects.toBeInstanceOf(TypeError);
    await expect(service.revoke({ ...base, recentMfa: { ...a.recentMfa } as RecentMfaGrant })).rejects.toBeInstanceOf(TypeError);
    await expect(service.revoke({ ...base, recentMfa: await grantFor(a.accountId, randomUUID()) })).rejects.toBeInstanceOf(TypeError);
    expect(a.log).toEqual([]);
  });
});

describe("serviço: erros do banco (B2)", () => {
  it.each([
    ["prova recusada por gatilho", INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL, "23514", "proof"],
    ["passo já usado em outra tabela", INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL, "23505", "proof"],
    ["revogação recusada por gatilho", REVOKE_BOOTSTRAP_SQL, "23514", "revocation"],
    ["deadlock em qualquer ponto", LOCK_BOOTSTRAP_AUTHORIZATION_SQL, "40P01", "deadlock"],
  ])("%s → conflito com a etapa, e nada fica", async (_label, sql, state, stage) => {
    const a = await admin({ fail: { sql, state } });
    const before = a.step();
    expect(await a.revoke(a.nextCode())).toEqual({ ok: false, kind: "conflict", stage });
    expect(a.step()).toBe(before);
  });

  it("nenhuma linha revogada → conflito (a prova não pode ficar sozinha)", async () => {
    const a = await admin({ revoked: 0 });
    const before = a.step();
    expect(await a.revoke(a.nextCode())).toEqual({ ok: false, kind: "conflict", stage: "revocation" });
    expect(a.step()).toBe(before);
  });

  it("recusa só no COMMIT → conflito na etapa commit", async () => {
    const a = await admin();
    const transaction = a.memory.db.transaction;
    a.memory.db.transaction = async (work) => {
      await transaction(work);
      throw new DatabaseQueryError("23514");
    };
    expect(await a.revoke(a.nextCode())).toEqual({ ok: false, kind: "conflict", stage: "commit" });
  });

  it("23514 fora das etapas conferidas e privilégio ausente (42501) NÃO viram recusa de domínio: propagam (500)", async () => {
    for (const [sql, state] of [
      [LOCK_REVOCATION_ACCOUNTS_SQL, "23514"],
      [REVOKE_BOOTSTRAP_SQL, "42501"],
    ] as const) {
      const a = await admin({ fail: { sql, state } });
      await expect(a.revoke(a.nextCode())).rejects.toMatchObject({ code: `PG_${state}` });
    }
  });
});

describe("SQL", () => {
  it("todas passam pela guarda de SQL", () => {
    for (const sql of [FIND_BOOTSTRAP_TARGET_SQL, LOCK_REVOCATION_ACCOUNTS_SQL, SESSION_BORN_WITH_MFA_SQL, LOCK_BOOTSTRAP_AUTHORIZATION_SQL, INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL]) {
      expect(inspectStatement(sql, "transaction"), sql.slice(0, 40)).toBeNull();
    }
    expect(inspectStatement(LIST_OPEN_BOOTSTRAP_SQL, "pool")).toBeNull();
  });

  it("listagem: só abertas pelo relógio do banco; nada que o papel de execução não leia ou que seja sensível", () => {
    for (const condition of ["b.consumed_at IS NULL", "b.revoked_at IS NULL", "b.expires_at > clock_timestamp()"]) expect(LIST_OPEN_BOOTSTRAP_SQL).toContain(condition);
    expect(LIST_OPEN_BOOTSTRAP_SQL).not.toMatch(/token_hash|issued_by|origin|revoked_by|password/);
  });

  it("travas: contas FOR KEY SHARE em ordem de id; autorização FOR NO KEY UPDATE", () => {
    expect(LOCK_REVOCATION_ACCOUNTS_SQL).toMatch(/ORDER BY a\.id\s+FOR KEY SHARE OF a$/);
    expect(LOCK_BOOTSTRAP_AUTHORIZATION_SQL).toMatch(/FOR NO KEY UPDATE OF b$/);
  });

  it("a prova não informa transaction_id nem created_at (são do banco)", () => {
    expect(INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL).not.toMatch(/transaction_id|created_at/);
  });

  it("listagem: acima do limite, corta e avisa (hasMore)", async () => {
    const row = (index: number) => ({ id: `id-${index}`, email: `a${index}@exemplo.test`, created_at: FUTURE, expires_at: FUTURE });
    const list = (count: number) => listOpenBootstrapAuthorizations({ query: async () => ({ rows: Array.from({ length: count }, (_, i) => row(i)), rowCount: count }) as never });
    expect(await list(1)).toEqual({ authorizations: [{ id: "id-0", accountEmail: "a0@exemplo.test", createdAt: FUTURE, expiresAt: FUTURE }], hasMore: false });
    const many = await list(OPEN_BOOTSTRAP_LIST_LIMIT + 1);
    expect([many.authorizations.length, many.hasMore]).toEqual([OPEN_BOOTSTRAP_LIST_LIMIT, true]);
  });
});

// ---------------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------------

describe("rotas", () => {
  const ORIGIN = "http://localhost:3000";
  const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
  const REVOKE_URL = `${BOOTSTRAP_AUTHORIZATIONS_URL}/${AUTHORIZATION}/revoke`;
  const CODE = "739105";
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function setup(
    options: {
      principal?: "PLATFORM_ADMIN" | "SUPER_ADMIN" | "INSPECTOR" | "rejected";
      state?: RecentMfaState;
      result?: BootstrapRevocationResult;
      service?: null;
    } = {},
  ) {
    const config = loadConfig({ ...ENV, API_LOG_LEVEL: "info" });
    const fake = createFakeSessionDb(Date.now());
    const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
    const kind = options.principal ?? "PLATFORM_ADMIN";
    const principals: PrincipalLoader = {
      loadPrincipal: vi.fn(async ({ accountId, sessionId }): Promise<PrincipalResolution> => {
        if (kind === "rejected") return { ok: false, reason: "not_platform_admin" };
        if (kind === "PLATFORM_ADMIN") return { ok: true, principal: { type: kind, accountId, sessionId } };
        return { ok: true, principal: { type: "TENANT_MEMBER", accountId, sessionId, tenantId: randomUUID(), membershipId: randomUUID(), role: kind } };
      }),
    };
    const listOpen = vi.fn(async () => ({
      authorizations: [
        // Campos a mais NUNCA podem sair (o schema da resposta os descarta).
        { id: AUTHORIZATION, accountEmail: "alvo@exemplo.test", createdAt: FUTURE, expiresAt: FUTURE, tokenHash: "deadbeef", accountId: TARGET },
      ],
      hasMore: false,
    }));
    const revoke = vi.fn(async (): Promise<BootstrapRevocationResult> => options.result ?? { ok: true });
    const lines: string[] = [];
    const app = await buildApp({
      config,
      sessions,
      principals,
      recentMfa: { readState: async () => options.state ?? { factorActive: true, elevatedUntil: FUTURE } },
      bootstrapRevocation: options.service === null ? null : ({ listOpen, revoke } as unknown as BootstrapRevocationService),
      logDestination: { write: (chunk) => void lines.push(chunk) },
    });
    apps.push(app);
    const principalType = kind === "SUPER_ADMIN" || kind === "INSPECTOR" ? "TENANT_MEMBER" : "PLATFORM_ADMIN";
    const issued = (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType })) as IssuedSession;
    const cookie = `torres_vistoria_sid=${issued.token.reveal()}`;
    const list = () => app.inject({ method: "GET", url: BOOTSTRAP_AUTHORIZATIONS_URL, headers: { cookie } });
    const post = (payload: unknown = { code: CODE }, url = REVOKE_URL, headers: Record<string, string> = { cookie }) =>
      app.inject({ method: "POST", url, headers: { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json", ...headers }, payload: payload as never });
    return { app, list, post, listOpen, revoke, issued, lines, cookie };
  }

  it("política: só PLATFORM_ADMIN nas duas; só a revogação é N4", async () => {
    const { app } = await setup();
    await app.ready();
    const find = (method: string, url: string) => app.routeAuthInventory.find((route) => route.method === method && route.url === url);
    expect(find("GET", BOOTSTRAP_AUTHORIZATIONS_URL)).toMatchObject({ access: "principal", allow: ["PLATFORM_ADMIN"], roles: null, recentMfa: false });
    expect(find("POST", `${BOOTSTRAP_AUTHORIZATIONS_URL}/:authorizationId/revoke`)).toMatchObject({ access: "principal", allow: ["PLATFORM_ADMIN"], roles: null, recentMfa: true });
  });

  it("listagem: só os campos do contrato; no-store", async () => {
    const { list } = await setup();
    const response = await list();
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      authorizations: [{ id: AUTHORIZATION, accountEmail: "alvo@exemplo.test", createdAt: FUTURE.toISOString(), expiresAt: FUTURE.toISOString() }],
      hasMore: false,
    });
  });

  it("revogação: 204; sujeito e direito N4 da sessão validada; código e e-mail nunca no log", async () => {
    const { post, revoke, issued, lines } = await setup();
    const response = await post();
    expect([response.statusCode, response.body]).toEqual([204, ""]);
    const own = { accountId: issued.principal.accountId, sessionId: issued.principal.sessionId };
    expect(revoke).toHaveBeenCalledWith({
      subject: expect.objectContaining(own),
      recentMfa: expect.objectContaining(own),
      authorizationId: AUTHORIZATION,
      code: CODE,
      ip: expect.any(String),
    });
    expect(lines.join("")).not.toContain(CODE);
    expect(lines.join("")).toContain("MFA_BOOTSTRAP_REVOKED");
  });

  it.each(["SUPER_ADMIN", "INSPECTOR"] as const)("%s de empresa → 403 nas duas rotas, sem chamar o serviço", async (principal) => {
    const { list, post, listOpen, revoke } = await setup({ principal });
    for (const response of [await list(), await post()]) {
      expect(response.statusCode).toBe(403);
      expect(response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    }
    expect(listOpen).not.toHaveBeenCalled();
    expect(revoke).not.toHaveBeenCalled();
  });

  it("sem sessão, sessão inválida ou administração revogada → 401; sem CSRF → 403", async () => {
    const { app, post, revoke } = await setup();
    expect((await app.inject({ method: "GET", url: BOOTSTRAP_AUTHORIZATIONS_URL })).statusCode).toBe(401);
    expect((await post({ code: CODE }, REVOKE_URL, {})).statusCode).toBe(401);
    expect((await post({ code: CODE }, REVOKE_URL, { cookie: "torres_vistoria_sid=invalido" })).statusCode).toBe(401);
    const rejected = await setup({ principal: "rejected" });
    expect([(await rejected.list()).statusCode, (await rejected.post()).statusCode]).toEqual([401, 401]);
    const { cookie } = await setup();
    expect((await app.inject({ method: "POST", url: REVOKE_URL, headers: { cookie }, payload: { code: CODE } })).statusCode).toBe(403);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("sem elevação recente → 403 MFA_ELEVATION_REQUIRED antes do serviço", async () => {
    const { post, revoke } = await setup({ state: { factorActive: true, elevatedUntil: null } });
    const response = await post();
    expect([response.statusCode, response.json().error.code]).toEqual([403, "MFA_ELEVATION_REQUIRED"]);
    expect(revoke).not.toHaveBeenCalled();
  });

  it("entrada: código ausente, vazio ou longo, código de recuperação, autor ou conta no corpo, id inválido → 400 sem serviço", async () => {
    const { post, revoke } = await setup();
    for (const payload of [{}, { code: "" }, { code: "1".repeat(17) }, { recoveryCode: "ABCD-EFGH-JKMN" }, { code: CODE, recoveryCode: "x" }, { code: CODE, accountId: TARGET }, { code: CODE, revokedByAccountId: TARGET }]) {
      expect((await post(payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect((await post({ code: CODE }, `${BOOTSTRAP_AUTHORIZATIONS_URL}/nao-uuid/revoke`)).statusCode).toBe(400);
    expect(revoke).not.toHaveBeenCalled();
  });

  it.each([
    ["número", { code: 123456 }],
    ["lista com um texto", { code: ["123456"] }],
    ["null", { code: null }],
    ["booleano", { code: true }],
    ["objeto", { code: { value: "123456" } }],
    ["campo adicional", { code: "123456", accountId: TARGET }],
    ["corpo em lista", [{ code: "123456" }]],
  ])("code precisa chegar como string, sem conversão: %s → 400 sem chamar o serviço nem repetir o valor", async (_label, payload) => {
    const { post, revoke, lines } = await setup();
    const response = await post(JSON.stringify(payload));
    expect([response.statusCode, response.json().error.code]).toEqual([400, "VALIDATION_ERROR"]);
    expect(revoke).not.toHaveBeenCalled(); // é o serviço que confere o código e registra a falha de MFA
    expect(response.body + lines.join("")).not.toMatch(/123456|MFA_BOOTSTRAP_REVOKE/);
  });

  it("string válida passa intacta, inclusive com zeros à esquerda e espaço", async () => {
    const { post, revoke } = await setup();
    for (const code of ["123456", "000123", "123 456"]) {
      expect((await post(JSON.stringify({ code }))).statusCode, code).toBe(204);
      expect(revoke).toHaveBeenLastCalledWith(expect.objectContaining({ code }));
    }
  });

  it.each([
    [{ ok: false, kind: "invalid", reason: "invalid_code" }, 403, "MFA_INVALID"],
    [{ ok: false, kind: "invalid", reason: "code_already_used" }, 403, "MFA_INVALID"],
    [{ ok: false, kind: "invalid", reason: "factor_unavailable" }, 403, "MFA_INVALID"],
    [{ ok: false, kind: "rate_limited", scope: "mfa_account", retryAfterMs: 4000 }, 429, "RATE_LIMITED"],
    [{ ok: false, kind: "mfa_login_required" }, 403, "MFA_LOGIN_REQUIRED"],
    [{ ok: false, kind: "not_allowed", reason: "author_not_authorized" }, 403, "FORBIDDEN"],
    [{ ok: false, kind: "not_allowed", reason: "own_account" }, 403, "BOOTSTRAP_AUTHORIZATION_OWN_ACCOUNT"],
    [{ ok: false, kind: "not_found" }, 404, "BOOTSTRAP_AUTHORIZATION_NOT_FOUND"],
    [{ ok: false, kind: "not_open", state: "consumed" }, 409, "BOOTSTRAP_AUTHORIZATION_CONSUMED"],
    [{ ok: false, kind: "not_open", state: "expired" }, 409, "BOOTSTRAP_AUTHORIZATION_EXPIRED"],
    [{ ok: false, kind: "not_open", state: "revoked" }, 409, "BOOTSTRAP_AUTHORIZATION_REVOKED"],
    [{ ok: false, kind: "conflict", stage: "commit" }, 409, "BOOTSTRAP_REVOCATION_CONFLICT"],
    [{ ok: false, kind: "unavailable", reason: "integrity_failure" }, 503, "SERVICE_UNAVAILABLE"],
  ] satisfies Array<[BootstrapRevocationResult, number, string]>)("recusa %j → %i %s; motivo interno só no log", async (result, status, code) => {
    const { post, lines } = await setup({ result });
    const response = await post();
    expect([response.statusCode, response.json().error.code]).toEqual([status, code]);
    expect(response.body).not.toMatch(/already_used|invalid_code|factor_unavailable|integrity|commit|author_not/);
    if (status === 429) expect(response.headers["retry-after"]).toBe("4");
    expect(lines.join("")).not.toContain(CODE);
    expect(lines.join("")).toContain("MFA_BOOTSTRAP_REVOKE_REFUSED");
  });

  it("sem banco (serviço nulo) → 503", async () => {
    const { list, post } = await setup({ service: null });
    expect([(await list()).statusCode, (await post()).statusCode]).toEqual([503, 503]);
  });

  it("limite adicional por sessão na revogação", async () => {
    const { post } = await setup();
    const statuses: number[] = [];
    for (let i = 0; i <= BOOTSTRAP_REVOCATION_LIMITS.perSession.max; i++) statuses.push((await post()).statusCode);
    expect(statuses.slice(0, -1).every((status) => status === 204)).toBe(true);
    expect(statuses.at(-1)).toBe(429);
  });
});
