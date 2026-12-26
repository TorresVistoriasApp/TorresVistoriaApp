import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app";
import { loadConfig, type RuntimeEnv } from "../../server/src/config/env";
import type { LoginInput, LoginResult, LoginService } from "../../server/src/modules/auth/login/login-service";
import {
  decidePrincipal,
  principalPolicyFor,
  type PrincipalFactsRow,
  type PrincipalLoader,
} from "../../server/src/modules/auth/principal/load-principal";
import { createSessionIdentityService } from "../../server/src/modules/auth/session/session-identity";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service";
import { createFakeSessionDb } from "../server/support/fake-session-db";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import { createTorresAuthApi, torresTenantListSchema } from "@/infra/torres-api/auth-api";
import { TorresApiError } from "@/infra/torres-api/errors";
import { PRODUCTION_REQUIRED } from "../server/support/production-env.ts";

/**
 * P1.4.2 — contrato frontend × backend REAL, sem rede nem serviço externo.
 *
 * O cliente do frontend (`createTorresAuthApi`) fala com a aplicação Fastify
 * real (`buildApp`), via um `fetch` que traduz para `app.inject` e imita o
 * navegador: acrescenta `Origin` nas escritas (o cliente nunca o define) e
 * mantém um pote de cookies a partir do `Set-Cookie`. Se o cliente errar
 * cabeçalho CSRF, corpo, caminho ou schema, estes testes falham.
 *
 * O serviço de login do backend é um dublê (a lógica real, com PostgreSQL,
 * está em tests/server/login.integration.test.ts); rotas, plugin de
 * autenticação, CSRF, schemas, cookies e serviço de sessão são os reais.
 */

const FRONT_ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: FRONT_ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

/** `fetch` de "navegador" sobre `app.inject`. */
function browserFetch(app: FastifyInstance, options: { origin?: string } = {}) {
  const jar = new Map<string, string>();
  const fetch: FetchLike = async (url, init) => {
    expect(url.startsWith("/api/v1/")).toBe(true);
    const method = (init.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = { ...(init.headers as Record<string, string>) };
    if (method !== "GET") headers.origin = options.origin ?? FRONT_ORIGIN; // o navegador define, não o cliente
    if (init.credentials === "include" && jar.size > 0) headers.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
    const response = await app.inject({ method: method as "GET", url, headers, ...(init.body !== undefined ? { payload: String(init.body) } : {}) });

    const setCookie = response.headers["set-cookie"];
    for (const line of setCookie === undefined ? [] : Array.isArray(setCookie) ? setCookie : [String(setCookie)]) {
      const [pair, ...attributes] = line.split(";");
      const [name, value] = [pair!.slice(0, pair!.indexOf("=")), pair!.slice(pair!.indexOf("=") + 1)];
      if (attributes.some((a) => /max-age=0/i.test(a.trim())) || value === "") jar.delete(name);
      else jar.set(name, value);
    }
    const outHeaders = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined || key === "set-cookie") continue;
      outHeaders.set(key, Array.isArray(value) ? value.join(", ") : String(value));
    }
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode, headers: outHeaders });
  };
  return { fetch, jar };
}

async function setup(options: { origin?: string } = {}) {
  const config = loadConfig(ENV);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const logins: LoginInput[] = [];
  let next: () => Promise<LoginResult> = async () => ({ ok: false, kind: "invalid_credentials", reason: "password_mismatch" });
  const login: LoginService = {
    login: async (input) => {
      logins.push(input);
      return next();
    },
    logout: async (product, token) => {
      const resolved = await sessions.resolveSession(product, token);
      return resolved.ok ? sessions.revokeSession(resolved.principal.sessionId, "logout") : false;
    },
  };
  const principals: PrincipalLoader = {
    loadPrincipal: async (session) =>
      session.activeTenantId
        ? {
            ok: true,
            principal: {
              type: "TENANT_MEMBER",
              accountId: session.accountId,
              sessionId: session.sessionId,
              tenantId: session.activeTenantId,
              membershipId: "00000000-0000-4000-8000-0000000000d1",
              role: "INSPECTOR",
            },
          }
        : { ok: false, reason: "tenant_not_selected" },
  };
  const identityDb = {
    query: async (_text: string, [sessionId, accountId]: unknown[] = []) => {
      const row = fake.sessions.find((session) => session.id === sessionId && session.account_id === accountId && session.revoked_at === null);
      return {
        rows: row ? [{ account_id: accountId, email: "conta@exemplo.test", tenant_id: row.active_tenant_id, tenant_display_name: null }] : [],
        rowCount: row ? 1 : 0,
      };
    },
  } as Parameters<typeof createSessionIdentityService>[0]["db"];
  const app = await buildApp({
    config,
    sessions,
    principals,
    login,
    sessionIdentity: createSessionIdentityService({ db: identityDb, principals }),
  });
  apps.push(app);

  async function memberSession(): Promise<IssuedSession> {
    const account = fake.addAccount();
    const tenant = fake.addTenant("active");
    fake.addMembership(account.id, tenant, "INSPECTOR");
    fake.addMembership(account.id, fake.addTenant("active"), "SUPER_ADMIN");
    const created = (await sessions.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    return (await sessions.switchActiveTenant(created.principal, tenant))!;
  }

  const browser = browserFetch(app, options);
  const api = createTorresAuthApi(createTorresApiClient({ baseUrl: "", fetch: browser.fetch }));
  return { api, jar: browser.jar, fake, logins, memberSession, setLogin: (fn: typeof next) => void (next = fn) };
}

async function rejection(promise: Promise<unknown>): Promise<TorresApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TorresApiError);
    return error as TorresApiError;
  }
  throw new Error("deveria ter lançado");
}

