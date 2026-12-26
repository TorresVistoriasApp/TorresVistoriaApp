import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { CURRENT_SESSION_URL, LOGIN_URL, LOGOUT_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import type { LoginService } from "../../server/src/modules/auth/login/login-service.ts";
import { EXPECTED_SESSION_HEADER } from "../../server/src/modules/auth/session/expected-session.ts";
import { LIST_TENANTS_URL, SWITCH_TENANT_URL } from "../../server/src/modules/auth/session/active-tenant.routes.ts";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service.ts";
import { hashSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * Sessão esperada (`X-Torres-Session`): aplicação real, serviço de sessão real sobre
 * o banco falso. O cookie é sempre o da sessão ATUAL do navegador; o cabeçalho, o da
 * sessão que a tela mostrava.
 */

const ORIGIN = "http://localhost:3000";
const json = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup() {
  const config = loadConfig({ NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001", API_LOG_LEVEL: "info" });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const revoke = vi.fn(async (_product: string, token: string) => {
    const row = fake.sessions.find((s) => Buffer.compare(s.token_hash, hashSessionToken(token)) === 0 && s.revoked_at === null);
    if (!row) return false;
    row.revoked_at = new Date();
    row.revoked_reason = "logout";
    return true;
  });
  const login = { login: vi.fn(async () => ({ ok: false, kind: "invalid_credentials", reason: "account_not_found" })), logout: revoke } as unknown as LoginService;
  const loadPrincipal = vi.fn(async () => ({ ok: false as const, reason: "tenant_not_selected" as const }));
  const logs: string[] = [];
  const app = await buildApp({ config, database: null, sessions, principals: { loadPrincipal }, login, logDestination: { write: (line: string) => void logs.push(line) } });
  apps.push(app);
  await app.ready();

  const tenants = [fake.addTenant("active"), fake.addTenant("active")] as const;
  const account = () => {
    const { id } = fake.addAccount();
    for (const tenant of tenants) fake.addMembership(id, tenant, "INSPECTOR");
    return id;
  };
  const enter = async (accountId: string, tenant: string = tenants[0]) =>
    (await sessions.switchActiveTenant((await sessions.createSession({ product: "vistoria", accountId, principalType: "TENANT_MEMBER" }))!.principal, tenant))!;
  const call = (method: string, url: string, cookie: IssuedSession | null, expected?: string, payload = "{}") =>
    app.inject({
      method: method as "GET",
      url,
      headers: {
        ...(method === "GET" ? {} : json),
        ...(cookie ? { cookie: `torres_vistoria_sid=${cookie.token.reveal()}` } : {}),
        ...(expected !== undefined ? { [EXPECTED_SESSION_HEADER]: expected } : {}),
      },
      ...(method === "GET" ? {} : { payload }),
    });
  const active = (issued: IssuedSession) => fake.sessions.find((s) => s.id === issued.principal.sessionId)!.revoked_at === null;
  return { app, fake, logs, sessions, login, loadPrincipal, revoke, tenants, account, enter, call, active };
}
const MISMATCH = { error: expect.objectContaining({ code: "SESSION_MISMATCH" }) };

describe("sessão esperada diferente da do cookie", () => {
  it("TODA rota com sessão recusa com 409 antes da identidade, do limite da rota e do handler", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    const b = await s.enter(s.account());
    const routes = s.app.routeAuthInventory.filter((route) => route.product === "vistoria" && route.access !== "public" && route.method !== "HEAD");
    expect(routes.length).toBeGreaterThan(10);
    const before = structuredClone(s.fake.sessions.map(({ revoked_at, active_tenant_id }) => ({ revoked_at, active_tenant_id })));
    for (const route of routes) {
      const url = route.url.replace(/:[A-Za-z]+/g, "00000000-0000-4000-8000-000000000001");
      const response = await s.call(route.method, url, b, a.principal.sessionId);
      expect(response.statusCode, `${route.method} ${route.url}`).toBe(409);
      expect(response.json()).toMatchObject(MISMATCH);
      expect(response.headers["set-cookie"], "o cookie é da outra aba").toBeUndefined();
    }
    expect(s.loadPrincipal).not.toHaveBeenCalled();
    expect(s.fake.sessions.map(({ revoked_at, active_tenant_id }) => ({ revoked_at, active_tenant_id }))).toEqual(before);
  });

  it.each([
    ["outra conta na mesma empresa", async (s: Awaited<ReturnType<typeof setup>>) => [await s.enter(s.account()), await s.enter(s.account())]],
    ["mesma conta, outra empresa", async (s: Awaited<ReturnType<typeof setup>>) => {
      const id = s.account();
      return [await s.enter(id, s.tenants[0]), await s.enter(id, s.tenants[1])];
    }],
    ["novo login da mesma conta na mesma empresa", async (s: Awaited<ReturnType<typeof setup>>) => {
      const id = s.account();
      return [await s.enter(id), await s.enter(id)];
    }],
  ])("%s: a troca de empresa pedida pela tela antiga não acontece", async (_label, sessionsOf) => {
    const s = await setup();
    const [shown, cookie] = await sessionsOf(s);
    const body = JSON.stringify({ tenantId: s.tenants[0] });
    expect((await s.call("PUT", SWITCH_TENANT_URL, cookie!, shown!.principal.sessionId, body)).statusCode).toBe(409);
    expect(s.active(cookie!)).toBe(true);
    expect((await s.call("PUT", SWITCH_TENANT_URL, cookie!, cookie!.principal.sessionId, body)).statusCode).toBe(200);
  });

  it("logout de uma tela antiga não encerra a sessão de quem entrou por outra aba", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    const b = await s.enter(s.account());
    const refused = await s.call("POST", LOGOUT_URL, b, a.principal.sessionId);
    expect(refused.statusCode).toBe(409);
    expect(refused.headers["set-cookie"]).toBeUndefined();
    expect(s.revoke).not.toHaveBeenCalled();
    expect(s.active(b)).toBe(true);

    expect((await s.call("POST", LOGOUT_URL, b, b.principal.sessionId)).statusCode).toBe(204);
    expect(s.active(b)).toBe(false);
  });
});

