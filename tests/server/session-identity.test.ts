import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type RuntimeEnv } from "../../server/src/config/env.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import { decidePrincipal, principalPolicyFor, type PrincipalFactsRow, type PrincipalLoader } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionIdentityService, LOAD_SESSION_IDENTITY_SQL } from "../../server/src/modules/auth/session/session-identity.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";

/**
 * P1.5.3.1 — `GET /api/v1/vistoria/session/identity`.
 *
 * Aplicação real (`buildApp` + `inject`), serviço de sessão real sobre o banco
 * falso e decisão de identidade real (`decidePrincipal`). O SQL contra PostgreSQL
 * está em session-tenants-display-name.integration.test.ts.
 */

const PROFILES = {
  test: {
    env: { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: "http://localhost:3000", AUTH_CONSULTA_ORIGINS: "http://localhost:3001" },
    cookie: "torres_vistoria_sid",
  },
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
    cookie: "__Host-torres_vistoria_sid",
  },
} as const;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(environment: Extract<RuntimeEnv, "test" | "production"> = "test", withService = true) {
  const profile = PROFILES[environment];
  const config = loadConfig(profile.env);
  const fake = createFakeSessionDb(Date.now());
  const emails = new Map<string, string>();
  const logs: string[] = [];
  const sessions = createSessionService({ db: fake.db, config: config.session, environment });
  /** Roda entre a autorização e a leitura dos dados (corridas). */
  let between: (() => void) | null = null;

  const principals: PrincipalLoader = {
    loadPrincipal: async (session) => {
      const row = fake.sessions.find((s) => s.id === session.sessionId && s.account_id === session.accountId);
      const membership = fake.memberships.find((m) => m.account_id === row?.account_id && m.tenant_id === row?.active_tenant_id);
      const facts: PrincipalFactsRow | undefined = row && {
        principal_type: row.principal_type,
        active_tenant_id: row.active_tenant_id,
        mfa_verified_at: row.mfa_verified_at,
        session_active: row.revoked_at === null,
        account_status: fake.accounts.get(row.account_id)?.status ?? "disabled",
        platform_admin_status: fake.platformAdmins.get(row.account_id) ?? null,
        has_active_membership: fake.memberships.some((m) => m.account_id === row.account_id && m.status === "active"),
        membership_id: membership ? "m" : null,
        membership_role: membership?.role ?? null,
        membership_status: membership?.status ?? null,
        tenant_id: membership?.tenant_id ?? null,
        tenant_status: membership ? (fake.tenants.get(membership.tenant_id) ?? null) : null,
      };
      const decided = decidePrincipal(session, facts, principalPolicyFor(environment));
      between?.();
      return decided;
    },
  };

  /** Mesmas condições de LOAD_SESSION_IDENTITY_SQL. */
  const db = {
    query: async (text: string, values: unknown[] = []) => {
      if (text !== LOAD_SESSION_IDENTITY_SQL) throw new Error("SQL inesperado");
      const [sessionId, accountId] = values as [string, string];
      const row = fake.sessions.find((s) => s.id === sessionId && s.account_id === accountId && s.revoked_at === null);
      if (!row || fake.accounts.get(accountId)?.status !== "active") return { rows: [], rowCount: 0 };
      const membership = fake.memberships.find((m) => m.account_id === accountId && m.tenant_id === row.active_tenant_id && m.status === "active");
      return {
        rows: [
          {
            account_id: accountId,
            email: emails.get(accountId),
            tenant_id: membership?.tenant_id ?? null,
            tenant_display_name: membership ? (fake.tenantNames.get(membership.tenant_id) ?? null) : null,
          },
        ],
        rowCount: 1,
      };
    },
  } as Parameters<typeof createSessionIdentityService>[0]["db"];

  const app = await buildApp({
    config,
    database: null,
    sessions,
    principals,
    sessionIdentity: withService ? createSessionIdentityService({ db, principals }) : null,
    logDestination: { write: (line: string) => void logs.push(line) },
  });
  apps.push(app);

  function account(email: string) {
    const created = fake.addAccount();
    emails.set(created.id, email);
    return created.id;
  }
  async function sessionFor(accountId: string, tenantId: string | null = null, principalType: "TENANT_MEMBER" | "PLATFORM_ADMIN" = "TENANT_MEMBER") {
    const issued = (await sessions.createSession({ product: "vistoria", accountId, principalType }))!;
    fake.sessions.find((s) => s.id === issued.principal.sessionId)!.active_tenant_id = tenantId;
    return issued;
  }
  const rowOf = (issued: IssuedSession) => fake.sessions.find((s) => s.id === issued.principal.sessionId)!;
  const get = (issued?: IssuedSession | string, suffix = "", headers: Record<string, string> = {}) =>
    app.inject({
      method: "GET",
      url: `${SESSION_IDENTITY_URL}${suffix}`,
      headers: { ...headers, ...(issued ? { cookie: `${profile.cookie}=${typeof issued === "string" ? issued : issued.token.reveal()}` } : {}) },
    });
  return { fake, logs, account, sessionFor, rowOf, get, onBetween: (fn: () => void) => void (between = fn) };
}

