import type { FastifyInstance, FastifyRequest } from "fastify";
import { afterEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import {
  RouteAuthorizationConfigError,
  requirePlatformAdmin,
  requireTenantRole,
  type RequestAuthContext,
} from "../../server/src/modules/auth/auth-plugin.ts";
import type {
  AuthenticatedPrincipal,
  PrincipalLoader,
  PrincipalResolution,
  TenantRole,
} from "../../server/src/modules/auth/principal/load-principal.ts";
import { validateRouteAuthConfig } from "../../server/src/modules/auth/route-auth-policy.ts";
import {
  createSessionService,
  type IssuedSession,
  type SessionPrincipal,
} from "../../server/src/modules/auth/session/session-service.ts";
import {
  assertTenantScope,
  isTenantScope,
  tenantScopeOf,
  type TenantScope,
} from "../../server/src/modules/auth/tenant-scope.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.3.5.2 — helpers tipados (requireTenantRole, requirePlatformAdmin) e
 * TenantScope. Sem banco: sessões em memória e identidade decidida pelo teste
 * (o loader real está coberto em load-principal*.test.ts).
 */

const VISTORIA_ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: VISTORIA_ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const TENANT = "00000000-0000-4000-8000-0000000000b1";
const OTHER_TENANT = "00000000-0000-4000-8000-0000000000b2";
const MEMBERSHIP = "00000000-0000-4000-8000-0000000000d1";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const memberOf = (session: SessionPrincipal, role: TenantRole): AuthenticatedPrincipal => ({
  type: "TENANT_MEMBER",
  accountId: session.accountId,
  sessionId: session.sessionId,
  tenantId: TENANT,
  membershipId: MEMBERSHIP,
  role,
});

const SUPER = { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } as const;
const INSPECTOR_ONLY = { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"] } as const;
const BOTH = { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } as const;
const PLATFORM = { allow: ["PLATFORM_ADMIN"] } as const;

async function setup() {
  const config = loadConfig(ENV);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const identities = new Map<string, (session: SessionPrincipal) => PrincipalResolution>();
  const loadPrincipal = vi.fn(async (session: SessionPrincipal): Promise<PrincipalResolution> => {
    const decide = identities.get(session.accountId);
    return decide ? decide(session) : { ok: false, reason: "membership_not_found" };
  });
  const principals: PrincipalLoader = { loadPrincipal };
  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig({ ...ENV, API_LOG_LEVEL: "info" }),
    sessions,
    principals,
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);

  const route = (url: string, requirePrincipal: typeof SUPER | typeof INSPECTOR_ONLY | typeof BOTH | typeof PLATFORM, handler: (request: FastifyRequest) => unknown) =>
    app.get(`/api/v1/vistoria/${url}`, { config: { auth: { requirePrincipal } } }, async (request) => handler(request));

  // requireTenantRole
  route("super/pede-super", SUPER, (request) => requireTenantRole(request, "SUPER_ADMIN"));
  route("insp/pede-insp", INSPECTOR_ONLY, (request) => requireTenantRole(request, "INSPECTOR"));
  route("ambos/pede-super", BOTH, (request) => requireTenantRole(request, "SUPER_ADMIN"));
  route("ambos/pede-insp", BOTH, (request) => requireTenantRole(request, "INSPECTOR"));
  route("ambos/pede-ambos", BOTH, (request) => requireTenantRole(request, "SUPER_ADMIN", "INSPECTOR"));
  // Handler pede mais do que a política permite: erro de configuração.
  route("super/pede-insp", SUPER, (request) => requireTenantRole(request, "INSPECTOR"));
  route("super/pede-ambos", SUPER, (request) => requireTenantRole(request, "SUPER_ADMIN", "INSPECTOR"));
  route("plat/pede-super", PLATFORM, (request) => requireTenantRole(request, "SUPER_ADMIN"));
  // requirePlatformAdmin
  route("plat/pede-admin", PLATFORM, (request) => ({ admin: requirePlatformAdmin(request) }));
  route("ambos/pede-admin", BOTH, (request) => requirePlatformAdmin(request));
  // tenantScopeOf
  route("ambos/escopo", BOTH, (request) => {
    const scope = tenantScopeOf(request);
    return { scope, frozen: Object.isFrozen(scope), branded: isTenantScope(scope) };
  });
  route("super/escopo", SUPER, (request) => tenantScopeOf(request));
  route("plat/escopo", PLATFORM, (request) => tenantScopeOf(request));
  app.get("/api/v1/vistoria/sessao/escopo", { config: { auth: { requireSession: { reason: "teste: rota só de sessão" } } } }, async (request) =>
    tenantScopeOf(request),
  );
  app.get("/api/v1/vistoria/sessao/papel", { config: { auth: { requireSession: { reason: "teste: rota só de sessão" } } } }, async (request) =>
    requireTenantRole(request, "SUPER_ADMIN"),
  );
  app.get("/api/v1/vistoria/publico/admin", { config: { auth: { public: { reason: "teste: rota pública" } } } }, async (request) =>
    requirePlatformAdmin(request),
  );
  // Tentativas de escolher a empresa pela requisição (sem schema: nada declarado como entrada).
  app.post("/api/v1/vistoria/ambos/escopo", { config: { auth: { requirePrincipal: BOTH } } }, async (request) => tenantScopeOf(request));

  const login = async (identity: TenantRole | "PLATFORM_ADMIN" | ((session: SessionPrincipal) => PrincipalResolution)) => {
    const principalType = identity === "PLATFORM_ADMIN" ? "PLATFORM_ADMIN" : "TENANT_MEMBER";
    const issued = (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType })) as IssuedSession;
    identities.set(
      issued.principal.accountId,
      typeof identity === "function"
        ? identity
        : identity === "PLATFORM_ADMIN"
          ? (session) => ({ ok: true, principal: { type: "PLATFORM_ADMIN", accountId: session.accountId, sessionId: session.sessionId } })
          : (session) => ({ ok: true, principal: memberOf(session, identity) }),
    );
    return issued;
  };
  const cookie = (issued?: IssuedSession) => (issued ? { cookie: `${COOKIE}=${issued.token.reveal()}` } : {});
  const get = (url: string, issued?: IssuedSession, headers: Record<string, string> = {}) =>
    app.inject({ method: "GET", url: `/api/v1/vistoria/${url}`, headers: { ...cookie(issued), ...headers } });

  return { app, login, get, cookie, loadPrincipal, output: () => lines.join("") };
}

