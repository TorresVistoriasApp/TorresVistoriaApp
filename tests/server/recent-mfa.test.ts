import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import { requireRecentMfa } from "../../server/src/modules/auth/auth-plugin.ts";
import { HAS_ACTIVE_FACTOR_SQL } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import type { PrincipalLoader } from "../../server/src/modules/auth/principal/load-principal.ts";
import { validateRouteAuthConfig } from "../../server/src/modules/auth/route-auth-policy.ts";
import {
  assertRecentMfaGrant,
  authorizeRecentMfa,
  confirmRecentMfa,
  isRecentMfaGrant,
  recentMfaIsStrict,
  recentMfaModeOf,
  type RecentMfaGrant,
  type RecentMfaService,
} from "../../server/src/modules/auth/session/recent-mfa.ts";
import {
  INSERT_MFA_ELEVATION_SQL,
  LOCK_ACTIVE_SESSION_SQL,
  LOCK_RECENT_MFA_ELEVATION_SQL,
  MFA_ELEVATION_TTL_MS,
  READ_RECENT_MFA_STATE_SQL,
  RECHECK_LOCKED_MFA_ELEVATION_SQL,
  insertMfaElevation,
  type RecentMfaState,
} from "../../server/src/modules/auth/session/session-elevation-repository.ts";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service.ts";
import { HttpError } from "../../server/src/shared/errors/http-error.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.5.2.5.3 (bloco C) — política de MFA recente (N4), sem banco real:
 * - configuração `recentMfa` na política da rota e matriz (exclusão de vistoria e revogação de bootstrap do MFA são N4);
 * - decisão por ambiente (production estrito; fora dele, conta sem fator passa com N2);
 * - reconferência na transação: SQL com FOR SHARE, ordem e parâmetros; direito forjado recusado;
 * - plugin: 403 sem elevação, 503 sem serviço, sessão/conta sempre da sessão validada.
 * A semântica real (travas, revogação concorrente, expiração) está em session-elevation.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const SESSION = "00000000-0000-4000-8000-0000000000a1";
const ACCOUNT = "00000000-0000-4000-8000-0000000000b1";
const FUTURE = new Date(Date.now() + 5 * 60_000);

/** Direito emitido pelo caminho real: estado lido do serviço, `strict` derivado do ambiente. */
const authorize = async (environment: "production" | "test", state: RecentMfaState) =>
  (await authorizeRecentMfa({ service: { readState: async () => state }, environment, session: { sessionId: SESSION, accountId: ACCOUNT } })).grant;

const validate = (auth: unknown, method = "DELETE", url = "/api/v1/vistoria/x") =>
  validateRouteAuthConfig({ method, url, config: { auth } as never }, { allowCsrfExemptions: false });

describe("configuração recentMfa (route-auth-policy)", () => {
  it("aceita true sobre requirePrincipal e requireSession; política congelada com recentMfa", () => {
    const principal = validate({ requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] }, recentMfa: true });
    expect(principal).toMatchObject({ access: "principal", session: true, recentMfa: true });
    expect(Object.isFrozen(principal)).toBe(true);
    expect(validate({ requireSession: { reason: "rota de sessão com elevação" }, recentMfa: true })).toMatchObject({ access: "session", recentMfa: true });
  });

  it("ausente = false", () => {
    expect(validate({ requireSession: { reason: "rota de sessão sem elevação" } }).recentMfa).toBe(false);
  });

  it.each([
    ["public", { public: { reason: "rota pública qualquer" }, recentMfa: true }, /recentMfa exige requirePrincipal ou requireSession/],
    ["fora de produto", { recentMfa: true }, /recentMfa exige/],
    ["false explícito", { requireSession: { reason: "rota de sessão qualquer" }, recentMfa: false }, /só aceita true/],
    ["objeto", { requireSession: { reason: "rota de sessão qualquer" }, recentMfa: { reason: "x".repeat(20) } }, /só aceita true/],
    ["texto", { requireSession: { reason: "rota de sessão qualquer" }, recentMfa: "true" }, /só aceita true/],
  ])("recusa %s (a aplicação não sobe)", (_label, auth, message) => {
    const url = _label === "fora de produto" ? "/fora" : "/api/v1/vistoria/x";
    expect(() => validate(auth, "GET", url)).toThrow(message);
  });
});

