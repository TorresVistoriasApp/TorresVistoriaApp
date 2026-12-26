import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { requirePrincipal } from "../../server/src/modules/auth/auth-plugin.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { CURRENT_SESSION_URL, LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createLoginSession } from "../../server/src/modules/auth/login/login-repository.ts";
import { createPasswordHasher, type PasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { listSelectableTenants, switchActiveTenant } from "../../server/src/modules/auth/session/active-tenant-repository.ts";
import { LIST_TENANTS_URL, SWITCH_TENANT_URL } from "../../server/src/modules/auth/session/active-tenant.routes.ts";
import { generateSessionToken, hashSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import {
  assertTemporaryDatabaseName,
  createTemporaryDatabase,
  requireTestTarget,
  resolveTestDatabaseUrl,
  type TemporaryDatabase,
} from "./support/test-database.ts";
import { withoutDatabaseTls } from "./support/without-database-tls.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";

/**
 * P1.4.3.0.1 (B2) — SUPER_ADMIN sem MFA contra PostgreSQL REAL e LOCAL.
 *
 * Roda só com TORRES_TEST_DATABASE_URL validada por support/test-database.ts
 * (ausente → pulado; definida mas recusada → falha). Cria
 * `torres_mfatest_<aleatório>`, aplica TODAS as migrations só nesse banco, usa
 * dados sintéticos e remove o banco ao final. Nenhum dado de `torres_dev` é
 * lido ou alterado.
 *
 * Duas aplicações REAIS sobre o mesmo banco temporário: `production` (regra B2
 * ativa) e `test` (comportamento anterior). As duas usam o SQL real de login,
 * listagem, troca e carregamento do principal.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx";
const KEYS = createAttemptKeys(new Secret(Buffer.from(TEST_HMAC_KEY, "base64url")));
const PASSWORD = "Senha-Correta-123";
const PRINCIPAL_URL = "/api/v1/vistoria/teste/principal";
const sink = { write: () => undefined };

describe.skipIf(resolution.status === "absent")("SUPER_ADMIN sem MFA no PostgreSQL local (integração)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let db: Database;
  let hasher: PasswordHasher;
  let prod: FastifyInstance;
  let test: FastifyInstance;

  const PROFILES = {
    prod: { origin: "https://vistoria.exemplo.test", cookie: "__Host-torres_vistoria_sid" },
    test: { origin: "http://localhost:3000", cookie: "torres_vistoria_sid" },
  } as const;

  const env = (overrides: Record<string, string> = {}) => ({
    NODE_ENV: "test",
    DATABASE_URL: temp.url,
    DATABASE_TLS: "disable",
    AUTH_VISTORIA_ORIGINS: PROFILES.test.origin,
    AUTH_RATE_LIMIT_HMAC_KEY: TEST_HMAC_KEY,
    AUTH_LOGIN_EMAIL_MAX: "1000",
    AUTH_LOGIN_IP_MAX: "100000",
    API_RATE_LIMIT_MAX: "100000",
    ...overrides,
  });

  /** Rota de teste com identidade de negócio (as rotas de negócio reais ainda não existem). */
  function withPrincipalRoute(app: FastifyInstance): FastifyInstance {
    app.get(
      PRINCIPAL_URL,
      { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } } },
      async (request) => {
        const principal = requirePrincipal(request);
        return { role: principal.type === "TENANT_MEMBER" ? principal.role : null };
      },
    );
    return app;
  }

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "mfa");
    config = loadConfig(env());
    await runMigrations({ config: config.database, direction: "up", logger });
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    db = createPostgresDatabase(config.database!, { logger });
    hasher = createPasswordHasher({ config: config.passwordHashing });
    test = withPrincipalRoute(await buildApp({ config, logDestination: sink }));
    prod = withPrincipalRoute(
      await buildApp({
        config: withoutDatabaseTls(loadConfig(env({ NODE_ENV: "production", ...PRODUCTION_REQUIRED, DATABASE_TLS: "verify", AUTH_VISTORIA_ORIGINS: PROFILES.prod.origin, AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test" }))),
        logDestination: sink,
      }),
    );
  });

  afterAll(async () => {
    try {
      await Promise.all([prod, test].filter(Boolean).map((app) => app.close()));
      await db?.close();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  });

  // -------------------------------------------------------------------------
  // Dados sintéticos e utilitários
  // -------------------------------------------------------------------------

  async function account(roles: ("SUPER_ADMIN" | "INSPECTOR")[]) {
    const id = randomUUID();
    const email = `mfa-${id.slice(0, 8)}@exemplo.test`;
    await admin.query("INSERT INTO iam.accounts (id, email, status, password_hash, password_algo) VALUES ($1, $2, 'active', $3, 'argon2id')", [
      id,
      email,
      await hasher.hash(PASSWORD),
    ]);
    const tenants: { tenantId: string; role: string }[] = [];
    for (const role of roles) {
      const tenantId = randomUUID();
      await admin.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, 'active')", [tenantId]);
      await admin.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [id, tenantId, role]);
      tenants.push({ tenantId, role });
    }
    return { id, email, tenants };
  }

  type Which = keyof typeof PROFILES;
  const appOf = (which: Which) => (which === "prod" ? prod : test);
  const json = (which: Which) => ({ origin: PROFILES[which].origin, "x-torres-request": "1", "content-type": "application/json" });
  const cookie = (which: Which, token: string) => `${PROFILES[which].cookie}=${token}`;
  const tokenFrom = (which: Which, header: unknown) =>
    new RegExp(`^${PROFILES[which].cookie.replace(/-/g, "\\-")}=([^;]+);`).exec(String(header))?.[1] ?? null;

  const login = (which: Which, email: string, password = PASSWORD) =>
    appOf(which).inject({ method: "POST", url: LOGIN_URL, headers: json(which), payload: JSON.stringify({ email, password }) });
  const current = (which: Which, token: string) => appOf(which).inject({ method: "GET", url: CURRENT_SESSION_URL, headers: { cookie: cookie(which, token) } });
  const principal = (which: Which, token: string) => appOf(which).inject({ method: "GET", url: PRINCIPAL_URL, headers: { cookie: cookie(which, token) } });
  const list = (which: Which, token: string) => appOf(which).inject({ method: "GET", url: LIST_TENANTS_URL, headers: { cookie: cookie(which, token) } });
  const put = (which: Which, token: string, tenantId: string) =>
    appOf(which).inject({ method: "PUT", url: SWITCH_TENANT_URL, headers: { ...json(which), cookie: cookie(which, token) }, payload: JSON.stringify({ tenantId }) });

  const sessionsOf = async (accountId: string) =>
    (await admin.query("SELECT id, active_tenant_id, mfa_verified_at, revoked_at, revoked_reason FROM iam.sessions WHERE account_id = $1 ORDER BY created_at, id", [accountId]))
      .rows;
  const eventsOf = async (accountId: string) =>
    (await admin.query("SELECT event FROM iam.auth_events WHERE account_id = $1 ORDER BY created_at, id", [accountId])).rows.map((r) => r.event);

  /** Sessão inserida diretamente (fora do login), com a empresa ativa informada. */
  async function insertSession(accountId: string, tenantId: string) {
    const token = generateSessionToken().reveal();
    await admin.query(
      `INSERT INTO iam.sessions (account_id, token_hash, principal_type, active_tenant_id, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, 'TENANT_MEMBER', $3, now() + interval '1 hour', now() + interval '2 hours')`,
      [accountId, hashSessionToken(token), tenantId],
    );
    return token;
  }

  // -------------------------------------------------------------------------

  it("todas as conexões apontam para o banco TEMPORÁRIO (nunca torres_dev)", async () => {
    assertTemporaryDatabaseName(temp.name, "mfa");
    expect((await admin.query("SELECT current_database() AS name")).rows[0].name).toBe(temp.name);
    expect((await prod.db!.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name).toBe(temp.name);
    expect((await test.db!.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name).toBe(temp.name);
  });

  describe("production", () => {
    it("1. login só SUPER_ADMIN → 401 genérico, nenhuma sessão, login_failed", async () => {
      const acc = await account(["SUPER_ADMIN"]);
      const response = await login("prod", acc.email);
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe("INVALID_CREDENTIALS");
      expect(response.headers["set-cookie"]).toBeUndefined();
      expect(await sessionsOf(acc.id)).toEqual([]);
      expect(await eventsOf(acc.id)).toEqual(["login_failed"]);
    });

    it("2. conta mista → empresa INSPECTOR selecionada; a SUPER_ADMIN não aparece na lista", async () => {
      const acc = await account(["SUPER_ADMIN", "INSPECTOR"]);
      const [sa, inspector] = acc.tenants;
      const response = await login("prod", acc.email);
      expect(response.json()).toMatchObject({ authenticated: true, activeTenantId: inspector!.tenantId, role: "INSPECTOR" });
      const token = tokenFrom("prod", response.headers["set-cookie"])!;
      expect((await sessionsOf(acc.id))[0]).toMatchObject({ active_tenant_id: inspector!.tenantId });
      const listed = await list("prod", token);
      expect(listed.json()).toEqual({ tenants: [{ tenantId: inspector!.tenantId, role: "INSPECTOR", displayName: null }] });
      expect(listed.body).not.toContain(sa!.tenantId);
    });

    it("3. troca para SUPER_ADMIN → 404; sessão anterior intacta; nenhum tenant_switched", async () => {
      const acc = await account(["INSPECTOR", "SUPER_ADMIN", "INSPECTOR"]);
      const response = await login("prod", acc.email);
      expect(response.json()).toMatchObject({ tenantSelectionRequired: true });
      const token = tokenFrom("prod", response.headers["set-cookie"])!;
      const before = await sessionsOf(acc.id);
      const refused = await put("prod", token, acc.tenants[1]!.tenantId);
      expect(refused.statusCode).toBe(404);
      expect(refused.json().error.code).toBe("TENANT_NOT_SELECTABLE");
      expect(refused.headers["set-cookie"]).toBeUndefined();
      expect(await sessionsOf(acc.id)).toEqual(before);
      expect(await eventsOf(acc.id)).not.toContain("tenant_switched");
      expect((await current("prod", token)).json()).toMatchObject({ authenticated: true, tenantSelectionRequired: true });
    });

    it("4. sessão SUPER_ADMIN inserida no banco: sem MFA não autenticada; com mfa_verified_at autenticada", async () => {
      const acc = await account(["SUPER_ADMIN"]);
      const token = await insertSession(acc.id, acc.tenants[0]!.tenantId);
      expect((await current("prod", token)).json()).toEqual({ authenticated: false });
      expect((await principal("prod", token)).statusCode).toBe(401);
      await admin.query("UPDATE iam.sessions SET mfa_verified_at = now() WHERE token_hash = $1", [hashSessionToken(token)]);
      expect((await current("prod", token)).json()).toMatchObject({ authenticated: true, role: "SUPER_ADMIN", mfaVerified: true });
      const allowed = await principal("prod", token);
      expect(allowed.statusCode).toBe(200);
      expect(allowed.json()).toEqual({ role: "SUPER_ADMIN" });
    });

    it("5. promoção INSPECTOR → SUPER_ADMIN no meio da sessão: a requisição protegida seguinte é recusada", async () => {
      const acc = await account(["INSPECTOR"]);
      const token = tokenFrom("prod", (await login("prod", acc.email)).headers["set-cookie"])!;
      expect((await principal("prod", token)).json()).toEqual({ role: "INSPECTOR" });
      await admin.query("UPDATE iam.memberships SET role = 'SUPER_ADMIN' WHERE account_id = $1", [acc.id]);
      expect((await principal("prod", token)).statusCode).toBe(401);
      expect((await current("prod", token)).json()).toEqual({ authenticated: false });
    });

    it("6. repositórios chamados diretamente não contornam a regra (criação, listagem, troca)", async () => {
      const acc = await account(["SUPER_ADMIN", "INSPECTOR"]);
      const [sa, inspector] = acc.tenants;
      const base = {
        accountId: acc.id,
        principalType: "TENANT_MEMBER" as const,
        idleTimeoutMs: 60_000,
        absoluteTimeoutMs: 120_000,
        previousTokenHash: null,
        ipHash: KEYS.auditIp("127.0.0.1"),
        superAdminRequiresMfa: true,
        platformAdminRequiresMfa: true,
      };
      const created = await createLoginSession(db, { ...base, tokenHash: hashSessionToken(generateSessionToken().reveal()), activeTenantId: sa!.tenantId });
      expect(created).toBeNull();
      expect(await sessionsOf(acc.id)).toEqual([]);
      expect(await eventsOf(acc.id)).toEqual([]);

      // Contagem de 2+ empresas também ignora o SUPER_ADMIN: só 1 utilizável → sem sessão "sem empresa".
      const noTenant = await createLoginSession(db, { ...base, tokenHash: hashSessionToken(generateSessionToken().reveal()), activeTenantId: null });
      expect(noTenant).toBeNull();

      const ok = await createLoginSession(db, { ...base, tokenHash: hashSessionToken(generateSessionToken().reveal()), activeTenantId: inspector!.tenantId });
      expect(ok?.record.activeTenantId).toBe(inspector!.tenantId);
      const sessionId = ok!.record.id;

      expect(await listSelectableTenants(db, { sessionId, accountId: acc.id, superAdminRequiresMfa: true })).toEqual([
        { tenantId: inspector!.tenantId, role: "INSPECTOR", displayName: null },
      ]);
      // Sessão de OUTRA conta com o mesmo id não lista nada (sessão por id E conta).
      expect(await listSelectableTenants(db, { sessionId, accountId: randomUUID(), superAdminRequiresMfa: true })).toEqual([]);
      const swapped = await switchActiveTenant(db, {
        sessionId,
        tenantId: sa!.tenantId,
        newTokenHash: hashSessionToken(generateSessionToken().reveal()),
        idleTimeoutMs: 60_000,
        superAdminRequiresMfa: true,
      });
      expect(swapped).toBeNull();
      expect((await sessionsOf(acc.id)).map((s) => s.revoked_at)).toEqual([null]);
      expect(await eventsOf(acc.id)).toEqual(["login_succeeded"]);
    });

    it("INSPECTOR comum não muda: login, lista, troca e rota protegida", async () => {
      const acc = await account(["INSPECTOR", "INSPECTOR"]);
      const token = tokenFrom("prod", (await login("prod", acc.email)).headers["set-cookie"])!;
      expect((await list("prod", token)).json().tenants).toHaveLength(2);
      const switched = await put("prod", token, acc.tenants[1]!.tenantId);
      expect(switched.statusCode).toBe(200);
      expect((await principal("prod", tokenFrom("prod", switched.headers["set-cookie"])!)).json()).toEqual({ role: "INSPECTOR" });
    });
  });

  describe("7. test: comportamento anterior preservado", () => {
    it("só SUPER_ADMIN entra sem MFA; sessão inserida e rota protegida aceitas", async () => {
      const acc = await account(["SUPER_ADMIN"]);
      const response = await login("test", acc.email);
      expect(response.json()).toMatchObject({ authenticated: true, role: "SUPER_ADMIN", activeTenantId: acc.tenants[0]!.tenantId });
      const token = tokenFrom("test", response.headers["set-cookie"])!;
      expect((await principal("test", token)).json()).toEqual({ role: "SUPER_ADMIN" });
      const inserted = await insertSession(acc.id, acc.tenants[0]!.tenantId);
      expect((await current("test", inserted)).json()).toMatchObject({ authenticated: true, role: "SUPER_ADMIN" });
    });

    it("conta mista: seleção com as duas empresas; troca para SUPER_ADMIN aceita", async () => {
      const acc = await account(["SUPER_ADMIN", "INSPECTOR"]);
      const response = await login("test", acc.email);
      expect(response.json()).toMatchObject({ tenantSelectionRequired: true });
      const token = tokenFrom("test", response.headers["set-cookie"])!;
      expect((await list("test", token)).json().tenants).toHaveLength(2);
      const switched = await put("test", token, acc.tenants[0]!.tenantId);
      expect(switched.statusCode).toBe(200);
      expect(await eventsOf(acc.id)).toContain("tenant_switched");
    });

    it("repositório com a política de test cria sessão SUPER_ADMIN (controle do cenário 6)", async () => {
      const acc = await account(["SUPER_ADMIN"]);
      const created = await createLoginSession(db, {
        accountId: acc.id,
        tokenHash: hashSessionToken(generateSessionToken().reveal()),
        principalType: "TENANT_MEMBER",
        activeTenantId: acc.tenants[0]!.tenantId,
        idleTimeoutMs: 60_000,
        absoluteTimeoutMs: 120_000,
        previousTokenHash: null,
        ipHash: KEYS.auditIp("127.0.0.1"),
        superAdminRequiresMfa: false,
        platformAdminRequiresMfa: false,
      });
      expect(created?.record.activeTenantId).toBe(acc.tenants[0]!.tenantId);
    });
  });
});