describe("escritas de vistoria: cabeçalho obrigatório", () => {
  const WRITES = [
    "POST /api/v1/vistoria/inspections",
    "PATCH /api/v1/vistoria/inspections/:id",
    "DELETE /api/v1/vistoria/inspections/:id",
    "POST /api/v1/vistoria/inspections/:id/archive",
    "POST /api/v1/vistoria/inspections/:id/unarchive",
    "PUT /api/v1/vistoria/inspections/:id/checklist/items", // P1.6.5
    "POST /api/v1/vistoria/inspections/:id/photos", // P1.6.7
    "DELETE /api/v1/vistoria/inspections/:id/photos/:photoId", // P1.6.7
    "PUT /api/v1/vistoria/inspections/:id/assessment", // P1.6.10
    "POST /api/v1/vistoria/inspections/:id/complete", // P1.6.10
    "POST /api/v1/vistoria/local-data/key",
    "POST /api/v1/vistoria/inspection-types", // P1.7.5
    "PATCH /api/v1/vistoria/inspection-types/:id", // P1.7.5
  ];
  const urlOf = (route: { url: string }) => route.url.replace(/:[A-Za-z]+/g, "00000000-0000-4000-8000-000000000001");

  it("é exigido em exatamente estas rotas; nenhuma escrita de negócio de empresa fica de fora", async () => {
    const s = await setup();
    const required = s.app.routeAuthInventory.filter((route) => route.expectedSessionRequired).map((route) => `${route.method} ${route.url}`);
    expect(required.sort()).toEqual([...WRITES].sort());
    const business = s.app.routeAuthInventory.filter((route) => route.allow?.includes("TENANT_MEMBER") && !["GET", "HEAD", "OPTIONS"].includes(route.method));
    expect(business.every((route) => route.expectedSessionRequired)).toBe(true);
  });

  it("uma rota de escrita NOVA já nasce exigindo, sem declarar nada; a leitura dela, não", async () => {
    const config = loadConfig({ NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" });
    const app = await buildApp({ config, database: null });
    apps.push(app);
    const auth = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"] } } as const;
    app.route({ method: ["GET", "PUT"], url: "/api/v1/vistoria/fotos", config: { auth }, handler: async () => ({}) });
    await app.ready();
    const of = (method: string) => app.routeAuthInventory.find((route) => route.url === "/api/v1/vistoria/fotos" && route.method === method);
    expect(of("PUT")?.expectedSessionRequired).toBe(true);
    expect(of("GET")?.expectedSessionRequired).toBe(false);
  });

  it("ausente: 400 EXPECTED_SESSION_REQUIRED; divergente: 409; malformado: 400; sempre antes da identidade", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    const other = await s.enter(s.account());
    for (const route of s.app.routeAuthInventory.filter((candidate) => candidate.expectedSessionRequired)) {
      const label = `${route.method} ${route.url}`;
      const missing = await s.call(route.method, urlOf(route), a);
      expect(missing.statusCode, label).toBe(400);
      expect(missing.json().error.code, label).toBe("EXPECTED_SESSION_REQUIRED");
      expect(missing.headers["set-cookie"]).toBeUndefined();
      expect((await s.call(route.method, urlOf(route), a, "x")).json().error.code, label).toBe("VALIDATION_ERROR");
      expect((await s.call(route.method, urlOf(route), a, other.principal.sessionId)).json(), label).toMatchObject(MISMATCH);
    }
    expect(s.loadPrincipal).not.toHaveBeenCalled();
  });

  it("sem cookie ou com a sessão revogada continua 401, mesmo declarando a sessão; sem CSRF continua 403", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    const url = "/api/v1/vistoria/inspections";
    expect((await s.call("POST", url, null, a.principal.sessionId)).statusCode).toBe(401);
    const withoutCsrf = await s.app.inject({ method: "POST", url, headers: { cookie: `torres_vistoria_sid=${a.token.reveal()}`, [EXPECTED_SESSION_HEADER]: a.principal.sessionId, "content-type": "application/json" }, payload: "{}" });
    expect(withoutCsrf.statusCode).toBe(403);
    await s.sessions.revokeSession(a.principal.sessionId, "user_revoked");
    expect((await s.call("POST", url, a, a.principal.sessionId)).statusCode).toBe(401);
  });

  it("leituras de vistoria e rotas da sessão continuam aceitando clientes sem o cabeçalho", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    for (const route of s.app.routeAuthInventory.filter((r) => r.product === "vistoria" && !r.expectedSessionRequired && r.access !== "public" && r.method !== "HEAD")) {
      const response = await s.call(route.method, urlOf(route), a);
      expect(response.json()?.error?.code, `${route.method} ${route.url}`).not.toBe("EXPECTED_SESSION_REQUIRED");
    }
  });
});

