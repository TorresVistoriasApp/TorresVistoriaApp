import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app";
import { loadConfig } from "../../server/src/config/env";
import type { LoginInput, LoginResult, LoginService } from "../../server/src/modules/auth/login/login-service";
import type { PrincipalLoader } from "../../server/src/modules/auth/principal/load-principal";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service";
import { createFakeSessionDb } from "../server/support/fake-session-db";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import { createTorresAuthApi, torresTenantListSchema } from "@/infra/torres-api/auth-api";
import { TorresApiError } from "@/infra/torres-api/errors";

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
  const app = await buildApp({ config, sessions, principals, login });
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