describe("matriz N1–N5 na aplicação real", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  it("só a exclusão de vistoria e a revogação de bootstrap (N5) exigem N4; nenhuma outra rota foi elevada automaticamente", async () => {
    const app = await buildApp({ config: loadConfig(ENV) });
    apps.push(app);
    await app.ready();
    const n4 = app.routeAuthInventory.filter((route) => route.recentMfa).map((route) => `${route.method} ${route.url}`);
    expect(n4.sort()).toEqual([
      "DELETE /api/v1/vistoria/inspections/:id",
      "POST /api/v1/vistoria/platform/mfa/bootstrap-authorizations/:authorizationId/revoke",
    ]);
    const remove = app.routeAuthInventory.find((route) => route.method === "DELETE" && route.url === "/api/v1/vistoria/inspections/:id")!;
    expect(remove).toMatchObject({ access: "principal", allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"], recentMfa: true });
  });

  it("gerenciamento de sessões e elevação: só sessão (N1); o nível da revogação é decidido no serviço (N4 ou senha)", async () => {
    const app = await buildApp({ config: loadConfig(ENV) });
    apps.push(app);
    await app.ready();
    const find = (method: string, url: string) => app.routeAuthInventory.find((route) => route.method === method && route.url === url);
    for (const [method, url] of [
      ["GET", "/api/v1/vistoria/session/sessions"],
      ["POST", "/api/v1/vistoria/session/sessions/:sessionId/revoke"],
      ["POST", "/api/v1/vistoria/session/sessions/revoke-others"],
      ["POST", "/api/v1/vistoria/session/mfa/elevation"],
    ] as const) {
      expect(find(method, url), `${method} ${url}`).toMatchObject({ access: "session", allow: null, recentMfa: false });
    }
  });
});

describe("decisão N4 por ambiente", () => {
  const target = { sessionId: SESSION, accountId: ACCOUNT };
  const state = (factorActive: boolean, elevatedUntil: Date | null): RecentMfaState => ({ factorActive, elevatedUntil });

  it("production (e ambiente desconhecido) é estrito; development e test não", () => {
    expect(recentMfaIsStrict("production")).toBe(true);
    expect(recentMfaIsStrict("development")).toBe(false);
    expect(recentMfaIsStrict("test")).toBe(false);
    expect(recentMfaIsStrict("staging" as never)).toBe(true);
  });

  it.each([
    [true, true, FUTURE, "elevated"],
    [true, false, FUTURE, "elevated"],
    [true, true, null, null],
    [true, false, null, null],
    [false, true, FUTURE, "elevated"],
    [false, true, null, null],
    [false, false, null, "not_required"],
  ] as const)("estrito=%s fator=%s elevação=%s → %s", async (strict, factorActive, elevatedUntil, expected) => {
    expect(recentMfaModeOf(strict, state(factorActive, elevatedUntil))).toBe(expected);
    const grant = await authorize(strict ? "production" : "test", state(factorActive, elevatedUntil));
    expect(grant?.mode ?? null).toBe(expected);
    if (grant) {
      expect(grant).toMatchObject({ ...target, strict });
      expect(Object.isFrozen(grant)).toBe(true);
      expect(isRecentMfaGrant(grant)).toBe(true);
    }
  });

  it("strict não é informado pelo chamador: um campo extra não relaxa production", async () => {
    const input = { service: { readState: async () => state(false, null) }, environment: "production" as const, session: target, strict: false };
    expect((await authorizeRecentMfa(input)).grant).toBeNull();
  });

  it("direito forjado, copiado ou espalhado é recusado", async () => {
    const grant = (await authorize("test", state(false, FUTURE)))!;
    expect(isRecentMfaGrant({ ...grant })).toBe(false);
    expect(() => assertRecentMfaGrant({ sessionId: SESSION, accountId: ACCOUNT, mode: "elevated", strict: false })).toThrow(TypeError);
  });
});

describe("reconferência N4 na transação (confirmRecentMfa)", () => {
  function fakeTx(answers: { elevation: boolean; withoutFactor: boolean; sessionActive?: boolean; expiredWhileWaiting?: boolean }) {
    const log: Array<{ text: string; values: unknown[] }> = [];
    const tx = {
      query: vi.fn(async (text: string, values: unknown[] = []) => {
        log.push({ text, values });
        if (text === LOCK_RECENT_MFA_ELEVATION_SQL) return { rows: answers.elevation ? [{ id: "e1", expires_at: FUTURE }] : [], rowCount: 0 };
        if (text === RECHECK_LOCKED_MFA_ELEVATION_SQL) return { rows: answers.expiredWhileWaiting ? [] : [{ id: "e1" }], rowCount: 0 };
        if (text === LOCK_ACTIVE_SESSION_SQL) return { rows: answers.sessionActive === false ? [] : [{ id: SESSION }], rowCount: 0 };
        if (text === HAS_ACTIVE_FACTOR_SQL) return { rows: [{ has_active: !answers.withoutFactor }], rowCount: 1 };
        throw new Error(`SQL inesperado: ${text.slice(0, 40)}`);
      }),
    };
    return { tx: tx as never, log };
  }
  const grant = async (strict: boolean, elevated = true): Promise<RecentMfaGrant> =>
    (await authorize(strict ? "production" : "test", { factorActive: elevated, elevatedUntil: elevated ? FUTURE : null }))!;

  it("trava a SESSÃO e depois a elevação, em instruções separadas (M1), com sessão e conta do direito", async () => {
    const { tx, log } = fakeTx({ elevation: true, withoutFactor: false });
    await confirmRecentMfa(tx, await grant(true));
    expect(log).toEqual([
      { text: LOCK_ACTIVE_SESSION_SQL, values: [SESSION, ACCOUNT] },
      { text: LOCK_RECENT_MFA_ELEVATION_SQL, values: [SESSION, ACCOUNT] },
      { text: RECHECK_LOCKED_MFA_ELEVATION_SQL, values: [SESSION, ACCOUNT, "e1"] },
    ]);
  });

  it("elevação que venceu durante a espera pela trava → 403", async () => {
    const { tx } = fakeTx({ elevation: true, withoutFactor: false, expiredWhileWaiting: true });
    await expect(confirmRecentMfa(tx, await grant(false))).rejects.toMatchObject({ statusCode: 403, code: "MFA_ELEVATION_REQUIRED" });
  });

  it("sessão inativa → 403 sem tentar travar a elevação", async () => {
    const { tx, log } = fakeTx({ elevation: true, withoutFactor: true, sessionActive: false });
    await expect(confirmRecentMfa(tx, await grant(false))).rejects.toMatchObject({ code: "MFA_ELEVATION_REQUIRED" });
    expect(log.map((entry) => entry.text)).toEqual([LOCK_ACTIVE_SESSION_SQL]);
  });

  it("production: sem elevação na transação → 403, sem caminho alternativo (sem fator não basta)", async () => {
    const { tx, log } = fakeTx({ elevation: false, withoutFactor: true });
    const error = await confirmRecentMfa(tx, await grant(true)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(HttpError);
    expect(error).toMatchObject({ statusCode: 403, code: "MFA_ELEVATION_REQUIRED" });
    expect(log.map((entry) => entry.text)).toEqual([LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL]);
  });

  it("fora de production: sem elevação, a conta precisa CONTINUAR sem fator (e a sessão ativa, travada)", async () => {
    const ok = fakeTx({ elevation: false, withoutFactor: true });
    await confirmRecentMfa(ok.tx, await grant(false, false));
    expect(ok.log.map((entry) => entry.text)).toEqual([LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, HAS_ACTIVE_FACTOR_SQL]);
    const refused = fakeTx({ elevation: false, withoutFactor: false });
    await expect(confirmRecentMfa(refused.tx, await grant(false, false))).rejects.toMatchObject({ code: "MFA_ELEVATION_REQUIRED" });
  });

  it("direito forjado → TypeError antes de qualquer SQL", async () => {
    const { tx, log } = fakeTx({ elevation: true, withoutFactor: true });
    await expect(confirmRecentMfa(tx, { sessionId: SESSION, accountId: ACCOUNT, mode: "elevated", strict: false } as never)).rejects.toThrow(TypeError);
    expect(log).toEqual([]);
  });
});

describe("SQL da elevação", () => {
  it("cada trava na sua instrução: sessão FOR SHARE, depois elevação FOR SHARE; relógio do banco; sessão, conta e fator ativos; nunca outra sessão/conta", () => {
    for (const fragment of [
      "e.session_id = $1::uuid",
      "e.account_id = $2::uuid",
      "e.revoked_at IS NULL",
      "e.expires_at > clock_timestamp()",
      "s.revoked_at IS NULL",
      "s.idle_expires_at > clock_timestamp()",
      "s.absolute_expires_at > clock_timestamp()",
      "a.status = 'active'",
      "f.id = e.factor_id AND f.status = 'active'",
      "JOIN iam.sessions s ON s.id = e.session_id AND s.account_id = e.account_id",
    ]) {
      expect(LOCK_RECENT_MFA_ELEVATION_SQL, fragment).toContain(fragment);
      expect(READ_RECENT_MFA_STATE_SQL, fragment).toContain(fragment);
      expect(RECHECK_LOCKED_MFA_ELEVATION_SQL, fragment).toContain(fragment);
    }
    expect(LOCK_ACTIVE_SESSION_SQL).toMatch(/FOR SHARE OF s$/);
    expect(LOCK_ACTIVE_SESSION_SQL).not.toContain("session_mfa_elevations");
    expect(LOCK_RECENT_MFA_ELEVATION_SQL).toMatch(/FOR SHARE OF e$/);
    expect(READ_RECENT_MFA_STATE_SQL).not.toMatch(/FOR (SHARE|UPDATE)/);
  });

  it("inserção: prazo pelo relógio do banco; só as colunas concedidas ao papel de execução; nada de created_at/revoked_at", () => {
    expect(INSERT_MFA_ELEVATION_SQL).toContain("(session_id, account_id, source, expires_at, factor_id, totp_step, recovery_code_id, login_challenge_id)");
    expect(INSERT_MFA_ELEVATION_SQL).toContain("clock_timestamp() + ($4::double precision * interval '1 millisecond')");
    expect(INSERT_MFA_ELEVATION_SQL.split("RETURNING")[0]).not.toMatch(/created_at|revoked_at|\bid\b/);
    expect(MFA_ELEVATION_TTL_MS).toBe(10 * 60_000);
  });

  it("todas as instruções passam pela guarda de SQL (uma instrução, sem controle de transação)", () => {
    for (const sql of [INSERT_MFA_ELEVATION_SQL, LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, RECHECK_LOCKED_MFA_ELEVATION_SQL, READ_RECENT_MFA_STATE_SQL]) {
      expect(inspectStatement(sql, "transaction"), sql.slice(0, 40)).toBeNull();
    }
  });

  it("insertMfaElevation: parâmetros por fonte; prazo acima de 10 min e prova de login ambígua são recusados sem SQL", async () => {
    const calls: unknown[][] = [];
    const db = {
      query: vi.fn(async (_text: string, values: unknown[]) => {
        calls.push(values);
        return { rows: [{ id: "e1", created_at: new Date(), expires_at: FUTURE }], rowCount: 1 };
      }),
    } as never;
    await insertMfaElevation(db, { sessionId: SESSION, accountId: ACCOUNT, ttlMs: MFA_ELEVATION_TTL_MS, proof: { source: "totp", factorId: "f1", totpStep: 42 } });
    await insertMfaElevation(db, { sessionId: SESSION, accountId: ACCOUNT, ttlMs: MFA_ELEVATION_TTL_MS, proof: { source: "recovery_code", factorId: "f1", recoveryCodeId: "c1" } });
    await insertMfaElevation(db, {
      sessionId: SESSION,
      accountId: ACCOUNT,
      ttlMs: MFA_ELEVATION_TTL_MS,
      proof: { source: "login", factorId: "f1", loginChallengeId: "ch1", totpStep: 41, recoveryCodeId: null },
    });
    expect(calls).toEqual([
      [SESSION, ACCOUNT, "totp", MFA_ELEVATION_TTL_MS, "f1", 42, null, null],
      [SESSION, ACCOUNT, "recovery_code", MFA_ELEVATION_TTL_MS, "f1", null, "c1", null],
      [SESSION, ACCOUNT, "login", MFA_ELEVATION_TTL_MS, "f1", 41, null, "ch1"],
    ]);
    await expect(
      insertMfaElevation(db, { sessionId: SESSION, accountId: ACCOUNT, ttlMs: MFA_ELEVATION_TTL_MS + 1, proof: { source: "totp", factorId: "f1", totpStep: 1 } }),
    ).rejects.toThrow(RangeError);
    await expect(
      insertMfaElevation(db, {
        sessionId: SESSION,
        accountId: ACCOUNT,
        ttlMs: MFA_ELEVATION_TTL_MS,
        proof: { source: "login", factorId: "f1", loginChallengeId: "ch1", totpStep: 1, recoveryCodeId: "c1" },
      }),
    ).rejects.toThrow(TypeError);
    expect(calls).toHaveLength(3);
  });
});

describe("plugin: rota com recentMfa", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function setup(recentMfa: RecentMfaService | null) {
    const config = loadConfig(ENV);
    const fake = createFakeSessionDb(Date.now());
    const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
    const principals: PrincipalLoader = { loadPrincipal: vi.fn(async () => ({ ok: false as const, reason: "membership_not_found" as const })) };
    const app = await buildApp({ config, sessions, principals, recentMfa, logDestination: { write: () => undefined } });
    apps.push(app);
    app.get("/api/v1/vistoria/n4", { config: { auth: { requireSession: { reason: "rota de teste com N4" }, recentMfa: true } } }, async (request) => {
      const grant = requireRecentMfa(request);
      return { mode: grant.mode, sessionId: grant.sessionId, accountId: grant.accountId, strict: grant.strict };
    });
    app.get("/api/v1/vistoria/sem-n4", { config: { auth: { requireSession: { reason: "rota de teste sem N4" } } } }, async (request) => {
      requireRecentMfa(request);
      return {};
    });
    await app.ready();
    const issued = (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType: "TENANT_MEMBER" })) as IssuedSession;
    const get = (url: string) => app.inject({ method: "GET", url, headers: { cookie: `${COOKIE}=${issued.token.reveal()}` } });
    return { get, issued };
  }

  it("elevação válida → direito com sessão e conta DA SESSÃO", async () => {
    const readState = vi.fn(async () => ({ factorActive: true, elevatedUntil: FUTURE }));
    const { get, issued } = await setup({ readState });
    const response = await get("/api/v1/vistoria/n4");
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ mode: "elevated", sessionId: issued.principal.sessionId, accountId: issued.principal.accountId, strict: false });
    expect(readState).toHaveBeenCalledWith({ sessionId: issued.principal.sessionId, accountId: issued.principal.accountId });
  });

  it("conta com fator sem elevação → 403 MFA_ELEVATION_REQUIRED (genérico)", async () => {
    const { get } = await setup({ readState: async () => ({ factorActive: true, elevatedUntil: null }) });
    const response = await get("/api/v1/vistoria/n4");
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "MFA_ELEVATION_REQUIRED" } });
  });

  it("fora de production, conta sem fator → passa (not_required)", async () => {
    const { get } = await setup({ readState: async () => ({ factorActive: false, elevatedUntil: null }) });
    const response = await get("/api/v1/vistoria/n4");
    expect(response.json()).toMatchObject({ mode: "not_required", strict: false });
  });

  it("sem serviço N4 (sem banco) → 503, falha fechada", async () => {
    const { get } = await setup(null);
    expect((await get("/api/v1/vistoria/n4")).statusCode).toBe(503);
  });

  it("sem sessão → 401 antes do N4", async () => {
    const readState = vi.fn();
    await setup({ readState });
    const app = apps[0]!;
    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/n4" });
    expect(response.statusCode).toBe(401);
    expect(readState).not.toHaveBeenCalled();
  });

  it("requireRecentMfa em rota sem recentMfa → 500 (erro de configuração, nunca concede)", async () => {
    const readState = vi.fn();
    const { get } = await setup({ readState });
    expect((await get("/api/v1/vistoria/sem-n4")).statusCode).toBe(500);
    expect(readState).not.toHaveBeenCalled();
  });
});
