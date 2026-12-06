import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { CURRENT_SESSION_URL, LOGIN_URL, LOGOUT_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import type { LoginInput, LoginResult, LoginService } from "../../server/src/modules/auth/login/login-service.ts";
import type { PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.4.1 — camada HTTP de login, logout e sessão atual, pela aplicação real
 * (`buildApp` + `inject`): política de rota, CSRF, validação do corpo,
 * cookie, respostas genéricas e ausência de dados sensíveis. O serviço de
 * login é um dublê controlado (a lógica real está em login-service.test.ts e,
 * contra PostgreSQL, em login.integration.test.ts); o serviço de sessão é o
 * REAL sobre o banco falso em memória.
 */

const VISTORIA_ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: VISTORIA_ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const csrf = { origin: VISTORIA_ORIGIN, "x-torres-request": "1" };
const json = { ...csrf, "content-type": "application/json" };

/** Campos que nunca podem aparecer em resposta alguma. */
const FORBIDDEN_KEYS = ["token", "tokenHash", "accountId", "sessionId", "familyId", "membershipId", "email", "password", "hash"];

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(options: { login?: LoginService | null } = {}) {
  const config = loadConfig(ENV);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });

  const loginCalls: LoginInput[] = [];
  let nextLogin: (input: LoginInput) => Promise<LoginResult> = async () => ({ ok: false, kind: "invalid_credentials", reason: "account_not_found" });
  const logout = vi.fn(async (_product: string, token: string) => {
    const found = fake.sessions.find((s) => !s.revoked_at);
    void token;
    return found !== undefined;
  });
  const loginService: LoginService = {
    login: vi.fn(async (input: LoginInput) => {
      loginCalls.push(input);
      return nextLogin(input);
    }),
    logout,
  };

  const principalResults: PrincipalResolution[] = [];
  const principals: PrincipalLoader = {
    loadPrincipal: vi.fn(async (session: SessionPrincipal): Promise<PrincipalResolution> => {
      const scripted = principalResults.shift();
      if (scripted) return scripted;
      if (!session.activeTenantId) return { ok: false, reason: "tenant_not_selected" };
      return {
        ok: true,
        principal: {
          type: "TENANT_MEMBER",
          accountId: session.accountId,
          sessionId: session.sessionId,
          tenantId: session.activeTenantId,
          membershipId: "00000000-0000-4000-8000-0000000000d1",
          role: "SUPER_ADMIN",
        },
      };
    }),
  };

  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig({ ...ENV, API_LOG_LEVEL: "info" }),
    sessions,
    principals,
    login: options.login !== undefined ? options.login : loginService,
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);

  async function session(activeTenant = true): Promise<IssuedSession> {
    const account = fake.addAccount();
    const tenant = fake.addTenant("active");
    fake.addMembership(account.id, tenant, "SUPER_ADMIN");
    const issued = (await sessions.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    if (!activeTenant) return issued;
    fake.addMembership(account.id, fake.addTenant("active"), "INSPECTOR");
    return (await sessions.switchActiveTenant(issued.principal, tenant))!;
  }
  const cookieOf = (token: string) => `${COOKIE}=${token}`;
  const postLogin = (payload: unknown, headers: Record<string, string> = json) =>
    app.inject({ method: "POST", url: LOGIN_URL, headers, payload: typeof payload === "string" ? payload : JSON.stringify(payload) });
  const postLogout = (headers: Record<string, string> = json, payload = "{}") => app.inject({ method: "POST", url: LOGOUT_URL, headers, payload });
  const getSession = (headers: Record<string, string> = {}) => app.inject({ method: "GET", url: CURRENT_SESSION_URL, headers });

  return {
    app,
    fake,
    sessions,
    loginService,
    loginCalls,
    logout,
    principals,
    principalResults,
    setLogin: (fn: typeof nextLogin) => void (nextLogin = fn),
    session,
    cookieOf,
    postLogin,
    postLogout,
    getSession,
    output: () => lines.join(""),
  };
}