describe("contrato do frontend com o backend real", () => {
  it("login → logout → sessão: o ciclo completo passa pelo CSRF e pelos schemas reais", async () => {
    const s = await setup();
    const issued = await s.memberSession();
    s.setLogin(async () => ({
      ok: true,
      issued,
      identity: { principalType: "TENANT_MEMBER", activeTenantId: issued.principal.activeTenantId!, role: "INSPECTOR", tenantSelectionRequired: false },
      previousRevoked: false,
      rehash: "not_needed",
    }));

    expect(await s.api.getSession()).toEqual({ authenticated: false });

    const session = await s.api.login({ email: "  Ana@Exemplo.test ", password: "senha-correta-123" });
    expect(session).toMatchObject({ authenticated: true, principalType: "TENANT_MEMBER", activeTenantId: issued.principal.activeTenantId, role: "INSPECTOR" });
    // O backend recebeu exatamente o contrato (e normalizou o e-mail).
    expect(s.logins[0]).toMatchObject({ email: "ana@exemplo.test", password: "senha-correta-123" });
    // Cookie HttpOnly guardado só pelo "navegador".
    expect(s.jar.get(COOKIE)).toBe(issued.token.reveal());

    expect(await s.api.getSession()).toMatchObject({ authenticated: true, activeTenantId: issued.principal.activeTenantId, role: "INSPECTOR" });

    await s.api.logout();
    expect(s.jar.has(COOKIE)).toBe(false);
    expect(await s.api.getSession()).toEqual({ authenticated: false });
    // Logout repetido continua confirmado (204 idempotente do backend).
    await expect(s.api.logout()).resolves.toBeUndefined();
  });

  it("identidade da sessão (P1.5.3.1): resposta real aceita pelo schema do frontend; 401 depois do logout", async () => {
    const s = await setup();
    const issued = await s.memberSession();
    expect((await rejection(s.api.getIdentity())).kind).toBe("unauthorized");
    s.jar.set(COOKIE, issued.token.reveal());
    expect(await s.api.getIdentity()).toEqual({
      session: { id: issued.principal.sessionId },
      account: { id: issued.principal.accountId, email: "conta@exemplo.test", name: null },
      tenant: { id: issued.principal.activeTenantId, displayName: null, role: "INSPECTOR" },
    });
    await s.api.logout();
    expect((await rejection(s.api.getIdentity())).kind).toBe("unauthorized");
  });

  it("conta com MFA: a resposta real do backend é aceita pelo schema do frontend, e nenhuma sessão é criada", async () => {
    const s = await setup();
    s.setLogin(async () => ({
      ok: false,
      kind: "mfa_required",
      challenge: { token: { reveal: () => "A".repeat(43) }, expiresAt: new Date(Date.now() + 60_000) },
      rehash: "not_needed",
    }) as unknown as LoginResult);
    expect(await s.api.login({ email: "conta@exemplo.test", password: "x" })).toMatchObject({ authenticated: false, mfaRequired: true });
    expect(s.jar.has(COOKIE)).toBe(false);
    expect(await s.api.getSession()).toEqual({ authenticated: false });
  });

  it("sessão sem empresa escolhida → seleção exigida, aceita pelo schema do frontend", async () => {
    const s = await setup();
    const account = s.fake.addAccount();
    s.fake.addMembership(account.id, s.fake.addTenant("active"));
    s.fake.addMembership(account.id, s.fake.addTenant("active"));
    // Sessão sem empresa criada diretamente e colocada no pote de cookies.
    const sessions = createSessionService({ db: s.fake.db, config: loadConfig(ENV).session, environment: "test" });
    const issued = (await sessions.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    s.jar.set(COOKIE, issued.token.reveal());
    expect(await s.api.getSession()).toMatchObject({ authenticated: true, activeTenantId: null, role: null, tenantSelectionRequired: true });
  });

  it("credenciais inválidas → unauthorized INVALID_CREDENTIALS com a mensagem genérica real", async () => {
    const s = await setup();
    expect(await rejection(s.api.login({ email: "a@b.c", password: "x" }))).toMatchObject({
      kind: "unauthorized",
      status: 401,
      code: "INVALID_CREDENTIALS",
      message: "E-mail ou senha inválidos.",
    });
    expect(s.jar.size).toBe(0);
  });

  it("limite → rate_limited com Retry-After real", async () => {
    const s = await setup();
    s.setLogin(async () => ({ ok: false, kind: "rate_limited", scope: "login_email", retryAfterMs: 30_000 }));
    expect(await rejection(s.api.login({ email: "a@b.c", password: "x" }))).toMatchObject({ kind: "rate_limited", status: 429, retryAfterSeconds: 30 });
  });

  it("origem fora da allowlist do backend → forbidden (CSRF real), sem chegar ao serviço", async () => {
    const s = await setup({ origin: "https://malicioso.exemplo.test" });
    expect((await rejection(s.api.login({ email: "a@b.c", password: "x" }))).kind).toBe("forbidden");
    expect((await rejection(s.api.logout())).kind).toBe("forbidden");
    expect(s.logins).toHaveLength(0);
  });

  it("validação real do backend (e-mail fora da política) → validation", async () => {
    const s = await setup();
    expect(await rejection(s.api.login({ email: "@sem-usuario.test", password: "x" }))).toMatchObject({ kind: "validation", status: 400 });
  });

  it("backend sem banco → unavailable (503) no login", async () => {
    const app = await buildApp({ config: loadConfig(ENV), sessions: null, principals: null, login: null });
    apps.push(app);
    const api = createTorresAuthApi(createTorresApiClient({ baseUrl: "", fetch: browserFetch(app).fetch }));
    expect(await rejection(api.login({ email: "a@b.c", password: "x" }))).toMatchObject({ kind: "unavailable", status: 503 });
  });
});

describe("contrato da listagem de empresas (P1.4.3.2)", () => {
  /** Conta com duas empresas (nome preenchido e nulo) e uma empresa de OUTRA conta, com nome. */
  function seed(fake: ReturnType<typeof createFakeSessionDb>) {
    const account = fake.addAccount();
    const named = fake.addTenant("active", "Vistorias São João & Cia.");
    const unnamed = fake.addTenant("trial");
    fake.addMembership(account.id, named, "INSPECTOR");
    fake.addMembership(account.id, unnamed, "SUPER_ADMIN");
    fake.addMembership(fake.addAccount().id, fake.addTenant("active", "Empresa Alheia"));
    return { account, named, unnamed };
  }

  it("login → listTenants → logout: resposta real aceita pelo schema do frontend; isolamento entre contas; 401 depois do logout", async () => {
    const s = await setup();
    const { account, named, unnamed } = seed(s.fake);
    const sessions = createSessionService({ db: s.fake.db, config: loadConfig(ENV).session, environment: "test" });
    const issued = (await sessions.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    s.setLogin(async () => ({
      ok: true,
      issued,
      identity: { principalType: "TENANT_MEMBER", activeTenantId: null, role: null, tenantSelectionRequired: true },
      previousRevoked: false,
      rehash: "not_needed",
    }));

    await s.api.login({ email: "ana@exemplo.test", password: "senha-correta-123" });
    const tenants = await s.api.listTenants();
    // A resposta REAL do backend passou pelo schema do frontend (listTenants faz o parse) e bate com ele de novo.
    expect(torresTenantListSchema.safeParse({ tenants }).success).toBe(true);
    expect(tenants).toEqual([
      { tenantId: named, role: "INSPECTOR", displayName: "Vistorias São João & Cia." },
      { tenantId: unnamed, role: "SUPER_ADMIN", displayName: null },
    ]);
    expect(JSON.stringify(tenants)).not.toContain("Empresa Alheia");

    await s.api.logout();
    expect(await rejection(s.api.listTenants())).toMatchObject({ kind: "unauthorized", status: 401 });
  });

  it("sem sessão → unauthorized 401 (não é lista vazia)", async () => {
    const s = await setup();
    expect(await rejection(s.api.listTenants())).toMatchObject({ kind: "unauthorized", status: 401, code: "UNAUTHORIZED" });
  });

  it("production: empresa SUPER_ADMIN sem MFA fica fora da lista real; com MFA no banco, aparece", async () => {
    const PROD_ORIGIN = "https://vistoria.exemplo.test";
    const config = loadConfig({
      NODE_ENV: "production",
      ...PRODUCTION_REQUIRED,
      DATABASE_TLS: "verify",
      DATABASE_URL: "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste",
      AUTH_VISTORIA_ORIGINS: PROD_ORIGIN,
      AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
      AUTH_RATE_LIMIT_HMAC_KEY: "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx",
    });
    const fake = createFakeSessionDb(Date.now());
    const sessions = createSessionService({ db: fake.db, config: config.session, environment: "production" });
    const app = await buildApp({ config, database: null, sessions, principals: null, login: null });
    apps.push(app);
    const { account, named, unnamed } = seed(fake);
    const issued = (await sessions.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    const browser = browserFetch(app, { origin: PROD_ORIGIN });
    browser.jar.set("__Host-torres_vistoria_sid", issued.token.reveal());
    const api = createTorresAuthApi(createTorresApiClient({ baseUrl: "", fetch: browser.fetch }));

    expect(await api.listTenants()).toEqual([{ tenantId: named, role: "INSPECTOR", displayName: "Vistorias São João & Cia." }]);
    fake.sessions.find((row) => row.id === issued.principal.sessionId)!.mfa_verified_at = new Date();
    expect((await api.listTenants()).map((t) => t.tenantId)).toEqual([named, unnamed]);
  });
});

describe("contrato da troca de empresa (P1.4.3.3)", () => {
  const PROFILES = {
    test: { env: ENV, origin: FRONT_ORIGIN, cookie: COOKIE },
    production: {
      env: {
        NODE_ENV: "production",
      ...PRODUCTION_REQUIRED,
        DATABASE_TLS: "verify",
        DATABASE_URL: "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste",
        AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
        AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
        AUTH_RATE_LIMIT_HMAC_KEY: "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx",
      },
      origin: "https://vistoria.exemplo.test",
      cookie: "__Host-torres_vistoria_sid",
    },
  } as const;

  /**
   * Aplicação real com o serviço de sessão REAL e a identidade decidida pelo
   * `decidePrincipal` REAL (política do ambiente), sobre fatos relidos do banco
   * falso a cada requisição: o papel vem do vínculo da empresa ativa.
   */
  async function realApp(environment: Extract<RuntimeEnv, "test" | "production"> = "test", origin?: string) {
    const profile = PROFILES[environment];
    const config = loadConfig(profile.env);
    const fake = createFakeSessionDb(Date.now());
    const sessions = createSessionService({ db: fake.db, config: config.session, environment });
    const policy = principalPolicyFor(environment);
    const principals: PrincipalLoader = {
      loadPrincipal: async (session) => {
        const row = fake.sessions.find((x) => x.id === session.sessionId && x.account_id === session.accountId);
        const m = row?.active_tenant_id ? fake.memberships.find((x) => x.account_id === row.account_id && x.tenant_id === row.active_tenant_id) : undefined;
        const facts: PrincipalFactsRow | undefined = row && {
          principal_type: row.principal_type,
          active_tenant_id: row.active_tenant_id,
          mfa_verified_at: row.mfa_verified_at,
          session_active: row.revoked_at === null,
          account_status: fake.accounts.get(row.account_id)?.status ?? "disabled",
          platform_admin_status: fake.platformAdmins.get(row.account_id) ?? null,
          has_active_membership: fake.memberships.some((x) => x.account_id === row.account_id && x.status === "active"),
          membership_id: m ? `m-${m.tenant_id}` : null,
          membership_role: m?.role ?? null,
          membership_status: m?.status ?? null,
          tenant_id: m?.tenant_id ?? null,
          tenant_status: m ? (fake.tenants.get(m.tenant_id) ?? null) : null,
        };
        return decidePrincipal(session, facts, policy);
      },
    };
    const app = await buildApp({ config, database: null, sessions, principals, login: null });
    apps.push(app);

    /** Conta com A (INSPECTOR) e B (SUPER_ADMIN), sessão ainda sem empresa, cookie no pote do "navegador". */
    const account = fake.addAccount();
    const a = fake.addTenant("active", "Empresa A");
    const b = fake.addTenant("active", "Empresa B");
    fake.addMembership(account.id, a, "INSPECTOR");
    fake.addMembership(account.id, b, "SUPER_ADMIN");
    const issued = (await sessions.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    const browser = browserFetch(app, { origin: origin ?? profile.origin });
    browser.jar.set(profile.cookie, issued.token.reveal());
    const api = createTorresAuthApi(createTorresApiClient({ baseUrl: "", fetch: browser.fetch }));

    /** Outro "navegador" com um cookie dado (para provar que o token antigo não vale). */
    const withToken = (token: string) => {
      const other = browserFetch(app, { origin: profile.origin });
      other.jar.set(profile.cookie, token);
      return createTorresAuthApi(createTorresApiClient({ baseUrl: "", fetch: other.fetch }));
    };
    return { fake, issued, jar: browser.jar, cookie: profile.cookie, api, withToken, a, b };
  }

  it("troca válida: cookie substituído no pote; getSession mostra empresa e papel novos; token antigo não autentica", async () => {
    const s = await realApp();
    expect(await s.api.getSession()).toMatchObject({ authenticated: true, tenantSelectionRequired: true, activeTenantId: null });
    expect((await s.api.listTenants()).map((t) => t.tenantId)).toEqual([s.a, s.b]);

    const oldToken = s.issued.token.reveal();
    const switched = await s.api.switchTenant(s.b);
    expect(switched.activeTenantId).toBe(s.b);
    expect(Object.keys(switched).sort()).toEqual(["absoluteExpiresAt", "activeTenantId", "idleExpiresAt"]);
    const newToken = s.jar.get(s.cookie);
    expect(newToken).toBeDefined();
    expect(newToken).not.toBe(oldToken);
    expect(await s.api.getSession()).toMatchObject({ authenticated: true, activeTenantId: s.b, role: "SUPER_ADMIN", tenantSelectionRequired: false });

    // O token antigo foi substituído: não autentica mais.
    expect(await s.withToken(oldToken).getSession()).toEqual({ authenticated: false });

    // Nova troca: o papel acompanha o vínculo da nova empresa.
    await s.api.switchTenant(s.a);
    expect(await s.api.getSession()).toMatchObject({ activeTenantId: s.a, role: "INSPECTOR" });
  });

  it("empresa de outra conta → not_found TENANT_NOT_SELECTABLE; cookie e sessão inalterados", async () => {
    const s = await realApp();
    const foreign = s.fake.addTenant("active", "Empresa Alheia");
    s.fake.addMembership(s.fake.addAccount().id, foreign);
    const before = s.jar.get(s.cookie);
    expect(await rejection(s.api.switchTenant(foreign))).toMatchObject({ kind: "not_found", status: 404, code: "TENANT_NOT_SELECTABLE" });
    expect(s.jar.get(s.cookie)).toBe(before);
    expect(await s.api.getSession()).toMatchObject({ authenticated: true, tenantSelectionRequired: true });
  });

  it("sem sessão → unauthorized", async () => {
    const s = await realApp();
    s.jar.clear();
    expect(await rejection(s.api.switchTenant(s.a))).toMatchObject({ kind: "unauthorized", status: 401 });
  });

  it("origem fora da allowlist → forbidden (CSRF real); nada muda", async () => {
    const s = await realApp("test", "https://malicioso.exemplo.test");
    const before = s.jar.get(s.cookie);
    expect(await rejection(s.api.switchTenant(s.a))).toMatchObject({ kind: "forbidden", status: 403 });
    expect(s.jar.get(s.cookie)).toBe(before);
    expect(s.fake.authEvents.filter((e) => e.event === "tenant_switched")).toHaveLength(0);
  });

  it("production: SUPER_ADMIN sem MFA → not_found; INSPECTOR troca normalmente", async () => {
    const s = await realApp("production");
    expect(await rejection(s.api.switchTenant(s.b))).toMatchObject({ kind: "not_found", code: "TENANT_NOT_SELECTABLE" });
    expect(s.fake.authEvents.filter((e) => e.event === "tenant_switched")).toHaveLength(0);
    await s.api.switchTenant(s.a);
    expect(await s.api.getSession()).toMatchObject({ authenticated: true, activeTenantId: s.a, role: "INSPECTOR" });
  });
});
