import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { requirePrincipal } from "../../server/src/modules/auth/auth-plugin.ts";
import type { PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import { LIST_TENANTS_URL, SWITCH_TENANT_URL } from "../../server/src/modules/auth/session/active-tenant.routes.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.3.6.2 — rotas HTTP de seleção da empresa ativa, pela aplicação real
 * (`buildApp` + `inject`): política de rota, CSRF, sessão, validação do corpo,
 * cookie e respostas. Serviço de sessão REAL sobre o banco falso em memória
 * (mesmas regras da P1.3.6.1). O loader de identidade do teste lê o mesmo
 * banco falso a cada requisição; o loader real com PostgreSQL está em
 * active-tenant.integration.test.ts.
 */

const VISTORIA_ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: VISTORIA_ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const csrf = { origin: VISTORIA_ORIGIN, "x-torres-request": "1", "content-type": "application/json" };

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup() {
  const config = loadConfig(ENV);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const switchSpy = vi.spyOn(sessions, "switchActiveTenant");
  const listSpy = vi.spyOn(sessions, "listSelectableTenants");

  /** Identidade do teste: mesma junção sessão → vínculo → papel, relida do banco falso a cada requisição. */
  const principals: PrincipalLoader = {
    loadPrincipal: async (session: SessionPrincipal): Promise<PrincipalResolution> => {
      if (!session.activeTenantId) return { ok: false, reason: "tenant_not_selected" };
      const membership = fake.memberships.find(
        (m) => m.account_id === session.accountId && m.tenant_id === session.activeTenantId && m.status === "active",
      );
      if (!membership) return { ok: false, reason: "membership_inactive" };
      return {
        ok: true,
        principal: {
          type: "TENANT_MEMBER",
          accountId: session.accountId,
          sessionId: session.sessionId,
          tenantId: membership.tenant_id,
          membershipId: `m-${membership.tenant_id}`,
          role: membership.role,
        },
      };
    },
  };

  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig({ ...ENV, API_LOG_LEVEL: "info" }),
    sessions,
    principals,
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);
  // Rota de teste com identidade de negócio (para conferir a requisição seguinte à troca).
  app.get(
    "/api/v1/vistoria/teste/principal",
    { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } } },
    async (request) => requirePrincipal(request),
  );

  /** Conta com vínculos em A (INSPECTOR, active) e B (SUPER_ADMIN, trial); sessão sem empresa. */
  async function member() {
    const account = fake.addAccount();
    const tenantA = fake.addTenant("active");
    const tenantB = fake.addTenant("trial");
    fake.addMembership(account.id, tenantA, "INSPECTOR");
    fake.addMembership(account.id, tenantB, "SUPER_ADMIN");
    const issued = (await sessions.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    return { account, tenantA, tenantB, issued };
  }
  const cookieOf = (issued: IssuedSession | string) => `${COOKIE}=${typeof issued === "string" ? issued : issued.token.reveal()}`;
  const list = (issued?: IssuedSession | string, headers: Record<string, string> = {}) =>
    app.inject({ method: "GET", url: LIST_TENANTS_URL, headers: { ...(issued ? { cookie: cookieOf(issued) } : {}), ...headers } });
  const put = (issued: IssuedSession | string | undefined, payload: unknown, headers: Record<string, string> = csrf) =>
    app.inject({
      method: "PUT",
      url: SWITCH_TENANT_URL,
      headers: { ...(issued ? { cookie: cookieOf(issued) } : {}), ...headers },
      payload: typeof payload === "string" ? payload : JSON.stringify(payload),
    });
  const principalOf = (token: string) =>
    app.inject({ method: "GET", url: "/api/v1/vistoria/teste/principal", headers: { cookie: cookieOf(token) } });
  /** Token do `Set-Cookie` da resposta (a sessão nova). */
  const tokenFrom = (header: unknown) => new RegExp(`^${COOKIE}=([^;]+);`).exec(String(header))?.[1] ?? null;
  const snapshot = () => JSON.stringify({ sessions: fake.sessions, events: fake.authEvents });

  return { app, fake, sessions, switchSpy, listSpy, member, list, put, principalOf, tokenFrom, snapshot, output: () => lines.join("") };
}

// ---------------------------------------------------------------------------
// Política de rota e integração com o mecanismo de autenticação
// ---------------------------------------------------------------------------

