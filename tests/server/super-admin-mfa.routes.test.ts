import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type RuntimeEnv } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { CURRENT_SESSION_URL, LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import {
  COUNT_LOGIN_ATTEMPTS_SQL,
  CREATE_LOGIN_SESSION_SQL,
  FIND_LOGIN_ACCOUNT_SQL,
  RECORD_LOGIN_FAILED_SQL,
  type LoginDb,
} from "../../server/src/modules/auth/login/login-repository.ts";
import { createLoginService } from "../../server/src/modules/auth/login/login-service.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import {
  decidePrincipal,
  principalPolicyFor,
  type PrincipalFactsRow,
  type PrincipalLoader,
} from "../../server/src/modules/auth/principal/load-principal.ts";
import { LIST_TENANTS_URL, SWITCH_TENANT_URL } from "../../server/src/modules/auth/session/active-tenant.routes.ts";
import { createSessionService } from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb, type FakeSession } from "./support/fake-session-db.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";

/**
 * P1.4.3.0.1 (B2) — SUPER_ADMIN sem MFA em production, pela aplicação real
 * (`buildApp` + `inject`).
 *
 * - Serviço de sessão REAL (listagem e troca) sobre o banco falso, que aplica a
 *   mesma regra do SQL.
 * - Serviço de login REAL (Argon2id real), com banco roteirizado para os SQL
 *   de login; a criação da sessão grava no mesmo banco falso.
 * - Identidade: `decidePrincipal` REAL, com a política do ambiente, sobre
 *   fatos lidos do banco falso a cada requisição.
 * O SQL real contra PostgreSQL está em super-admin-mfa.integration.test.ts.
 */

const PASSWORD = "Senha-Correta-123";
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx";
const HASHING = { argon2id: { memoryKib: 19_456, passes: 2, parallelism: 1 }, maxConcurrency: 2, maxQueued: 32 };