describe("a identidade vem só do cookie", () => {
  it("o id da sessão não autentica: sem cookie é 401, e com o próprio id nada se ganha", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    expect((await s.call("GET", LIST_TENANTS_URL, null, a.principal.sessionId)).statusCode).toBe(401);
    const mine = await s.call("GET", LIST_TENANTS_URL, a, a.principal.sessionId.toUpperCase());
    expect(mine.statusCode).toBe(200);
    expect(mine.json()).toEqual((await s.call("GET", LIST_TENANTS_URL, a)).json());
  });

  it("depois do logout, da revogação ou da troca de empresa o id deixa de valer, mesmo com o cookie antigo", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    await s.sessions.revokeSession(a.principal.sessionId, "user_revoked");
    expect((await s.call("GET", LIST_TENANTS_URL, a, a.principal.sessionId)).statusCode).toBe(401);
    // Logout repetido continua idempotente.
    expect((await s.call("POST", LOGOUT_URL, a, a.principal.sessionId)).statusCode).toBe(204);

    const b = await s.enter(s.account());
    const next = (await s.sessions.switchActiveTenant(b.principal, s.tenants[1]))!;
    expect(next.principal.sessionId).not.toBe(b.principal.sessionId);
    expect((await s.call("GET", LIST_TENANTS_URL, next, b.principal.sessionId)).statusCode).toBe(409);
  });

  it("a renovação por inatividade mantém o id", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    s.fake.sessions.find((row) => row.id === a.principal.sessionId)!.last_seen_at = new Date(Date.now() - 60 * 60_000);
    expect((await s.call("GET", LIST_TENANTS_URL, a, a.principal.sessionId)).statusCode).toBe(200);
    expect((await s.call("GET", LIST_TENANTS_URL, a, a.principal.sessionId)).statusCode).toBe(200);
  });
});

describe("compatibilidade e CSRF", () => {
  it("sem o cabeçalho, tudo como antes; as rotas que descobrem ou criam a sessão não o conferem", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    const other = (await s.enter(s.account())).principal.sessionId;
    expect((await s.call("GET", LIST_TENANTS_URL, a)).statusCode).toBe(200);
    expect((await s.call("GET", CURRENT_SESSION_URL, a, other)).statusCode).toBe(200);
    const login = await s.call("POST", LOGIN_URL, a, other, JSON.stringify({ email: "a@b.test", password: "x" }));
    expect(login.statusCode).toBe(401);
    expect((await s.call("POST", LOGOUT_URL, a)).statusCode).toBe(204);
  });

  it.each(["", "x", "1", `${"0".repeat(8)}-0000-4000-8000-000000000001, ${"0".repeat(8)}-0000-4000-8000-000000000001`, "' OR 1=1 --"])("valor malformado ou repetido (%j): 400, nunca ignorado", async (value) => {
    const s = await setup();
    const a = await s.enter(s.account());
    for (const [method, url] of [["GET", LIST_TENANTS_URL], ["POST", LOGOUT_URL]] as const) {
      expect((await s.call(method, url, a, value)).statusCode, url).toBe(400);
    }
    expect(s.active(a)).toBe(true);
  });

  it("não substitui nem enfraquece o CSRF: origem estranha e falta de marca continuam 403, antes da sessão", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    const cookie = `torres_vistoria_sid=${a.token.reveal()}`;
    const own = { [EXPECTED_SESSION_HEADER]: a.principal.sessionId, cookie, "content-type": "application/json" };
    for (const headers of [{ ...own, origin: "https://atacante.test", "x-torres-request": "1" }, { ...own, origin: ORIGIN }]) {
      expect((await s.app.inject({ method: "POST", url: LOGOUT_URL, headers, payload: "{}" })).statusCode).toBe(403);
    }
    expect(s.active(a)).toBe(true);
  });

  it("os ids de sessão não vão para o log da recusa", async () => {
    const s = await setup();
    const a = await s.enter(s.account());
    const b = await s.enter(s.account());
    await s.call("GET", LIST_TENANTS_URL, b, a.principal.sessionId);
    const output = s.logs.join("");
    expect(output).toContain("SESSION_MISMATCH");
    expect(output).not.toContain(a.principal.sessionId);
    expect(output).not.toContain(b.principal.sessionId);
  });
});