describe("GET /session/identity", () => {
  it("membro de empresa: conta, e-mail, nome nulo explícito e empresa ativa com o papel; sem cache", async () => {
    const { fake, account, sessionFor, get } = await setup();
    const id = account("conta.um@exemplo.test");
    const tenantId = fake.addTenant("active", "Vistorias São João");
    fake.addMembership(id, tenantId, "SUPER_ADMIN");
    const issued = await sessionFor(id, tenantId);
    const response = await get(issued);
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain(issued.token.reveal());
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      session: { id: issued.principal.sessionId },
      account: { id, email: "conta.um@exemplo.test", name: null },
      tenant: { id: tenantId, displayName: "Vistorias São João", role: "SUPER_ADMIN" },
    });
  });

  it("empresa sem nome: displayName nulo, nunca inventado", async () => {
    const { fake, account, sessionFor, get } = await setup();
    const id = account("a@exemplo.test");
    const tenantId = fake.addTenant("trial");
    fake.addMembership(id, tenantId);
    expect((await get(await sessionFor(id, tenantId))).json().tenant).toEqual({ id: tenantId, displayName: null, role: "INSPECTOR" });
  });

  it("sem empresa escolhida: conta sim, empresa não (nem o nome das empresas vinculadas)", async () => {
    const { fake, account, sessionFor, get } = await setup();
    const id = account("a@exemplo.test");
    fake.addMembership(id, fake.addTenant("active", "Empresa Vinculada"));
    const response = await get(await sessionFor(id));
    expect(response.json()).toEqual({ session: { id: expect.any(String) }, account: { id, email: "a@exemplo.test", name: null }, tenant: null });
    expect(response.body).not.toContain("Empresa Vinculada");
  });

  it("administrador da plataforma: sem empresa", async () => {
    const { fake, account, sessionFor, get } = await setup();
    const id = account("plataforma@exemplo.test");
    fake.platformAdmins.set(id, "active");
    const response = await get(await sessionFor(id, null, "PLATFORM_ADMIN"));
    expect(response.json()).toEqual({ session: { id: expect.any(String) }, account: { id, email: "plataforma@exemplo.test", name: null }, tenant: null });
  });

  it("identificadores do cliente (query e cabeçalhos) não mudam conta nem empresa", async () => {
    const { fake, account, sessionFor, get } = await setup();
    const mine = account("minha@exemplo.test");
    const other = account("alheia@exemplo.test");
    const myTenant = fake.addTenant("active", "Minha");
    const otherTenant = fake.addTenant("active", "Alheia");
    fake.addMembership(mine, myTenant);
    fake.addMembership(other, otherTenant);
    const response = await get(await sessionFor(mine, myTenant), `?accountId=${other}&tenantId=${otherTenant}`, {
      "x-tenant-id": otherTenant,
      "x-account-id": other,
    });
    expect(response.body).not.toContain("alheia@exemplo.test");
    expect(response.body).not.toContain("Alheia");
    if (response.statusCode === 200) expect(response.json().account.id).toBe(mine);
    else expect(response.statusCode).toBe(400);
  });

  it("vínculo suspenso, empresa suspensa ou conta bloqueada: 401 sem e-mail nem empresa", async () => {
    for (const breakIt of ["membership", "tenant", "account"] as const) {
      const { fake, account, sessionFor, get } = await setup();
      const id = account("protegido@exemplo.test");
      const tenantId = fake.addTenant("active", "Protegida");
      const membership = fake.addMembership(id, tenantId);
      const issued = await sessionFor(id, tenantId);
      if (breakIt === "membership") membership.status = "suspended";
      if (breakIt === "tenant") fake.tenants.set(tenantId, "suspended");
      if (breakIt === "account") fake.accounts.get(id)!.status = "locked";
      const response = await get(issued);
      expect(response.statusCode, breakIt).toBe(401);
      expect(response.body).not.toContain("protegido@exemplo.test");
      expect(response.body).not.toContain("Protegida");
    }
  });

  it("production: SUPER_ADMIN e PLATFORM_ADMIN sem MFA recebem 401; com MFA na sessão, 200", async () => {
    const { fake, account, sessionFor, rowOf, get } = await setup("production");
    const admin = account("admin@exemplo.test");
    const tenantId = fake.addTenant("active", "Empresa");
    fake.addMembership(admin, tenantId, "SUPER_ADMIN");
    const platform = account("plataforma@exemplo.test");
    fake.platformAdmins.set(platform, "active");
    for (const issued of [await sessionFor(admin, tenantId), await sessionFor(platform, null, "PLATFORM_ADMIN")]) {
      expect((await get(issued)).statusCode).toBe(401);
      rowOf(issued).mfa_verified_at = new Date();
      expect((await get(issued)).statusCode).toBe(200);
    }
  });

  it("sem cookie, token forjado ou sessão revogada: 401", async () => {
    const { account, sessionFor, rowOf, get } = await setup();
    const issued = await sessionFor(account("a@exemplo.test"));
    rowOf(issued).revoked_at = new Date();
    for (const response of [await get(), await get("A".repeat(43)), await get(issued)]) expect(response.statusCode).toBe(401);
  });

  it("sessão muda entre a autorização e a leitura: 401, nunca papel de uma empresa com nome de outra", async () => {
    const { fake, account, sessionFor, rowOf, get, onBetween } = await setup();
    const id = account("a@exemplo.test");
    const first = fake.addTenant("active", "Primeira");
    const second = fake.addTenant("active", "Segunda");
    fake.addMembership(id, first, "SUPER_ADMIN");
    fake.addMembership(id, second);
    const issued = await sessionFor(id, first);
    onBetween(() => void (rowOf(issued).active_tenant_id = second));
    const switched = await get(issued);
    expect(switched.statusCode).toBe(401);
    expect(switched.body).not.toContain("Segunda");

    rowOf(issued).active_tenant_id = first;
    onBetween(() => void (rowOf(issued).revoked_at = new Date()));
    expect((await get(issued)).statusCode).toBe(401);
  });

  it("sem serviço (sem banco): 503", async () => {
    const { account, sessionFor, get } = await setup("test", false);
    expect((await get(await sessionFor(account("a@exemplo.test")))).statusCode).toBe(503);
  });

  it("e-mail e nome da empresa não vão para o log", async () => {
    const { fake, logs, account, sessionFor, get } = await setup();
    const id = account("sigiloso@exemplo.test");
    const tenantId = fake.addTenant("active", "Nome Sigiloso");
    const membership = fake.addMembership(id, tenantId);
    const issued = await sessionFor(id, tenantId);
    await get(issued);
    membership.status = "revoked";
    await get(issued);
    expect(logs.join("")).not.toMatch(/sigiloso/i);
  });
});

describe("LOAD_SESSION_IDENTITY_SQL", () => {
  it("só leitura, aceito pela guarda de SQL, restrito à sessão E à conta", () => {
    expect(inspectStatement(LOAD_SESSION_IDENTITY_SQL, "pool")).toBeNull();
    expect(LOAD_SESSION_IDENTITY_SQL).toMatch(/s\.id = \$1\s+AND s\.account_id = \$2/);
    expect(LOAD_SESSION_IDENTITY_SQL).not.toMatch(/\b(INSERT|UPDATE|DELETE|password|token_hash)\b/i);
  });
});
