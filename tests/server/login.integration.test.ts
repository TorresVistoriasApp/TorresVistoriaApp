import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { countLoginAttempts, createLoginSession } from "../../server/src/modules/auth/login/login-repository.ts";
import { CURRENT_SESSION_URL, LOGIN_URL, LOGOUT_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { parseArgon2idPhc } from "../../server/src/modules/auth/password/argon2id.ts";
import { createPasswordHasher, type PasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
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
 * P1.4.1 — login, logout e sessão atual contra PostgreSQL REAL e LOCAL.
 *
 * Roda apenas com TORRES_TEST_DATABASE_URL validada por support/test-database.ts
 * (ausente → pulado; definida mas recusada → falha). Cria
 * `torres_logintest_<aleatório>`, aplica TODAS as migrations do repositório
 * SÓ nesse banco, usa dados sintéticos e remove o banco ao final. Nenhum dado
 * de `torres_dev` é lido ou alterado (verificado no primeiro caso).
 *
 * A aplicação é a REAL (`buildApp` + `inject`), com o banco temporário:
 * hasher Argon2id, chave HMAC de TESTE determinística, SQL do repositório.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

/** Chave HMAC FICTÍCIA de teste (39 bytes). Nunca usada fora dos testes. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx";
const KEYS = createAttemptKeys(new Secret(Buffer.from(TEST_HMAC_KEY, "base64url")));
const ORIGIN = "http://localhost:3000";
const PROD_ORIGIN = "https://vistoria.exemplo.test";
const COOKIE = "torres_vistoria_sid";
const PROD_COOKIE = "__Host-torres_vistoria_sid";
const PASSWORD = "Senha-Correta-123";
const json = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const prodJson = { ...json, origin: PROD_ORIGIN };
const sink = { write: () => undefined };

describe.skipIf(resolution.status === "absent")("login, logout e sessão atual no PostgreSQL local (integração)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let db: Database;
  /** Aplicação principal: limite por e-mail 5/dia, IP sem limite prático. */
  let app: FastifyInstance;
  /** Aplicação com limite por IP 3/dia (mesmo banco). */
  let ipLimited: FastifyInstance;
  /** Aplicação em NODE_ENV=production (mesmo banco). */
  let prod: FastifyInstance;
  /** Hasher das contas sintéticas: política MÍNIMA (passes 2); a aplicação usa passes 3 (rehash). */
  let accountHasher: PasswordHasher;

  const env = (overrides: Record<string, string> = {}) => ({
    NODE_ENV: "test",
    DATABASE_URL: temp.url,
    DATABASE_TLS: "disable",
    AUTH_VISTORIA_ORIGINS: ORIGIN,
    AUTH_RATE_LIMIT_HMAC_KEY: TEST_HMAC_KEY,
    // Janela de 1 dia: evita virar a janela no meio da suíte.
    AUTH_LOGIN_WINDOW_MS: "86400000",
    AUTH_LOGIN_EMAIL_MAX: "5",
    AUTH_LOGIN_IP_MAX: "100000",
    API_RATE_LIMIT_MAX: "100000",
    PASSWORD_ARGON2_PASSES: "3",
    ...overrides,
  });

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "login");
    config = loadConfig(env());
    await runMigrations({ config: config.database, direction: "up", logger });
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    db = createPostgresDatabase(config.database!, { logger });
    accountHasher = createPasswordHasher({ config: { ...config.passwordHashing, argon2id: { ...config.passwordHashing.argon2id, passes: 2 } } });
    app = await buildApp({ config, logDestination: sink });
    ipLimited = await buildApp({ config: loadConfig(env({ AUTH_LOGIN_IP_MAX: "3", AUTH_LOGIN_EMAIL_MAX: "1000" })), logDestination: sink });
    prod = await buildApp({
      config: withoutDatabaseTls(loadConfig({
        ...env(),
        NODE_ENV: "production",
        ...PRODUCTION_REQUIRED,
        DATABASE_TLS: "verify",
        AUTH_VISTORIA_ORIGINS: PROD_ORIGIN,
        AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
      })),
      logDestination: sink,
    });
  });

  afterAll(async () => {
    try {
      await Promise.all([app, ipLimited, prod].filter(Boolean).map((a) => a.close()));
      await db?.close();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  });

  // -------------------------------------------------------------------------
  // Dados sintéticos e utilitários
  // -------------------------------------------------------------------------

  async function account(options: { status?: string; lockedUntil?: string | null; hash?: string | null; algo?: string | null } = {}) {
    const id = randomUUID();
    const email = `login-${id.slice(0, 8)}@exemplo.test`;
    const hash = options.hash !== undefined ? options.hash : await accountHasher.hash(PASSWORD);
    const algo = options.algo !== undefined ? options.algo : hash === null ? null : "argon2id";
    await admin.query(
      `INSERT INTO iam.accounts (id, email, status, password_hash, password_algo, locked_until, password_changed_at)
       VALUES ($1, $2, $3, $4, $5, $6::timestamptz, now() - interval '1 day')`,
      [id, email, options.status ?? "active", hash, algo, options.lockedUntil ?? null],
    );
    return { id, email };
  }
  async function tenant(status = "active") {
    const id = randomUUID();
    await admin.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, $2)", [id, status]);
    return id;
  }
  async function membership(accountId: string, tenantId: string, role = "INSPECTOR", status = "active") {
    await admin.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, $4)", [accountId, tenantId, role, status]);
  }
  async function platformAdmin(accountId: string) {
    await admin.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [accountId]);
  }
  /** Conta com UMA empresa elegível (INSPECTOR). */
  async function member() {
    const acc = await account();
    const tenantId = await tenant("active");
    await membership(acc.id, tenantId);
    return { ...acc, tenantId };
  }

  const login = (target: FastifyInstance, email: string, password = PASSWORD, headers: Record<string, string> = json, remoteAddress?: string) =>
    target.inject({
      method: "POST",
      url: LOGIN_URL,
      headers,
      payload: JSON.stringify({ email, password }),
      ...(remoteAddress ? { remoteAddress } : {}),
    });
  const tokenFrom = (header: unknown, name = COOKIE) => new RegExp(`^${name.replace(/[-]/g, "\\-")}=([^;]+);`).exec(String(header))?.[1] ?? null;
  const sessionsOf = async (accountId: string) =>
    (
      await admin.query(
        `SELECT id, token_hash, principal_type, active_tenant_id, mfa_verified_at, revoked_at, revoked_reason, ip_hash, user_agent_hash
           FROM iam.sessions WHERE account_id = $1 ORDER BY created_at, id`,
        [accountId],
      )
    ).rows;
  const eventsOf = async (accountId: string | null) =>
    (
      await admin.query(
        `SELECT event, account_id, session_id, previous_session_id, tenant_id, ip_hash
           FROM iam.auth_events WHERE account_id IS NOT DISTINCT FROM $1 ORDER BY created_at, id`,
        [accountId],
      )
    ).rows;
  const getSession = (target: FastifyInstance, token: string, name = COOKIE) =>
    target.inject({ method: "GET", url: CURRENT_SESSION_URL, headers: { cookie: `${name}=${token}` } });

  // -------------------------------------------------------------------------

  it("todas as conexões apontam para o banco TEMPORÁRIO (nunca torres_dev)", async () => {
    assertTemporaryDatabaseName(temp.name, "login");
    expect((await admin.query("SELECT current_database() AS name")).rows[0].name).toBe(temp.name);
    expect((await db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name).toBe(temp.name);
    expect((await app.db!.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name).toBe(temp.name);
    expect(temp.name).not.toBe("torres_dev");
  });

  describe("login", () => {
    it("senha correta, uma empresa → 200, cookie, sessão com empresa ativa, login_succeeded atômico", async () => {
      const acc = await member();
      const response = await login(app, `  ${acc.email.toUpperCase()} `);
      expect(response.statusCode).toBe(200);
      const token = tokenFrom(response.headers["set-cookie"])!;
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(response.json()).toMatchObject({
        authenticated: true,
        principalType: "TENANT_MEMBER",
        activeTenantId: acc.tenantId,
        role: "INSPECTOR",
        tenantSelectionRequired: false,
        mfaVerified: false,
      });
      expect(response.body).not.toContain(token);
      expect(response.body).not.toContain(acc.id);
      expect(response.body).not.toContain(acc.email);

      const [session] = await sessionsOf(acc.id);
      expect(session).toMatchObject({ principal_type: "TENANT_MEMBER", active_tenant_id: acc.tenantId, revoked_at: null, mfa_verified_at: null });
      expect(Buffer.compare(session.token_hash, hashSessionToken(token))).toBe(0);
      expect(session.token_hash.toString()).not.toContain(token);
      expect(await eventsOf(acc.id)).toEqual([
        { event: "login_succeeded", account_id: acc.id, session_id: session.id, previous_session_id: null, tenant_id: null, ip_hash: KEYS.auditIp("127.0.0.1") },
      ]);

      // A sessão criada é aceita pelo mecanismo existente (sessão atual e lista de empresas).
      expect((await getSession(app, token)).json()).toMatchObject({ authenticated: true, activeTenantId: acc.tenantId, role: "INSPECTOR" });
      const tenants = await app.inject({ method: "GET", url: LIST_TENANTS_URL, headers: { cookie: `${COOKIE}=${token}` } });
      expect(tenants.json()).toEqual({ tenants: [{ tenantId: acc.tenantId, role: "INSPECTOR", displayName: null }] });
    });

    it("rehash: hash com política mais fraca é regravado com a atual após o login (password_changed_at intacto)", async () => {
      const acc = await member();
      const before = (await admin.query("SELECT password_hash, password_changed_at FROM iam.accounts WHERE id = $1", [acc.id])).rows[0];
      expect((await login(app, acc.email)).statusCode).toBe(200);
      const after = (await admin.query("SELECT password_hash, password_algo, password_changed_at FROM iam.accounts WHERE id = $1", [acc.id])).rows[0];
      expect(after.password_hash).not.toBe(before.password_hash);
      expect(after.password_algo).toBe("argon2id");
      expect(parseArgon2idPhc(after.password_hash)?.passes).toBe(3);
      expect(after.password_changed_at.getTime()).toBe(before.password_changed_at.getTime());
      // A senha continua a mesma.
      expect((await login(app, acc.email)).statusCode).toBe(200);
    });

    it("várias empresas elegíveis → sessão SEM empresa; a seleção usa as rotas existentes", async () => {
      const acc = await account();
      const a = await tenant("active");
      const b = await tenant("trial");
      await membership(acc.id, a, "INSPECTOR");
      await membership(acc.id, b, "SUPER_ADMIN");
      await membership(acc.id, await tenant("suspended"), "SUPER_ADMIN");
      await membership(acc.id, await tenant("active"), "INSPECTOR", "revoked");

      const response = await login(app, acc.email);
      expect(response.json()).toMatchObject({ authenticated: true, activeTenantId: null, role: null, tenantSelectionRequired: true });
      const token = tokenFrom(response.headers["set-cookie"])!;
      expect((await sessionsOf(acc.id))[0].active_tenant_id).toBeNull();
      expect((await getSession(app, token)).json()).toMatchObject({ authenticated: true, tenantSelectionRequired: true });

      const listed = await app.inject({ method: "GET", url: LIST_TENANTS_URL, headers: { cookie: `${COOKIE}=${token}` } });
      expect(listed.json().tenants.map((t: { tenantId: string }) => t.tenantId).sort()).toEqual([a, b].sort());
      const switched = await app.inject({
        method: "PUT",
        url: SWITCH_TENANT_URL,
        headers: { ...json, cookie: `${COOKIE}=${token}` },
        payload: JSON.stringify({ tenantId: b }),
      });
      expect(switched.statusCode).toBe(200);
      const next = tokenFrom(switched.headers["set-cookie"])!;
      expect((await getSession(app, next)).json()).toMatchObject({ authenticated: true, activeTenantId: b, role: "SUPER_ADMIN", tenantSelectionRequired: false });
    });

    it("falhas de credencial: mesma resposta 401, sem sessão, login_failed (conta quando existe)", async () => {
      const wrong = await member();
      const noPassword = await account({ hash: null });
      await membership(noPassword.id, await tenant());
      const bcrypt = await account({ hash: `$2b$10$${"a".repeat(53)}`, algo: "bcrypt" });
      await membership(bcrypt.id, await tenant());
      const disabled = await account({ status: "disabled" });
      await membership(disabled.id, await tenant());
      const locked = await account({ lockedUntil: new Date(Date.now() + 3_600_000).toISOString() });
      await membership(locked.id, await tenant());
      const noTenant = await account();
      await membership(noTenant.id, await tenant("suspended"));
      const conflict = await member();
      await platformAdmin(conflict.id);

      const attempts: [string, string | null, string][] = [
        [wrong.email, wrong.id, "errada-000"],
        [`inexistente-${randomUUID().slice(0, 8)}@exemplo.test`, null, PASSWORD],
        [noPassword.email, noPassword.id, PASSWORD],
        [bcrypt.email, bcrypt.id, PASSWORD],
        [disabled.email, disabled.id, PASSWORD],
        [locked.email, locked.id, PASSWORD],
        [noTenant.email, noTenant.id, PASSWORD],
        [conflict.email, conflict.id, PASSWORD],
      ];
      const bodies = new Set<string>();
      for (const [email, accountId, password] of attempts) {
        const nullEventsBefore = accountId === null ? (await eventsOf(null)).length : 0;
        const response = await login(app, email, password);
        expect(response.statusCode, email).toBe(401);
        expect(response.headers["set-cookie"]).toBeUndefined();
        const { requestId: _id, ...error } = response.json().error;
        bodies.add(JSON.stringify(error));
        if (accountId) {
          expect(await sessionsOf(accountId)).toEqual([]);
          expect((await eventsOf(accountId)).map((e) => e.event)).toEqual(["login_failed"]);
          expect((await eventsOf(accountId))[0]).toMatchObject({ session_id: null, tenant_id: null, ip_hash: KEYS.auditIp("127.0.0.1") });
        } else {
          expect((await eventsOf(null)).length).toBe(nullEventsBefore + 1);
        }
      }
      expect([...bodies]).toEqual([JSON.stringify({ code: "INVALID_CREDENTIALS", message: "E-mail ou senha inválidos." })]);
      // Nenhuma conta teve o hash alterado por tentativa falha.
      expect((await admin.query("SELECT password_algo FROM iam.accounts WHERE id = $1", [bcrypt.id])).rows[0].password_algo).toBe("bcrypt");
    });

    it("auditoria nunca guarda e-mail, senha ou token (nenhuma coluna de texto livre)", async () => {
      const acc = await member();
      await login(app, acc.email, "errada-auditoria-xyz");
      const response = await login(app, acc.email);
      const token = tokenFrom(response.headers["set-cookie"])!;
      const dump = JSON.stringify((await admin.query("SELECT * FROM iam.auth_events WHERE account_id = $1", [acc.id])).rows);
      for (const secret of [acc.email, "errada-auditoria-xyz", PASSWORD, token]) expect(dump).not.toContain(secret);
    });
  });

  describe("sessão anterior no cookie", () => {
    it("da MESMA conta → revogada como substituída ('rotated') na mesma instrução do novo login", async () => {
      const acc = await member();
      const first = tokenFrom((await login(app, acc.email)).headers["set-cookie"])!;
      const second = await login(app, acc.email, PASSWORD, { ...json, cookie: `${COOKIE}=${first}` });
      expect(second.statusCode).toBe(200);
      const [old, current] = await sessionsOf(acc.id);
      expect(old).toMatchObject({ revoked_reason: "rotated" });
      expect(current).toMatchObject({ revoked_at: null });
      // Token antigo: só recusado, sem apagar o cookie (o navegador já tem o novo).
      const stale = await getSession(app, first);
      expect(stale.json()).toEqual({ authenticated: false });
      expect(stale.headers["set-cookie"]).toBeUndefined();
    });

    it("de OUTRA conta → nunca revogada por causa do cookie recebido", async () => {
      const victim = await member();
      const victimToken = tokenFrom((await login(app, victim.email)).headers["set-cookie"])!;
      const other = await member();
      expect((await login(app, other.email, PASSWORD, { ...json, cookie: `${COOKIE}=${victimToken}` })).statusCode).toBe(200);
      expect((await sessionsOf(victim.id)).map((s) => s.revoked_at)).toEqual([null]);
      expect((await getSession(app, victimToken)).json()).toMatchObject({ authenticated: true });
    });

    it("login FALHO com cookie da própria conta → sessão anterior intacta", async () => {
      const acc = await member();
      const token = tokenFrom((await login(app, acc.email)).headers["set-cookie"])!;
      expect((await login(app, acc.email, "errada-123", { ...json, cookie: `${COOKIE}=${token}` })).statusCode).toBe(401);
      expect((await sessionsOf(acc.id)).map((s) => s.revoked_at)).toEqual([null]);
    });

    it("reconferência no banco: empresa suspensa entre a leitura e a escrita → nada criado nem auditado", async () => {
      const acc = await member();
      await admin.query("UPDATE tenancy.tenants SET status = 'suspended' WHERE id = $1", [acc.tenantId]);
      const created = await createLoginSession(db, {
        accountId: acc.id,
        tokenHash: hashSessionToken(generateSessionToken().reveal()),
        principalType: "TENANT_MEMBER",
        activeTenantId: acc.tenantId,
        idleTimeoutMs: 60_000,
        absoluteTimeoutMs: 120_000,
        previousTokenHash: null,
        ipHash: KEYS.auditIp("127.0.0.1"),
        // Política de test (o motivo da recusa aqui é a empresa suspensa, não MFA).
        superAdminRequiresMfa: false,
        platformAdminRequiresMfa: false,
      });
      expect(created).toBeNull();
      expect(await sessionsOf(acc.id)).toEqual([]);
      expect(await eventsOf(acc.id)).toEqual([]);
    });
  });

  describe("logout", () => {
    it("revoga SÓ a sessão atual ('logout'), grava logout, apaga o cookie; repetir é inócuo", async () => {
      const acc = await member();
      const a = tokenFrom((await login(app, acc.email)).headers["set-cookie"])!;
      const b = tokenFrom((await login(app, acc.email)).headers["set-cookie"])!;
      const logout = () => app.inject({ method: "POST", url: LOGOUT_URL, headers: { ...json, cookie: `${COOKIE}=${a}` }, payload: "{}" });

      const first = await logout();
      expect(first.statusCode).toBe(204);
      expect(String(first.headers["set-cookie"])).toMatch(new RegExp(`^${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`));
      const [sessionA, sessionB] = await sessionsOf(acc.id);
      expect(sessionA).toMatchObject({ revoked_reason: "logout" });
      expect(sessionB).toMatchObject({ revoked_at: null });

      expect((await logout()).statusCode).toBe(204);
      const logouts = (await eventsOf(acc.id)).filter((e) => e.event === "logout");
      expect(logouts).toEqual([expect.objectContaining({ session_id: sessionA.id, tenant_id: null })]);

      expect((await getSession(app, a)).json()).toEqual({ authenticated: false });
      expect((await getSession(app, b)).json()).toMatchObject({ authenticated: true });
    });
  });

  describe("limites por e-mail e IP (iam.auth_attempts)", () => {
    it("e-mail: excedido → 429 mesmo com a senha certa, sem verificar nem auditar; só HMACs gravados", async () => {
      const acc = await member();
      for (let i = 0; i < 5; i += 1) expect((await login(app, acc.email, `errada-${i}`)).statusCode).toBe(401);
      const blocked = await login(app, acc.email);
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error.code).toBe("RATE_LIMITED");
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
      expect(await sessionsOf(acc.id)).toEqual([]);
      expect((await eventsOf(acc.id)).map((e) => e.event)).toEqual(Array(5).fill("login_failed"));

      const rows = (await admin.query("SELECT scope, key_hash, attempt_count FROM iam.auth_attempts WHERE key_hash = $1", [KEYS.loginEmail(acc.email)])).rows;
      expect(rows).toEqual([{ scope: "login_email", key_hash: KEYS.loginEmail(acc.email), attempt_count: 6 }]);
      expect(Buffer.compare(rows[0].key_hash, createHash("sha256").update(acc.email).digest())).not.toBe(0);
      const all = JSON.stringify((await admin.query("SELECT * FROM iam.auth_attempts")).rows);
      expect(all).not.toContain(acc.email);
      expect(all).not.toContain("127.0.0.1");
    });

    it("IP: excedido → 429 para qualquer e-mail daquele IP; outro IP segue normal", async () => {
      const acc = await member();
      for (let i = 0; i < 3; i += 1) await login(ipLimited, `x${i}-${randomUUID().slice(0, 6)}@exemplo.test`, PASSWORD, json, "198.51.100.20");
      expect((await login(ipLimited, acc.email, PASSWORD, json, "198.51.100.20")).statusCode).toBe(429);
      expect((await login(ipLimited, acc.email, PASSWORD, json, "198.51.100.21")).statusCode).toBe(200);
    });

    it("concorrência: 25 contagens simultâneas da mesma chave → contagens 1..25 distintas, uma linha com 25", async () => {
      const emailKey = KEYS.loginEmail(`concorrente-${randomUUID()}@exemplo.test`);
      const ipKey = KEYS.loginIp("203.0.113.77");
      const results = await Promise.all(Array.from({ length: 25 }, () => countLoginAttempts(db, { emailKey, ipKey, windowMs: 86_400_000 })));
      const emailCounts = results.map((r) => r.find((c) => c.scope === "login_email")!.attemptCount).sort((x, y) => x - y);
      expect(emailCounts).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
      const rows = (await admin.query("SELECT attempt_count FROM iam.auth_attempts WHERE scope = 'login_email' AND key_hash = $1", [emailKey])).rows;
      expect(rows).toEqual([{ attempt_count: 25 }]);
    });

    it("concorrência HTTP: 12 logins simultâneos com a senha certa e limite 5 → exatamente 5 sessões", async () => {
      const acc = await member();
      const responses = await Promise.all(Array.from({ length: 12 }, () => login(app, acc.email)));
      const statuses = responses.map((r) => r.statusCode);
      expect(statuses.filter((s) => s === 200)).toHaveLength(5);
      expect(statuses.filter((s) => s === 429)).toHaveLength(7);
      expect(await sessionsOf(acc.id)).toHaveLength(5);
      expect((await eventsOf(acc.id)).filter((e) => e.event === "login_succeeded")).toHaveLength(5);
    });
  });

  describe("PLATFORM_ADMIN e MFA (D2)", () => {
    it("fora de production: login de administrador → sessão PLATFORM_ADMIN sem empresa e sem MFA", async () => {
      const acc = await account();
      await platformAdmin(acc.id);
      const response = await login(app, acc.email);
      expect(response.json()).toMatchObject({ authenticated: true, principalType: "PLATFORM_ADMIN", activeTenantId: null, role: null, mfaVerified: false });
      expect((await sessionsOf(acc.id))[0]).toMatchObject({ principal_type: "PLATFORM_ADMIN", active_tenant_id: null, mfa_verified_at: null });
    });

    it("production: senha certa de administrador → 401 genérico, nenhuma sessão, login_failed", async () => {
      const acc = await account();
      await platformAdmin(acc.id);
      const response = await login(prod, acc.email, PASSWORD, prodJson);
      expect(response.statusCode).toBe(401);
      expect(response.json().error.code).toBe("INVALID_CREDENTIALS");
      expect(await sessionsOf(acc.id)).toEqual([]);
      expect((await eventsOf(acc.id)).map((e) => e.event)).toEqual(["login_failed"]);
    });

    it("production: membro comum entra só com senha (cookie __Host-, Secure)", async () => {
      const acc = await member();
      const response = await login(prod, acc.email, PASSWORD, prodJson);
      expect(response.statusCode).toBe(200);
      expect(String(response.headers["set-cookie"])).toMatch(/^__Host-torres_vistoria_sid=[A-Za-z0-9_-]{43}; Path=\/; HttpOnly; SameSite=Lax; Secure$/);
    });

    it("production: sessão de administrador inserida FORA do login → sem identidade até mfa_verified_at", async () => {
      const acc = await account();
      await platformAdmin(acc.id);
      const token = generateSessionToken().reveal();
      await admin.query(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '1 hour', now() + interval '2 hours')`,
        [acc.id, hashSessionToken(token)],
      );
      const before = await getSession(prod, token, PROD_COOKIE);
      expect(before.json()).toEqual({ authenticated: false });
      // A mesma sessão vale fora de production (regra só do ambiente de produção).
      expect((await getSession(app, token)).json()).toMatchObject({ authenticated: true, principalType: "PLATFORM_ADMIN" });

      await admin.query("UPDATE iam.sessions SET mfa_verified_at = now() WHERE token_hash = $1", [hashSessionToken(token)]);
      expect((await getSession(prod, token, PROD_COOKIE)).json()).toMatchObject({ authenticated: true, principalType: "PLATFORM_ADMIN", mfaVerified: true });
    });
  });
});