const ENVS = {
  production: {
    env: {
      NODE_ENV: "production",
      ...PRODUCTION_REQUIRED,
      DATABASE_TLS: "verify",
      DATABASE_URL: "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste",
      AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
      AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
      AUTH_RATE_LIMIT_HMAC_KEY: TEST_HMAC_KEY,
    },
    origin: "https://vistoria.exemplo.test",
    cookie: "__Host-torres_vistoria_sid",
  },
  test: {
    env: { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: "http://localhost:3000", AUTH_CONSULTA_ORIGINS: "http://localhost:3001" },
    origin: "http://localhost:3000",
    cookie: "torres_vistoria_sid",
  },
} as const;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(environment: Extract<RuntimeEnv, "production" | "test">) {
  const profile = ENVS[environment];
  const config = loadConfig(profile.env);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment });
  const hasher = createPasswordHasher({ config: HASHING });
  const policy = principalPolicyFor(environment);

  // Credenciais das contas sintéticas (o banco falso de sessão não guarda e-mail nem senha).
  const credentials = new Map<string, { id: string; hash: string }>();
  const failed: (string | null)[] = [];

  const loginDb: LoginDb = {
    query: (async (text: string, values: unknown[] = []) => {
      if (text === COUNT_LOGIN_ATTEMPTS_SQL) {
        return { rows: [{ scope: "login_email", attempt_count: 1, retry_after_ms: 1 }, { scope: "login_ip", attempt_count: 1, retry_after_ms: 1 }], rowCount: 2 };
      }
      if (text === FIND_LOGIN_ACCOUNT_SQL) {
        const found = credentials.get(values[0] as string);
        if (!found) return { rows: [], rowCount: 0 };
        const requireMfa = values[1] as boolean;
        const eligible = fake.memberships
          .filter((m) => m.account_id === found.id && m.status === "active" && ["trial", "active"].includes(fake.tenants.get(m.tenant_id) ?? ""))
          .map((m) => ({ tenantId: m.tenant_id, role: m.role, usable: m.role !== "SUPER_ADMIN" || !requireMfa }));
        return {
          rows: [
            {
              id: found.id,
              password_hash: found.hash,
              password_algo: "argon2id",
              account_status: fake.accounts.get(found.id)?.status ?? "disabled",
              locked: false,
              platform_admin_status: fake.platformAdmins.get(found.id) ?? null,
              has_active_membership: fake.memberships.some((m) => m.account_id === found.id && m.status === "active"),
              eligible_tenants: eligible,
            },
          ],
          rowCount: 1,
        };
      }
      if (text === CREATE_LOGIN_SESSION_SQL) {
        const [accountId, tokenHash, principalType, tenantId, idleMs, absoluteMs, , , superAdminRequiresMfa] = values as [
          string, Buffer, string, string | null, number, number, unknown, unknown, boolean,
        ];
        // Reconferência equivalente ao CTE `eligible` (só o ramo TENANT_MEMBER usado aqui).
        const membership = fake.memberships.find((m) => m.account_id === accountId && m.tenant_id === tenantId && m.status === "active");
        if (tenantId !== null && (!membership || (membership.role === "SUPER_ADMIN" && superAdminRequiresMfa))) return { rows: [], rowCount: 0 };
        const now = Date.now();
        const row: FakeSession = {
          id: randomUUID(),
          account_id: accountId,
          family_id: randomUUID(),
          token_hash: tokenHash,
          principal_type: principalType,
          active_tenant_id: tenantId,
          mfa_verified_at: null,
          created_at: new Date(now),
          last_seen_at: new Date(now),
          idle_expires_at: new Date(now + Math.min(idleMs, absoluteMs)),
          absolute_expires_at: new Date(now + absoluteMs),
          revoked_at: null,
          revoked_reason: null,
        };
        fake.sessions.push(row);
        return { rows: [{ ...row, previous_revoked: 0, audit_count: 1 }], rowCount: 1 };
      }
      if (text === RECORD_LOGIN_FAILED_SQL) {
        failed.push(values[0] as string | null);
        return { rows: [], rowCount: 1 };
      }
      throw new Error(`SQL de login inesperado: ${text.slice(0, 50)}`);
    }) as LoginDb["query"],
  };

  /** Identidade: decisão REAL sobre fatos relidos do banco falso a cada requisição. */
  const principals: PrincipalLoader = {
    loadPrincipal: async (session) => {
      const row = fake.sessions.find((s) => s.id === session.sessionId && s.account_id === session.accountId);
      const membership = row?.active_tenant_id
        ? fake.memberships.find((m) => m.account_id === row.account_id && m.tenant_id === row.active_tenant_id)
        : undefined;
      const facts: PrincipalFactsRow | undefined = row && {
        principal_type: row.principal_type,
        active_tenant_id: row.active_tenant_id,
        mfa_verified_at: row.mfa_verified_at,
        session_active: row.revoked_at === null,
        account_status: fake.accounts.get(row.account_id)?.status ?? "disabled",
        platform_admin_status: fake.platformAdmins.get(row.account_id) ?? null,
        has_active_membership: fake.memberships.some((m) => m.account_id === row.account_id && m.status === "active"),
        membership_id: membership ? `m-${membership.tenant_id}` : null,
        membership_role: membership?.role ?? null,
        membership_status: membership?.status ?? null,
        tenant_id: membership?.tenant_id ?? null,
        tenant_status: membership ? (fake.tenants.get(membership.tenant_id) ?? null) : null,
      };
      return decidePrincipal(session, facts, policy);
    },
  };

  const login = createLoginService({
    db: loginDb,
    hasher,
    keys: createAttemptKeys(new Secret(Buffer.from(TEST_HMAC_KEY, "base64url"))),
    sessionConfig: config.session,
    limits: config.login,
    environment,
  });

  const app = await buildApp({ config, database: null, sessions, principals, login, logDestination: { write: () => undefined } });
  apps.push(app);

  const json = { origin: profile.origin, "x-torres-request": "1", "content-type": "application/json" };
  const cookieOf = (token: string) => `${profile.cookie}=${token}`;
  const tokenFrom = (header: unknown) => new RegExp(`^${profile.cookie.replace(/-/g, "\\-")}=([^;]+);`).exec(String(header))?.[1] ?? null;

  async function account(roles: ("SUPER_ADMIN" | "INSPECTOR")[]) {
    const acc = fake.addAccount();
    const email = `conta-${acc.id.slice(0, 8)}@exemplo.test`;
    credentials.set(email, { id: acc.id, hash: await hasher.hash(PASSWORD) });
    const tenants = roles.map((role) => {
      const tenantId = fake.addTenant("active");
      fake.addMembership(acc.id, tenantId, role);
      return { tenantId, role };
    });
    return { id: acc.id, email, tenants };
  }

  const postLogin = (email: string, password = PASSWORD) =>
    app.inject({ method: "POST", url: LOGIN_URL, headers: json, payload: JSON.stringify({ email, password }) });
  const getSession = (token: string) => app.inject({ method: "GET", url: CURRENT_SESSION_URL, headers: { cookie: cookieOf(token) } });
  const list = (token: string) => app.inject({ method: "GET", url: LIST_TENANTS_URL, headers: { cookie: cookieOf(token) } });
  const put = (token: string, tenantId: string) =>
    app.inject({ method: "PUT", url: SWITCH_TENANT_URL, headers: { ...json, cookie: cookieOf(token) }, payload: JSON.stringify({ tenantId }) });

  return { app, fake, failed, account, postLogin, getSession, list, put, tokenFrom };
}

