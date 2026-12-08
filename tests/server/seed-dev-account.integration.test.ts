import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { getMigrationStatus, runMigrations } from "../../server/src/infra/database/migrations.ts";
import { CURRENT_SESSION_URL, LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import {
  assertMigrationsApplied,
  buildSeedPlan,
  DEV_SEED_DATABASE,
  executeSeedPlan,
  parseSeedArgs,
  SeedRefusedError,
  type DevSeedPlan,
} from "../../server/scripts/seed-dev-account-core.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.4.3.4c.7 — gravação REAL do seed de desenvolvimento, só em banco TEMPORÁRIO.
 *
 * Roda apenas com TORRES_TEST_DATABASE_URL validada por support/test-database.ts
 * (ausente → pulado). Cria `torres_logintest_<aleatório>` (prefixo do helper),
 * aplica as migrations SÓ nele e o remove ao final. NUNCA usa `torres_dev`: por
 * isso exercita `executeSeedPlan` (a transação) diretamente; os guardas de
 * destino (que exigem exatamente torres_dev) são cobertos por
 * seed-dev-account.test.ts, sem banco.
 *
 * Prova, com a aplicação REAL (`buildApp` + `inject`), que a conta criada faz
 * login: uma empresa → área da empresa; duas → seleção; administrador da
 * plataforma (NODE_ENV=test, sem exigência de MFA) → PLATFORM_ADMIN.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtc2VlZC1kZXYtYzctMTIz";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Seed-Ficticia-123";
const headers = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sink = { write: () => undefined };

describe.skipIf(resolution.status === "absent")("seed de conta de desenvolvimento no PostgreSQL local (integração, banco temporário)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "login");
    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: temp.url,
      DATABASE_TLS: "disable",
      AUTH_VISTORIA_ORIGINS: ORIGIN,
      AUTH_RATE_LIMIT_HMAC_KEY: TEST_HMAC_KEY,
      AUTH_LOGIN_EMAIL_MAX: "1000",
      AUTH_LOGIN_IP_MAX: "100000",
      API_RATE_LIMIT_MAX: "100000",
    });
    await runMigrations({ config: config.database, direction: "up", logger });
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    app = await buildApp({ config, logDestination: sink });
  });

  afterAll(async () => {
    try {
      await app?.close();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  });

  const hasher = () => createPasswordHasher({ config: config.passwordHashing });
  let counter = 0;
  const newId = () => randomUUID();
  async function seed(args: string[]): Promise<DevSeedPlan> {
    const plan = buildSeedPlan(parseSeedArgs(args), await hasher().hash(PASSWORD), newId);
    await executeSeedPlan(admin, plan);
    return plan;
  }
  const email = () => `seed-${++counter}-${Date.now()}@exemplo.test`;

  async function login(address: string) {
    const response = await app.inject({ method: "POST", url: LOGIN_URL, headers, payload: { email: address, password: PASSWORD } });
    const cookie = response.cookies.find((item) => item.name === COOKIE);
    const session = cookie
      ? await app.inject({ method: "GET", url: CURRENT_SESSION_URL, headers: { cookie: `${COOKIE}=${cookie.value}` } })
      : null;
    return { status: response.statusCode, session: session?.json() as Record<string, unknown> | undefined };
  }

  it("banco temporário (nunca torres_dev) com todas as migrations aplicadas", async () => {
    expect(temp.name).not.toBe(DEV_SEED_DATABASE);
    expect(temp.name).toMatch(/^torres_logintest_[0-9a-f]{12}$/);
    assertMigrationsApplied(await getMigrationStatus({ config: config.database }));
  });

  it("uma empresa: conta, empresa e vínculo active; nada em sessões, tentativas ou eventos; login → área da empresa", async () => {
    const address = email();
    const plan = await seed(["--email", address.toUpperCase(), "--tenant", "Empresa Seed A:INSPECTOR"]);
    const account = await admin.query("SELECT email, status, password_algo, password_hash LIKE '$argon2id$%' AS argon FROM iam.accounts WHERE id = $1", [plan.account.id]);
    expect(account.rows).toEqual([{ email: address, status: "active", password_algo: "argon2id", argon: true }]);
    const tenant = await admin.query("SELECT status, display_name FROM tenancy.tenants WHERE id = $1", [plan.tenants[0]!.id]);
    expect(tenant.rows).toEqual([{ status: "active", display_name: "Empresa Seed A" }]);
    const membership = await admin.query("SELECT role, status FROM iam.memberships WHERE account_id = $1", [plan.account.id]);
    expect(membership.rows).toEqual([{ role: "INSPECTOR", status: "active" }]);
    for (const table of ["iam.sessions", "iam.auth_events"]) {
      const rows = await admin.query(`SELECT count(*)::int AS n FROM ${table} WHERE account_id = $1`, [plan.account.id]);
      expect(rows.rows[0], table).toEqual({ n: 0 });
    }
    expect((await admin.query("SELECT count(*)::int AS n FROM iam.auth_attempts")).rows[0]).toEqual({ n: 0 });

    const result = await login(address);
    expect(result.status).toBe(200);
    expect(result.session).toMatchObject({
      authenticated: true,
      principalType: "TENANT_MEMBER",
      activeTenantId: plan.tenants[0]!.id,
      role: "INSPECTOR",
      tenantSelectionRequired: false,
    });
  });

  it("duas empresas → login exige seleção", async () => {
    const address = email();
    await seed(["--email", address, "--tenant", "Empresa Seed B:SUPER_ADMIN", "--tenant", "Empresa Seed C:INSPECTOR"]);
    const result = await login(address);
    expect(result.status).toBe(200);
    expect(result.session).toMatchObject({ principalType: "TENANT_MEMBER", activeTenantId: null, tenantSelectionRequired: true });
  });

  it("--platform-admin: sem vínculos; login → PLATFORM_ADMIN", async () => {
    const address = email();
    const plan = await seed(["--email", address, "--platform-admin"]);
    expect((await admin.query("SELECT count(*)::int AS n FROM iam.memberships WHERE account_id = $1", [plan.account.id])).rows[0]).toEqual({ n: 0 });
    expect((await admin.query("SELECT status, granted_by FROM iam.platform_admins WHERE account_id = $1", [plan.account.id])).rows).toEqual([
      { status: "active", granted_by: null },
    ]);
    const result = await login(address);
    expect(result.status).toBe(200);
    expect(result.session).toMatchObject({ principalType: "PLATFORM_ADMIN", activeTenantId: null, role: null });
  });

  it("e-mail já existente → recusado, nada substituído", async () => {
    const address = email();
    const first = await seed(["--email", address, "--tenant", "Empresa Seed D:INSPECTOR"]);
    await expect(seed(["--email", address, "--tenant", "Empresa Seed E:SUPER_ADMIN"])).rejects.toBeInstanceOf(SeedRefusedError);
    const rows = await admin.query("SELECT id FROM iam.accounts WHERE email = $1", [address]);
    expect(rows.rows).toEqual([{ id: first.account.id }]);
    expect((await admin.query("SELECT count(*)::int AS n FROM tenancy.tenants WHERE display_name = 'Empresa Seed E'")).rows[0]).toEqual({ n: 0 });
  });

  it("falha no meio da transação (empresa repetida) → ROLLBACK: nenhuma conta, empresa ou vínculo fica", async () => {
    const address = email();
    const valid = buildSeedPlan(
      parseSeedArgs(["--email", address, "--tenant", "Empresa Seed F:INSPECTOR", "--tenant", "Empresa Seed G:INSPECTOR"]),
      await hasher().hash(PASSWORD),
      newId,
    );
    // Mesmo id nas duas empresas: a segunda inserção viola a chave primária.
    const broken: DevSeedPlan = { ...valid, tenants: [valid.tenants[0]!, { ...valid.tenants[1]!, id: valid.tenants[0]!.id }] };
    await expect(executeSeedPlan(admin, broken)).rejects.toMatchObject({ code: "23505" });
    expect((await admin.query("SELECT count(*)::int AS n FROM iam.accounts WHERE email = $1", [address])).rows[0]).toEqual({ n: 0 });
    expect((await admin.query("SELECT count(*)::int AS n FROM tenancy.tenants WHERE id = $1", [valid.tenants[0]!.id])).rows[0]).toEqual({ n: 0 });
    expect((await admin.query("SELECT count(*)::int AS n FROM iam.memberships WHERE account_id = $1", [valid.account.id])).rows[0]).toEqual({ n: 0 });
  });
});