describe("política das rotas de sessão", () => {
  it("as duas rotas existem na aplicação real com política explícita só de sessão (sem isenção de CSRF)", async () => {
    const { app } = await setup();
    await app.ready();
    const find = (method: string, url: string) => app.routeAuthInventory.find((route) => route.method === method && route.url === url);
    for (const [method, url] of [
      ["GET", LIST_TENANTS_URL],
      ["PUT", SWITCH_TENANT_URL],
    ] as const) {
      expect(find(method, url), `${method} ${url}`).toMatchObject({ product: "vistoria", access: "session", allow: null, roles: null });
    }
  });

  it("sem banco (serviço de sessão ausente) → 503 com cookie, 401 sem cookie", async () => {
    const app = await buildApp({ config: loadConfig(ENV), sessions: null, principals: null });
    apps.push(app);
    expect((await app.inject({ method: "GET", url: LIST_TENANTS_URL })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: LIST_TENANTS_URL, headers: { cookie: `${COOKIE}=${"A".repeat(43)}` } })).statusCode).toBe(503);
  });
});

// ---------------------------------------------------------------------------
// GET /session/tenants
// ---------------------------------------------------------------------------

describe(`GET ${LIST_TENANTS_URL}`, () => {
  it("sessão válida → 200 só com tenantId, papel e nome (P1.4.3.1) das empresas selecionáveis", async () => {
    const { fake, member, list } = await setup();
    const { account, tenantA, tenantB, issued } = await member();
    fake.addMembership(account.id, fake.addTenant("suspended"), "SUPER_ADMIN");
    fake.addMembership(account.id, fake.addTenant("active"), "INSPECTOR", "revoked");
    const response = await list(issued);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      tenants: [
        { tenantId: tenantA, role: "INSPECTOR", displayName: null },
        { tenantId: tenantB, role: "SUPER_ADMIN", displayName: null },
      ],
    });
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("sem cookie → 401 sem consultar o serviço", async () => {
    const { list, listSpy } = await setup();
    const response = await list();
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("UNAUTHORIZED");
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("cookie inválido ou sessão revogada → 401 (cookie apagado, como no mecanismo existente)", async () => {
    const { sessions, member, list, listSpy } = await setup();
    const forged = await list("A".repeat(43));
    expect(forged.statusCode).toBe(401);
    expect(String(forged.headers["set-cookie"])).toMatch(new RegExp(`^${COOKIE}=;`));
    const malformed = await list("curto");
    expect(malformed.statusCode).toBe(401);
    const { issued } = await member();
    await sessions.revokeSession(issued.principal.sessionId, "logout");
    const revoked = await list(issued);
    expect(revoked.statusCode).toBe(401);
    expect(String(revoked.headers["set-cookie"])).toMatch(new RegExp(`^${COOKIE}=;`));
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("isolamento entre contas: cada sessão vê só as próprias empresas", async () => {
    const { member, list } = await setup();
    const a = await member();
    const b = await member();
    const listA = (await list(a.issued)).json().tenants.map((t: { tenantId: string }) => t.tenantId);
    const listB = (await list(b.issued)).json().tenants.map((t: { tenantId: string }) => t.tenantId);
    expect(listA).toEqual([a.tenantA, a.tenantB]);
    expect(listB).toEqual([b.tenantA, b.tenantB]);
  });

  it("sessão de PLATFORM_ADMIN → 200 com lista vazia", async () => {
    const { fake, sessions, list } = await setup();
    const admin = (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType: "PLATFORM_ADMIN" }))!;
    expect((await list(admin)).json()).toEqual({ tenants: [] });
  });

  it("cookie de sessão do consulta não vale aqui", async () => {
    const { fake, sessions, app } = await setup();
    const customer = (await sessions.createSession({ product: "consulta", accountId: fake.addAccount().id, principalType: "CUSTOMER" }))!;
    const response = await app.inject({ method: "GET", url: LIST_TENANTS_URL, headers: { cookie: `torres_consulta_sid=${customer.token.reveal()}` } });
    expect(response.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// PUT /session/active-tenant
// ---------------------------------------------------------------------------

describe(`PUT ${SWITCH_TENANT_URL}`, () => {
  it("troca válida → 200 com a nova sessão (sem token/ids internos) e novo cookie", async () => {
    const { fake, member, put, tokenFrom } = await setup();
    const { account, tenantA, issued } = await member();
    const response = await put(issued, { tenantId: tenantA });
    expect(response.statusCode).toBe(200);

    const body = response.json();
    expect(Object.keys(body)).toEqual(["session"]);
    expect(Object.keys(body.session).sort()).toEqual(["absoluteExpiresAt", "activeTenantId", "idleExpiresAt"]);
    expect(body.session.activeTenantId).toBe(tenantA);
    expect(Date.parse(body.session.absoluteExpiresAt)).toBe(issued.principal.absoluteExpiresAt.getTime());

    const setCookie = String(response.headers["set-cookie"]);
    const token = tokenFrom(setCookie)!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(token).not.toBe(issued.token.reveal());
    expect(setCookie).toMatch(/HttpOnly/i);
    expect(setCookie).toMatch(/SameSite=/i);
    // Nada sensível na resposta.
    for (const forbidden of [token, issued.token.reveal(), issued.principal.sessionId, account.id, "hash", "familyId"]) {
      expect(response.body).not.toContain(forbidden);
    }
    expect(fake.authEvents).toHaveLength(1);
  });

  it("token anterior → 401 SEM apagar o cookie; token novo funciona", async () => {
    const { member, put, list, tokenFrom } = await setup();
    const { tenantA, issued } = await member();
    const token = tokenFrom((await put(issued, { tenantId: tenantA })).headers["set-cookie"])!;

    const stale = await list(issued);
    expect(stale.statusCode).toBe(401);
    expect(stale.headers["set-cookie"]).toBeUndefined();
    const staleSwitch = await put(issued, { tenantId: tenantA });
    expect(staleSwitch.statusCode).toBe(401);
    expect(staleSwitch.headers["set-cookie"]).toBeUndefined();

    expect((await list(token)).statusCode).toBe(200);
  });

  it("requisição seguinte: o principal tem a empresa e o papel novos; papel alterado vale na seguinte", async () => {
    const { fake, member, put, principalOf, tokenFrom } = await setup();
    const { account, tenantA, tenantB, issued } = await member();
    // Antes da troca: sem empresa ativa, sem identidade de negócio.
    expect((await principalOf(issued.token.reveal())).statusCode).toBe(401);

    const tokenA = tokenFrom((await put(issued, { tenantId: tenantA })).headers["set-cookie"])!;
    expect((await principalOf(tokenA)).json()).toMatchObject({ type: "TENANT_MEMBER", tenantId: tenantA, role: "INSPECTOR" });

    const tokenB = tokenFrom((await put(tokenA, { tenantId: tenantB })).headers["set-cookie"])!;
    expect((await principalOf(tokenB)).json()).toMatchObject({ tenantId: tenantB, role: "SUPER_ADMIN" });

    fake.memberships.find((m) => m.account_id === account.id && m.tenant_id === tenantB)!.role = "INSPECTOR";
    expect((await principalOf(tokenB)).json()).toMatchObject({ tenantId: tenantB, role: "INSPECTOR" });
  });

  it.each<[string, Record<string, string>]>([
    ["sem cabeçalhos de CSRF", {}],
    ["Origin de outro site", { ...csrf, origin: "https://atacante.test" }],
    ["Origin de outro produto", { ...csrf, origin: "http://localhost:3001" }],
    ["sem o cabeçalho x-torres-request", { origin: VISTORIA_ORIGIN, "content-type": "application/json" }],
    ["x-torres-request com valor errado", { ...csrf, "x-torres-request": "0" }],
    ["Content-Type que não é JSON", { ...csrf, "content-type": "text/plain" }],
    ["Sec-Fetch-Site cross-site", { ...csrf, "sec-fetch-site": "cross-site" }],
  ])("CSRF: %s → 403 antes de tocar a sessão; nada muda", async (_label, headers) => {
    const { member, put, switchSpy, snapshot } = await setup();
    const { tenantA, issued } = await member();
    const before = snapshot();
    const response = await put(issued, { tenantId: tenantA }, headers);
    expect(response.statusCode).toBe(403);
    expect(response.json().error.code).toBe("FORBIDDEN");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(switchSpy).not.toHaveBeenCalled();
    expect(snapshot()).toBe(before);
  });

  it("sem cookie (com CSRF válido) → 401", async () => {
    const { put, switchSpy } = await setup();
    expect((await put(undefined, { tenantId: "00000000-0000-4000-8000-000000000001" })).statusCode).toBe(401);
    expect(switchSpy).not.toHaveBeenCalled();
  });

  it.each<[string, unknown]>([
    ["UUID inválido", { tenantId: "não-é-uuid" }],
    ["UUID curto", { tenantId: "00000000-0000-4000-8000-00000000000" }],
    ["tenantId numérico", { tenantId: 123 }],
    ["tenantId nulo", { tenantId: null }],
    ["tenantId ausente", {}],
    ["corpo que é lista", [{ tenantId: "00000000-0000-4000-8000-000000000001" }]],
    ["JSON malformado", "{ tenantId: "],
  ])("%s → 400 sem chamar o serviço; nada muda", async (_label, payload) => {
    const { member, put, switchSpy, snapshot } = await setup();
    const { issued } = await member();
    const before = snapshot();
    const response = await put(issued, payload);
    expect(response.statusCode).toBe(400);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(switchSpy).not.toHaveBeenCalled();
    expect(snapshot()).toBe(before);
  });

  it.each(["accountId", "sessionId", "role", "membershipId", "principalType", "familyId", "activeTenantId", "tenant_id"])(
    "campo adicional de identidade (%s) → 400; o cliente não escolhe identidade",
    async (field) => {
      const { member, put, switchSpy, snapshot } = await setup();
      const { account, tenantA, issued } = await member();
      const before = snapshot();
      const response = await put(issued, { tenantId: tenantA, [field]: field === "role" ? "SUPER_ADMIN" : account.id });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.code).toBe("VALIDATION_ERROR");
      expect(switchSpy).not.toHaveBeenCalled();
      expect(snapshot()).toBe(before);
    },
  );

  it("empresa inexistente, de outra conta, suspensa, cancelada ou com vínculo inativo → MESMA resposta 404 genérica", async () => {
    const { fake, member, put, snapshot, output } = await setup();
    const { account, issued } = await member();
    const other = await member();
    const suspended = fake.addTenant("suspended");
    const canceled = fake.addTenant("canceled");
    const revokedLink = fake.addTenant("active");
    fake.addMembership(account.id, suspended);
    fake.addMembership(account.id, canceled);
    fake.addMembership(account.id, revokedLink, "SUPER_ADMIN", "revoked");
    const before = snapshot();

    const bodies = [];
    for (const tenantId of ["00000000-0000-4000-8000-00000000dead", other.tenantA, suspended, canceled, revokedLink]) {
      const response = await put(issued, { tenantId });
      expect(response.statusCode, tenantId).toBe(404);
      expect(response.headers["set-cookie"], tenantId).toBeUndefined();
      const { requestId: _requestId, ...error } = response.json().error;
      bodies.push(error);
      expect(response.body).not.toContain(tenantId);
    }
    expect(new Set(bodies.map((body) => JSON.stringify(body))).size).toBe(1);
    expect(bodies[0]).toEqual({ code: "TENANT_NOT_SELECTABLE", message: "Empresa indisponível para seleção." });
    expect(snapshot()).toBe(before);
    // O log também não distingue o motivo nem registra o identificador pedido.
    expect(output()).toContain('"code":"TENANT_NOT_SELECTABLE"');
    expect(output()).not.toContain(other.tenantA);
    expect(output()).not.toContain(suspended);
  });

  it("sessão de PLATFORM_ADMIN → 404 genérico (o tipo não troca de empresa)", async () => {
    const { fake, sessions, put } = await setup();
    const admin = (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType: "PLATFORM_ADMIN" }))!;
    expect((await put(admin, { tenantId: fake.addTenant() })).statusCode).toBe(404);
  });

  it("erro interno (auditoria falhou) → 500 genérico, sem mensagem interna, sem cookie, nada muda", async () => {
    const { fake, member, put, snapshot } = await setup();
    const { tenantA, issued } = await member();
    const before = snapshot();
    fake.failAudit(new Error('falha interna: relation "iam.auth_events" SELECT token_hash'));
    const response = await put(issued, { tenantId: tenantA });
    expect(response.statusCode).toBe(500);
    expect(response.json().error.code).toBe("INTERNAL_ERROR");
    expect(response.body).not.toMatch(/auth_events|token_hash|falha interna|stack/);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(snapshot()).toBe(before);
  });

  it("logs: nenhum token, cookie ou hash; sucesso registra só o código", async () => {
    const { member, put, list, tokenFrom, output } = await setup();
    const { tenantA, issued } = await member();
    const response = await put(issued, { tenantId: tenantA });
    const token = tokenFrom(response.headers["set-cookie"])!;
    await list(token);
    await list(issued);
    const log = output();
    expect(log).toContain('"code":"ACTIVE_TENANT_SWITCHED"');
    for (const secret of [token, issued.token.reveal()]) expect(log).not.toContain(secret);
    expect(log).not.toMatch(/set-cookie|torres_vistoria_sid=/i);
  });

  it("GET no endereço de troca não existe (só PUT)", async () => {
    const { member, app } = await setup();
    const { issued } = await member();
    const response = await app.inject({ method: "GET", url: SWITCH_TENANT_URL, headers: { cookie: `${COOKIE}=${issued.token.reveal()}` } });
    expect([404, 405]).toContain(response.statusCode);
  });
});