const withoutRequestId = (body: { error: Record<string, unknown> }) => {
  const { requestId: _id, ...rest } = body.error;
  return JSON.stringify(rest);
};

describe("production: SUPER_ADMIN sem MFA", () => {
  it("login de conta só SUPER_ADMIN → 401 genérico idêntico às demais falhas, sem cookie", async () => {
    const s = await setup("production");
    const onlySa = await s.account(["SUPER_ADMIN"]);
    const inspector = await s.account(["INSPECTOR"]);
    const blocked = await s.postLogin(onlySa.email);
    const wrongPassword = await s.postLogin(inspector.email, "senha-errada-999");
    const unknown = await s.postLogin("ninguem@exemplo.test");
    for (const response of [blocked, wrongPassword, unknown]) {
      expect(response.statusCode).toBe(401);
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    // Nenhuma diferença observável no corpo (o motivo interno fica só no log).
    expect(new Set([blocked, wrongPassword, unknown].map((r) => withoutRequestId(r.json()))).size).toBe(1);
    expect(s.fake.sessions.filter((x) => x.account_id === onlySa.id)).toHaveLength(0);
    expect(s.failed).toContain(onlySa.id);
  });

  it("conta mista (SUPER_ADMIN + um INSPECTOR) → 200 com a empresa INSPECTOR; nada sobre o SUPER_ADMIN na resposta", async () => {
    const s = await setup("production");
    const acc = await s.account(["SUPER_ADMIN", "INSPECTOR"]);
    const [saTenant, inspectorTenant] = acc.tenants;
    const response = await s.postLogin(acc.email);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ authenticated: true, activeTenantId: inspectorTenant!.tenantId, role: "INSPECTOR", tenantSelectionRequired: false });
    expect(response.body).not.toContain(saTenant!.tenantId);
    expect(response.body).not.toContain("SUPER_ADMIN");
  });

  it("listagem: a empresa SUPER_ADMIN não aparece", async () => {
    const s = await setup("production");
    const acc = await s.account(["INSPECTOR", "SUPER_ADMIN", "INSPECTOR"]);
    const login = await s.postLogin(acc.email);
    expect(login.json()).toMatchObject({ tenantSelectionRequired: true, activeTenantId: null });
    const token = s.tokenFrom(login.headers["set-cookie"])!;
    const listed = await s.list(token);
    expect(listed.statusCode).toBe(200);
    expect(listed.json()).toEqual({
      tenants: acc.tenants.filter((t) => t.role === "INSPECTOR").map((t) => ({ tenantId: t.tenantId, role: "INSPECTOR", displayName: null })),
    });
    expect(listed.body).not.toContain(acc.tenants[1]!.tenantId);
  });

  it("troca para empresa SUPER_ADMIN → 404 igual ao de empresa inexistente; sem rotação; sessão anterior intacta", async () => {
    const s = await setup("production");
    const acc = await s.account(["INSPECTOR", "SUPER_ADMIN", "INSPECTOR"]);
    const token = s.tokenFrom((await s.postLogin(acc.email)).headers["set-cookie"])!;
    const before = JSON.stringify(s.fake.sessions);

    const blocked = await s.put(token, acc.tenants[1]!.tenantId);
    const unknown = await s.put(token, randomUUID());
    for (const response of [blocked, unknown]) {
      expect(response.statusCode).toBe(404);
      expect(response.json().error.code).toBe("TENANT_NOT_SELECTABLE");
      expect(response.headers["set-cookie"]).toBeUndefined();
    }
    expect(withoutRequestId(blocked.json())).toBe(withoutRequestId(unknown.json()));
    expect(JSON.stringify(s.fake.sessions)).toBe(before);
    expect(s.fake.authEvents.filter((e) => e.event === "tenant_switched")).toHaveLength(0);
    // O cookie anterior continua válido.
    expect((await s.getSession(token)).json()).toMatchObject({ authenticated: true, tenantSelectionRequired: true });
    // E a troca para um INSPECTOR continua funcionando.
    expect((await s.put(token, acc.tenants[0]!.tenantId)).statusCode).toBe(200);
  });

  it("GET /session com sessão já ativa num SUPER_ADMIN sem MFA → não autenticado, cookie mantido; com MFA no banco → autenticado", async () => {
    const s = await setup("production");
    const acc = await s.account(["INSPECTOR", "SUPER_ADMIN"]);
    const login = await s.postLogin(acc.email);
    const token = s.tokenFrom(login.headers["set-cookie"])!;
    // Simula uma sessão com a empresa SUPER_ADMIN ativa gravada fora do fluxo (ex.: script).
    const row = s.fake.sessions.find((x) => x.account_id === acc.id)!;
    row.active_tenant_id = acc.tenants[1]!.tenantId;

    const blocked = await s.getSession(token);
    expect(blocked.json()).toEqual({ authenticated: false });
    expect(blocked.headers["set-cookie"]).toBeUndefined();

    row.mfa_verified_at = new Date();
    expect((await s.getSession(token)).json()).toMatchObject({ authenticated: true, role: "SUPER_ADMIN", mfaVerified: true });
  });

  it("promoção INSPECTOR → SUPER_ADMIN durante a sessão: a requisição seguinte já é recusada", async () => {
    const s = await setup("production");
    const acc = await s.account(["INSPECTOR"]);
    const token = s.tokenFrom((await s.postLogin(acc.email)).headers["set-cookie"])!;
    expect((await s.getSession(token)).json()).toMatchObject({ authenticated: true, role: "INSPECTOR" });
    s.fake.memberships.find((m) => m.account_id === acc.id)!.role = "SUPER_ADMIN";
    expect((await s.getSession(token)).json()).toEqual({ authenticated: false });
  });
});

describe("test: comportamento anterior preservado", () => {
  it("só SUPER_ADMIN entra; troca para SUPER_ADMIN aceita; sessão autenticada", async () => {
    const s = await setup("test");
    const onlySa = await s.account(["SUPER_ADMIN"]);
    const login = await s.postLogin(onlySa.email);
    expect(login.json()).toMatchObject({ authenticated: true, role: "SUPER_ADMIN" });

    const mixed = await s.account(["INSPECTOR", "SUPER_ADMIN"]);
    const selection = await s.postLogin(mixed.email);
    expect(selection.json()).toMatchObject({ tenantSelectionRequired: true });
    const token = s.tokenFrom(selection.headers["set-cookie"])!;
    expect((await s.list(token)).json().tenants).toHaveLength(2);
    const switched = await s.put(token, mixed.tenants[1]!.tenantId);
    expect(switched.statusCode).toBe(200);
    expect((await s.getSession(s.tokenFrom(switched.headers["set-cookie"])!)).json()).toMatchObject({ authenticated: true, role: "SUPER_ADMIN" });
  });
});