function expectNoSensitiveData(body: unknown): void {
  const text = JSON.stringify(body);
  for (const key of FORBIDDEN_KEYS) expect(text).not.toContain(`"${key}"`);
}

const issuedResult = (issued: IssuedSession, identity: LoginResult & { ok: true } extends { identity: infer I } ? I : never): LoginResult => ({
  ok: true,
  issued,
  identity,
  previousRevoked: false,
  rehash: "not_needed",
});

// ---------------------------------------------------------------------------

describe("política das rotas", () => {
  it("as três rotas existem, públicas e do produto vistoria (CSRF não é isento)", async () => {
    const { app } = await setup();
    await app.ready();
    const find = (method: string, url: string) => app.routeAuthInventory.find((route) => route.method === method && route.url === url);
    expect(find("POST", LOGIN_URL)).toMatchObject({ product: "vistoria", access: "public" });
    expect(find("POST", LOGOUT_URL)).toMatchObject({ product: "vistoria", access: "public" });
    expect(find("GET", CURRENT_SESSION_URL)).toMatchObject({ product: "vistoria", access: "public" });
  });

  it.each([
    ["login", () => ({ method: "POST" as const, url: LOGIN_URL, payload: JSON.stringify({ email: "a@b.c", password: "x" }) })],
    ["logout", () => ({ method: "POST" as const, url: LOGOUT_URL, payload: "{}" })],
  ])("%s sem CSRF → 403 antes de qualquer serviço", async (_name, request) => {
    const { app, loginService, logout } = await setup();
    for (const headers of [
      { "content-type": "application/json" },
      { "content-type": "application/json", origin: "https://malicioso.exemplo.test", "x-torres-request": "1" },
      { "content-type": "application/json", origin: VISTORIA_ORIGIN },
    ]) {
      const response = await app.inject({ ...request(), headers: { ...headers, cookie: `${COOKIE}=${"A".repeat(43)}` } });
      expect(response.statusCode).toBe(403);
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    expect(loginService.login).not.toHaveBeenCalled();
    expect(logout).not.toHaveBeenCalled();
  });

  it("sem banco: login → 503; logout sem cookie → 204; sessão sem cookie → não autenticado", async () => {
    const app = await buildApp({ config: loadConfig(ENV), sessions: null, principals: null, login: null });
    apps.push(app);
    expect((await app.inject({ method: "POST", url: LOGIN_URL, headers: json, payload: { email: "a@b.c", password: "x" } })).statusCode).toBe(503);
    expect((await app.inject({ method: "POST", url: LOGOUT_URL, headers: json, payload: "{}" })).statusCode).toBe(204);
    expect(
      (await app.inject({ method: "POST", url: LOGOUT_URL, headers: { ...json, cookie: `${COOKIE}=${"A".repeat(43)}` }, payload: "{}" })).statusCode,
    ).toBe(503);
    expect((await app.inject({ method: "GET", url: CURRENT_SESSION_URL })).json()).toEqual({ authenticated: false });
    expect((await app.inject({ method: "GET", url: CURRENT_SESSION_URL, headers: { cookie: `${COOKIE}=${"A".repeat(43)}` } })).statusCode).toBe(503);
  });
});

describe(`POST ${LOGIN_URL}`, () => {
  it("sucesso → 200 com o estado da sessão, cookie HttpOnly emitido e nada sensível no corpo", async () => {
    const s = await setup();
    const issued = await s.session();
    s.setLogin(async () =>
      issuedResult(issued, { principalType: "TENANT_MEMBER", activeTenantId: issued.principal.activeTenantId!, role: "SUPER_ADMIN", tenantSelectionRequired: false }),
    );
    const response = await s.postLogin({ email: "  Ana@Exemplo.TEST ", password: "senha-correta-123" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      authenticated: true,
      principalType: "TENANT_MEMBER",
      activeTenantId: issued.principal.activeTenantId,
      role: "SUPER_ADMIN",
      tenantSelectionRequired: false,
      mfaVerified: false,
      idleExpiresAt: issued.principal.idleExpiresAt.toISOString(),
      absoluteExpiresAt: issued.principal.absoluteExpiresAt.toISOString(),
    });
    expectNoSensitiveData(response.json());
    expect(response.body).not.toContain(issued.token.reveal());
    expect(String(response.headers["set-cookie"])).toBe(`${COOKIE}=${issued.token.reveal()}; Path=/; HttpOnly; SameSite=Lax`);
    expect(response.headers["cache-control"]).toBe("no-store");
    // E-mail normalizado antes do serviço; IP do servidor; sem cookie anterior.
    expect(s.loginCalls[0]).toMatchObject({ product: "vistoria", email: "ana@exemplo.test", password: "senha-correta-123", previousToken: null });
    expect(s.loginCalls[0]!.ip).toBe("127.0.0.1");
    expect(s.output()).toContain('"code":"LOGIN_SUCCEEDED"');
  });

  it("vários vínculos → seleção exigida, sem empresa nem papel", async () => {
    const s = await setup();
    const issued = await s.session(false);
    s.setLogin(async () => issuedResult(issued, { principalType: "TENANT_MEMBER", activeTenantId: null, role: null, tenantSelectionRequired: true }));
    expect((await s.postLogin({ email: "a@b.c", password: "x" })).json()).toMatchObject({
      authenticated: true,
      activeTenantId: null,
      role: null,
      tenantSelectionRequired: true,
    });
  });

  it("cookie anterior bem formado é repassado ao serviço (que só revoga se for da mesma conta)", async () => {
    const s = await setup();
    const previous = "A".repeat(43);
    await s.postLogin({ email: "a@b.c", password: "x" }, { ...json, cookie: s.cookieOf(previous) });
    expect(s.loginCalls[0]!.previousToken).toBe(previous);
    await s.postLogin({ email: "a@b.c", password: "x" }, { ...json, cookie: s.cookieOf("curto") });
    expect(s.loginCalls[1]!.previousToken).toBeNull();
  });

  it("TODA falha de credencial → o mesmo 401 genérico; o motivo só no log", async () => {
    const s = await setup();
    const reasons = [
      "account_not_found",
      "password_mismatch",
      "no_password",
      "unusable_password_hash",
      "account_inactive",
      "account_locked",
      "identity_conflict",
      "platform_admin_mfa_required",
      "no_eligible_membership",
      "session_not_created",
    ] as const;
    const bodies = new Set<string>();
    for (const reason of reasons) {
      s.setLogin(async () => ({ ok: false, kind: "invalid_credentials", reason }));
      const response = await s.postLogin({ email: "a@b.c", password: "x" }, { ...json, cookie: s.cookieOf("C".repeat(43)) });
      expect(response.statusCode).toBe(401);
      expect(response.headers["set-cookie"]).toBeUndefined();
      const { requestId: _id, ...error } = response.json().error;
      bodies.add(JSON.stringify(error));
      expect(s.output()).toContain(`"reason":"${reason}"`);
    }
    expect([...bodies]).toEqual([JSON.stringify({ code: "INVALID_CREDENTIALS", message: "E-mail ou senha inválidos." })]);
  });

  it("limite excedido → 429 RATE_LIMITED com Retry-After", async () => {
    const s = await setup();
    s.setLogin(async () => ({ ok: false, kind: "rate_limited", scope: "login_email", retryAfterMs: 61_500 }));
    const response = await s.postLogin({ email: "a@b.c", password: "x" });
    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBe("62");
    expect(response.json().error).toMatchObject({ code: "RATE_LIMITED", details: { retryAfterSeconds: 62 } });
  });

  it("hasher sobrecarregado → 503", async () => {
    const s = await setup();
    s.setLogin(async () => ({ ok: false, kind: "unavailable", reason: "password_hash_overloaded" }));
    expect((await s.postLogin({ email: "a@b.c", password: "x" })).statusCode).toBe(503);
  });

  it.each([
    ["campo extra", { email: "a@b.c", password: "x", tenantId: "00000000-0000-4000-8000-000000000001" }],
    ["papel enviado pelo cliente", { email: "a@b.c", password: "x", role: "SUPER_ADMIN" }],
    ["sem senha", { email: "a@b.c" }],
    ["sem e-mail", { password: "x" }],
    ["senha vazia", { email: "a@b.c", password: "" }],
    ["e-mail não string", { email: 1, password: "x" }],
    ["e-mail sem @ antes do domínio", { email: "@exemplo.test", password: "x" }],
    ["e-mail longo demais", { email: `${"a".repeat(320)}@x.io`, password: "x" }],
    ["senha longa demais", { email: "a@b.c", password: "x".repeat(1025) }],
  ])("%s → 400 sem chamar o serviço", async (_label, payload) => {
    const s = await setup();
    const response = await s.postLogin(payload);
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe("VALIDATION_ERROR");
    expect(s.loginService.login).not.toHaveBeenCalled();
  });

  it("logs nunca contêm e-mail nem senha", async () => {
    const s = await setup();
    await s.postLogin({ email: "segredo.pessoal@exemplo.test", password: "senha-super-secreta-777" });
    await s.postLogin({ email: "segredo.pessoal@exemplo.test", password: "senha-super-secreta-777", extra: 1 });
    expect(s.output()).not.toContain("segredo.pessoal");
    expect(s.output()).not.toContain("senha-super-secreta-777");
  });
});

describe(`POST ${LOGOUT_URL}`, () => {
  it("sessão ativa → 204, revoga pelo token do cookie e apaga o cookie com os mesmos atributos", async () => {
    const s = await setup();
    const issued = await s.session();
    const response = await s.postLogout({ ...json, cookie: s.cookieOf(issued.token.reveal()) });
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");
    expect(s.logout).toHaveBeenCalledWith("vistoria", issued.token.reveal());
    expect(String(response.headers["set-cookie"])).toBe(
      `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
    );
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("idempotente: repetido, sem cookie, malformado ou duplicado → sempre 204 com o cookie apagado", async () => {
    const s = await setup();
    const issued = await s.session();
    const cookie = s.cookieOf(issued.token.reveal());
    for (const headers of [
      { ...json, cookie },
      { ...json, cookie },
      json,
      { ...json, cookie: s.cookieOf("curto") },
      { ...json, cookie: `${cookie}; ${s.cookieOf("A".repeat(43))}` },
    ]) {
      const response = await s.postLogout(headers);
      expect(response.statusCode).toBe(204);
      expect(String(response.headers["set-cookie"])).toMatch(new RegExp(`^${COOKIE}=;`));
    }
    // Só tokens bem formados chegam ao serviço.
    expect(s.logout).toHaveBeenCalledTimes(2);
  });
});

describe(`POST ${LOGOUT_URL}: contrato do corpo`, () => {
  it("corpo com qualquer campo → 400 sem revogar; sem Content-Type JSON → 403 (CSRF)", async () => {
    const s = await setup();
    const issued = await s.session();
    const cookie = s.cookieOf(issued.token.reveal());
    expect((await s.postLogout({ ...json, cookie }, JSON.stringify({ sessionId: issued.principal.sessionId }))).statusCode).toBe(400);
    expect((await s.postLogout({ ...csrf, cookie }, "")).statusCode).toBe(403);
    expect(s.logout).not.toHaveBeenCalled();
  });
});

describe(`GET ${CURRENT_SESSION_URL}`, () => {
  it("sem cookie → { authenticated: false } (200, sem Set-Cookie)", async () => {
    const s = await setup();
    const response = await s.getSession();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ authenticated: false });
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(response.headers["cache-control"]).toBe("no-store");
  });

  it("membro com empresa ativa → estado completo, sem dados sensíveis", async () => {
    const s = await setup();
    const issued = await s.session();
    const response = await s.getSession({ cookie: s.cookieOf(issued.token.reveal()) });
    expect(response.json()).toEqual({
      authenticated: true,
      principalType: "TENANT_MEMBER",
      activeTenantId: issued.principal.activeTenantId,
      role: "SUPER_ADMIN",
      tenantSelectionRequired: false,
      mfaVerified: false,
      idleExpiresAt: issued.principal.idleExpiresAt.toISOString(),
      absoluteExpiresAt: issued.principal.absoluteExpiresAt.toISOString(),
    });
    expectNoSensitiveData(response.json());
    expect(response.body).not.toContain(issued.token.reveal());
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("membro sem empresa escolhida → seleção exigida", async () => {
    const s = await setup();
    const issued = await s.session(false);
    expect((await s.getSession({ cookie: s.cookieOf(issued.token.reveal()) })).json()).toMatchObject({
      authenticated: true,
      principalType: "TENANT_MEMBER",
      activeTenantId: null,
      role: null,
      tenantSelectionRequired: true,
    });
  });

  it("administrador sem MFA em production (loadPrincipal recusa) → não autenticado, cookie mantido", async () => {
    const s = await setup();
    const issued = await s.session();
    s.principalResults.push({ ok: false, reason: "mfa_required" });
    const response = await s.getSession({ cookie: s.cookieOf(issued.token.reveal()) });
    expect(response.json()).toEqual({ authenticated: false });
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(s.output()).toContain('"reason":"mfa_required"');
  });

  it("administrador com identidade concedida → PLATFORM_ADMIN sem empresa nem papel", async () => {
    const s = await setup();
    const issued = await s.session();
    s.principalResults.push({ ok: true, principal: { type: "PLATFORM_ADMIN", accountId: issued.principal.accountId, sessionId: issued.principal.sessionId } });
    expect((await s.getSession({ cookie: s.cookieOf(issued.token.reveal()) })).json()).toMatchObject({
      authenticated: true,
      principalType: "PLATFORM_ADMIN",
      activeTenantId: null,
      role: null,
    });
  });

  it("sessão revogada ou forjada → não autenticado e cookie apagado; malformado também", async () => {
    const s = await setup();
    const issued = await s.session();
    await s.sessions.revokeSession(issued.principal.sessionId, "logout");
    for (const token of [issued.token.reveal(), "E".repeat(43), "curto"]) {
      const response = await s.getSession({ cookie: s.cookieOf(token) });
      expect(response.json()).toEqual({ authenticated: false });
      expect(String(response.headers["set-cookie"])).toMatch(new RegExp(`^${COOKIE}=;`));
    }
  });

  it("token substituído (rotação/troca/novo login) → não autenticado SEM apagar o cookie", async () => {
    const s = await setup();
    const first = await s.session(false);
    const account = s.fake.memberships.find((m) => m.account_id === first.principal.accountId)!;
    const switched = await s.sessions.switchActiveTenant(first.principal, account.tenant_id);
    expect(switched).not.toBeNull();
    const response = await s.getSession({ cookie: s.cookieOf(first.token.reveal()) });
    expect(response.json()).toEqual({ authenticated: false });
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("isolamento: cada cookie vê só a própria sessão e empresa", async () => {
    const s = await setup();
    const a = await s.session();
    const b = await s.session();
    expect((await s.getSession({ cookie: s.cookieOf(a.token.reveal()) })).json().activeTenantId).toBe(a.principal.activeTenantId);
    expect((await s.getSession({ cookie: s.cookieOf(b.token.reveal()) })).json().activeTenantId).toBe(b.principal.activeTenantId);
    expect(a.principal.activeTenantId).not.toBe(b.principal.activeTenantId);
  });
});