const logCodes = (output: string) =>
  output
    .split("\n")
    .filter(Boolean)
    .map((line) => (JSON.parse(line) as { code?: string }).code)
    .filter(Boolean);

// ---------------------------------------------------------------------------
// requireTenantRole
// ---------------------------------------------------------------------------

describe("requireTenantRole", () => {
  it("SUPER_ADMIN aceito quando pedido; devolve os dados validados do principal", async () => {
    const { login, get } = await setup();
    const issued = await login("SUPER_ADMIN");
    const response = await get("super/pede-super", issued);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      type: "TENANT_MEMBER",
      accountId: issued.principal.accountId,
      sessionId: issued.principal.sessionId,
      tenantId: TENANT,
      membershipId: MEMBERSHIP,
      role: "SUPER_ADMIN",
    });
  });

  it("INSPECTOR aceito quando pedido", async () => {
    const { login, get } = await setup();
    expect((await get("insp/pede-insp", await login("INSPECTOR"))).json()).toMatchObject({ role: "INSPECTOR", tenantId: TENANT });
  });

  it("papel não pedido pelo handler → 403 FORBIDDEN (o handler restringe a política), log ROLE_NOT_ALLOWED", async () => {
    const { login, get, output } = await setup();
    const inspector = await login("INSPECTOR");
    const denied = await get("ambos/pede-super", inspector);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("FORBIDDEN");
    expect(denied.headers["set-cookie"]).toBeUndefined();
    expect((await get("ambos/pede-insp", await login("SUPER_ADMIN"))).statusCode).toBe(403);
    const entries = output()
      .split("\n")
      .filter((line) => line.includes('"code":"ROLE_NOT_ALLOWED"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries[0]).toMatchObject({ role: "INSPECTOR", expected: ["SUPER_ADMIN"], route: "/api/v1/vistoria/ambos/pede-super", product: "vistoria" });
    expect(output()).not.toContain(inspector.token.reveal());
  });

  it("vários papéis pedidos: aceita qualquer um deles", async () => {
    const { login, get } = await setup();
    expect((await get("ambos/pede-ambos", await login("SUPER_ADMIN"))).json().role).toBe("SUPER_ADMIN");
    expect((await get("ambos/pede-ambos", await login("INSPECTOR"))).json().role).toBe("INSPECTOR");
  });

  it("PLATFORM_ADMIN em rota empresarial → 403 já na allowlist (o handler nem roda)", async () => {
    const { login, get, output } = await setup();
    expect((await get("ambos/pede-super", await login("PLATFORM_ADMIN"))).statusCode).toBe(403);
    expect(logCodes(output())).toContain("PRINCIPAL_NOT_ALLOWED");
    expect(logCodes(output())).not.toContain("ROUTE_AUTH_MISCONFIGURED");
  });

  it.each([
    ["papel pedido fora da política (INSPECTOR numa rota só de SUPER_ADMIN)", "super/pede-insp", "SUPER_ADMIN" as const],
    ["vários papéis, um deles fora da política", "super/pede-ambos", "SUPER_ADMIN" as const],
    ["rota de plataforma", "plat/pede-super", "PLATFORM_ADMIN" as const],
  ])("%s → erro interno de configuração (500, nunca 403)", async (_label, url, identity) => {
    const { login, get, output } = await setup();
    const response = await get(url, await login(identity));
    expect(response.statusCode).toBe(500);
    expect(response.json().error.code).toBe("INTERNAL_ERROR");
    expect(logCodes(output())).toContain("ROUTE_AUTH_MISCONFIGURED");
    expect(logCodes(output())).not.toContain("ROLE_NOT_ALLOWED");
  });

  it("rota só de sessão (sem principal validado) → erro de configuração, nunca usa a sessão como identidade", async () => {
    const { login, get, output } = await setup();
    const response = await get("sessao/papel", await login("SUPER_ADMIN"));
    expect(response.statusCode).toBe(500);
    expect(logCodes(output())).toContain("ROUTE_AUTH_MISCONFIGURED");
  });

  it("sem cookie → 401 antes do handler", async () => {
    const { get } = await setup();
    expect((await get("super/pede-super")).statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// requirePlatformAdmin
// ---------------------------------------------------------------------------

describe("requirePlatformAdmin", () => {
  it("PLATFORM_ADMIN aceito; devolve só accountId/sessionId/type, sem TenantScope", async () => {
    const { login, get } = await setup();
    const issued = await login("PLATFORM_ADMIN");
    const response = await get("plat/pede-admin", issued);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      admin: { type: "PLATFORM_ADMIN", accountId: issued.principal.accountId, sessionId: issued.principal.sessionId },
    });
  });

  it.each(["SUPER_ADMIN", "INSPECTOR"] as const)("TENANT_MEMBER (%s) recusado na rota de plataforma → 403", async (role) => {
    const { login, get } = await setup();
    expect((await get("plat/pede-admin", await login(role))).statusCode).toBe(403);
  });

  it("rota cuja política não aceita PLATFORM_ADMIN → erro interno de configuração (500)", async () => {
    const { login, get, output } = await setup();
    expect((await get("ambos/pede-admin", await login("SUPER_ADMIN"))).statusCode).toBe(500);
    expect((await get("publico/admin")).statusCode).toBe(500);
    expect(logCodes(output()).filter((code) => code === "ROUTE_AUTH_MISCONFIGURED")).toHaveLength(2);
  });

  it("não cria escopo: tenantScopeOf numa rota de plataforma é erro de configuração", async () => {
    const { login, get, output } = await setup();
    const response = await get("plat/escopo", await login("PLATFORM_ADMIN"));
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toContain("tenantId");
    expect(logCodes(output())).toContain("ROUTE_AUTH_MISCONFIGURED");
  });
});

// ---------------------------------------------------------------------------
// tenantScopeOf
// ---------------------------------------------------------------------------

describe("tenantScopeOf", () => {
  it("escopo derivado do principal TENANT_MEMBER validado: mesmos tenantId/accountId/membershipId/role; congelado", async () => {
    const { login, get } = await setup();
    const issued = await login("INSPECTOR");
    expect((await get("ambos/escopo", issued)).json()).toEqual({
      scope: { tenantId: TENANT, accountId: issued.principal.accountId, membershipId: MEMBERSHIP, role: "INSPECTOR" },
      frozen: true,
      branded: true,
    });
  });

  it("respeita os papéis da rota: INSPECTOR não obtém escopo em rota só de SUPER_ADMIN", async () => {
    const { login, get } = await setup();
    expect((await get("super/escopo", await login("SUPER_ADMIN"))).json()).toMatchObject({ role: "SUPER_ADMIN" });
    expect((await get("super/escopo", await login("INSPECTOR"))).statusCode).toBe(403);
  });

  it("PLATFORM_ADMIN não produz escopo (403 na rota empresarial; 500 se o handler de plataforma pedir escopo)", async () => {
    const { login, get } = await setup();
    const admin = await login("PLATFORM_ADMIN");
    expect((await get("ambos/escopo", admin)).statusCode).toBe(403);
    expect((await get("plat/escopo", admin)).statusCode).toBe(500);
  });

  it("sem principal empresarial não há escopo: rota só de sessão → 500; sem cookie → 401", async () => {
    const { login, get } = await setup();
    expect((await get("sessao/escopo", await login("SUPER_ADMIN"))).statusCode).toBe(500);
    expect((await get("ambos/escopo")).statusCode).toBe(401);
  });

  it("nada da requisição escolhe ou substitui a empresa (query, header, body)", async () => {
    const { app, login, get, cookie } = await setup();
    const issued = await login("SUPER_ADMIN");
    const viaQuery = await get(`ambos/escopo?tenantId=${OTHER_TENANT}&tenant_id=${OTHER_TENANT}`, issued, {
      "x-tenant-id": OTHER_TENANT,
      "tenant-id": OTHER_TENANT,
    });
    expect(viaQuery.json().scope.tenantId).toBe(TENANT);
    const viaBody = await app.inject({
      method: "POST",
      url: `/api/v1/vistoria/ambos/escopo?tenantId=${OTHER_TENANT}`,
      headers: { ...cookie(issued), "x-torres-session": issued.principal.sessionId, origin: VISTORIA_ORIGIN, "x-torres-request": "1", "content-type": "application/json", "x-tenant-id": OTHER_TENANT },
      payload: { tenantId: OTHER_TENANT, tenant_id: OTHER_TENANT, membershipId: "x", role: "SUPER_ADMIN" },
    });
    expect(viaBody.statusCode).toBe(200);
    expect(viaBody.json()).toEqual({ tenantId: TENANT, accountId: issued.principal.accountId, membershipId: MEMBERSHIP, role: "SUPER_ADMIN" });
  });

  it("o escopo acompanha o principal revalidado: mudança de papel no banco vale na requisição seguinte", async () => {
    const { login, get } = await setup();
    let role: TenantRole = "SUPER_ADMIN";
    const issued = await login((session) => ({ ok: true, principal: memberOf(session, role) }));
    expect((await get("super/escopo", issued)).statusCode).toBe(200);
    role = "INSPECTOR";
    expect((await get("super/escopo", issued)).statusCode).toBe(403);
    expect((await get("ambos/escopo", issued)).json().scope.role).toBe("INSPECTOR");
  });
});

// ---------------------------------------------------------------------------
// Unidade: requisição falsa com política VALIDADA (sem Fastify)
// ---------------------------------------------------------------------------

describe("helpers sobre requisição montada (unidade)", () => {
  function fakeRequest(auth: unknown, principal: AuthenticatedPrincipal | null) {
    const url = "/api/v1/vistoria/x";
    const authPolicy = validateRouteAuthConfig({ method: "GET", url, config: { auth } as never }, { allowCsrfExemptions: false });
    const log = { info: vi.fn(), error: vi.fn(), warn: vi.fn() };
    const context: RequestAuthContext = { product: "vistoria", session: null, principal, recentMfa: null };
    const request = { method: "GET", routeOptions: { url, config: { authPolicy } }, auth: context, log } as unknown as FastifyRequest;
    return { request, log };
  }
  const member = (role: TenantRole): AuthenticatedPrincipal => ({
    type: "TENANT_MEMBER",
    accountId: "a",
    sessionId: "s",
    tenantId: TENANT,
    membershipId: MEMBERSHIP,
    role,
  });
  const admin: AuthenticatedPrincipal = { type: "PLATFORM_ADMIN", accountId: "a", sessionId: "s" };
  const status = (fn: () => unknown) => {
    try {
      fn();
    } catch (error) {
      return error instanceof RouteAuthorizationConfigError ? "config" : (error as { statusCode?: number }).statusCode;
    }
    return "ok";
  };

  it("ausência de principal validado → 401 (helpers e escopo)", () => {
    const { request } = fakeRequest({ requirePrincipal: BOTH }, null);
    expect(status(() => requireTenantRole(request, "SUPER_ADMIN"))).toBe(401);
    expect(status(() => tenantScopeOf(request))).toBe(401);
    const platform = fakeRequest({ requirePrincipal: PLATFORM }, null);
    expect(status(() => requirePlatformAdmin(platform.request))).toBe(401);
  });

  it("principal PLATFORM_ADMIN numa política empresarial → 403 em requireTenantRole e tenantScopeOf (sem escopo)", () => {
    const { request } = fakeRequest({ requirePrincipal: BOTH }, admin);
    expect(status(() => requireTenantRole(request, "SUPER_ADMIN"))).toBe(403);
    expect(status(() => tenantScopeOf(request))).toBe(403);
  });

  it("TENANT_MEMBER numa política de plataforma → 403 em requirePlatformAdmin", () => {
    expect(status(() => requirePlatformAdmin(fakeRequest({ requirePrincipal: PLATFORM }, member("SUPER_ADMIN")).request))).toBe(403);
  });

  it("papel do principal fora da política da rota → tenantScopeOf recusa (403), não é caminho alternativo", () => {
    const { request } = fakeRequest({ requirePrincipal: SUPER }, member("INSPECTOR"));
    expect(status(() => tenantScopeOf(request))).toBe(403);
  });

  it("política forjada (não validada) → erro de configuração", () => {
    const { request } = fakeRequest({ requirePrincipal: BOTH }, member("SUPER_ADMIN"));
    (request.routeOptions.config as { authPolicy: unknown }).authPolicy = { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] };
    expect(status(() => requireTenantRole(request, "SUPER_ADMIN"))).toBe("config");
    expect(status(() => tenantScopeOf(request))).toBe("config");
  });

  it("chamadas sem tipagem: lista vazia ou papel inexistente → erro de configuração", () => {
    const { request, log } = fakeRequest({ requirePrincipal: BOTH }, member("SUPER_ADMIN"));
    const untyped = requireTenantRole as unknown as (request: FastifyRequest, ...roles: string[]) => unknown;
    expect(status(() => untyped(request))).toBe("config");
    expect(status(() => untyped(request, "PLATFORM_ADMIN"))).toBe("config");
    expect(status(() => untyped(request, "super_admin"))).toBe("config");
    expect(log.error).toHaveBeenCalledWith(expect.objectContaining({ code: "ROUTE_AUTH_MISCONFIGURED" }), expect.any(String));
  });

  it("escopo congelado: alteração lança e não muda nada; cópias e objetos forjados não são TenantScope", () => {
    const { request } = fakeRequest({ requirePrincipal: BOTH }, member("SUPER_ADMIN"));
    const scope = tenantScopeOf(request);
    expect(Object.isFrozen(scope)).toBe(true);
    expect(() => {
      (scope as { tenantId: string }).tenantId = OTHER_TENANT;
    }).toThrow(TypeError);
    expect(() => {
      (scope as unknown as Record<string, unknown>).extra = 1;
    }).toThrow(TypeError);
    expect(scope).toEqual({ tenantId: TENANT, accountId: "a", membershipId: MEMBERSHIP, role: "SUPER_ADMIN" });

    expect(isTenantScope(scope)).toBe(true);
    expect(() => assertTenantScope(scope)).not.toThrow();
    const copy = { ...scope, tenantId: OTHER_TENANT };
    const forged = { tenantId: OTHER_TENANT, accountId: "a", membershipId: MEMBERSHIP, role: "SUPER_ADMIN" };
    for (const value of [copy, forged, Object.freeze({ ...scope }), structuredClone(scope), null, "x"]) {
      expect(isTenantScope(value)).toBe(false);
      expect(() => assertTenantScope(value)).toThrow(TypeError);
    }
  });

  it("cada chamada devolve um escopo novo, independente do principal (alterar o principal depois não afeta)", () => {
    const principal = member("INSPECTOR");
    const { request } = fakeRequest({ requirePrincipal: BOTH }, principal);
    const scope = tenantScopeOf(request);
    (principal as { tenantId: string }).tenantId = OTHER_TENANT;
    expect(scope.tenantId).toBe(TENANT);
    expect(tenantScopeOf(request)).not.toBe(scope);
  });

  it("tenantScopeOf ignora argumentos extras (não há como escolher a empresa)", () => {
    const { request } = fakeRequest({ requirePrincipal: BOTH }, member("SUPER_ADMIN"));
    const untyped = tenantScopeOf as unknown as (...args: unknown[]) => TenantScope;
    expect(tenantScopeOf.length).toBe(1);
    expect(untyped(request, OTHER_TENANT, { tenantId: OTHER_TENANT }).tenantId).toBe(TENANT);
  });
});

// ---------------------------------------------------------------------------
// Tipos (verificados por api:typecheck)
// ---------------------------------------------------------------------------

describe("tipos", () => {
  it("estreitamento de papel, ausência de tenant no administrador e marca nominal do TenantScope", () => {
    // Só compilação: a função nunca é chamada.
    const checks = (request: FastifyRequest) => {
      const superAdmin = requireTenantRole(request, "SUPER_ADMIN");
      expectTypeOf(superAdmin.role).toEqualTypeOf<"SUPER_ADMIN">();
      expectTypeOf(superAdmin.type).toEqualTypeOf<"TENANT_MEMBER">();
      expectTypeOf(superAdmin.tenantId).toEqualTypeOf<string>();
      const either = requireTenantRole(request, "SUPER_ADMIN", "INSPECTOR");
      expectTypeOf(either.role).toEqualTypeOf<"SUPER_ADMIN" | "INSPECTOR">();
      // @ts-expect-error o papel foi estreitado para SUPER_ADMIN
      const wrong: "INSPECTOR" = superAdmin.role;
      // @ts-expect-error ao menos um papel é obrigatório
      requireTenantRole(request);
      // @ts-expect-error papel inexistente
      requireTenantRole(request, "ADMIN");
      // @ts-expect-error tipo de identidade não é papel
      requireTenantRole(request, "PLATFORM_ADMIN");

      const admin = requirePlatformAdmin(request);
      expectTypeOf(admin.type).toEqualTypeOf<"PLATFORM_ADMIN">();
      // @ts-expect-error administrador da plataforma não tem empresa
      void admin.tenantId;

      const scope = tenantScopeOf(request);
      // @ts-expect-error escopo é somente leitura
      scope.tenantId = OTHER_TENANT;
      // @ts-expect-error tenantScopeOf não aceita empresa como argumento
      tenantScopeOf(request, OTHER_TENANT);
      // @ts-expect-error objeto literal não é TenantScope (marca nominal)
      const forged: TenantScope = { tenantId: OTHER_TENANT, accountId: "a", membershipId: "m", role: "SUPER_ADMIN" };
      // @ts-expect-error principal não é TenantScope
      const fromPrincipal: TenantScope = superAdmin;
      return [wrong, forged, fromPrincipal];
    };
    expect(typeof checks).toBe("function");
  });
});
