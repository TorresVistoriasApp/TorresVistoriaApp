import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { LIST_TENANTS_URL } from "../../server/src/modules/auth/session/active-tenant.routes.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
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
 * P1.4.3.1 — `displayName` na listagem de empresas da sessão contra
 * PostgreSQL REAL e LOCAL.
 *
 * Roda só com TORRES_TEST_DATABASE_URL validada por support/test-database.ts
 * (ausente → pulado; definida mas recusada → falha). Cria
 * `torres_stntest_<aleatório>`, aplica TODAS as migrations só nesse banco, usa
 * dados sintéticos e remove o banco ao final. Nenhum dado de `torres_dev` é
 * lido ou alterado. Duas aplicações reais sobre o mesmo banco: `test` e
 * `production` (regra de MFA de SUPER_ADMIN ativa).
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
const sink = { write: () => undefined };

describe.skipIf(resolution.status === "absent")("displayName na listagem de empresas (PostgreSQL local)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let test: FastifyInstance;
  let prod: FastifyInstance;

  const env = (overrides: Record<string, string> = {}) => ({
    NODE_ENV: "test",
    DATABASE_URL: temp.url,
    DATABASE_TLS: "disable",
    AUTH_VISTORIA_ORIGINS: "http://localhost:3000",
    AUTH_RATE_LIMIT_HMAC_KEY: "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx",
    API_RATE_LIMIT_MAX: "100000",
    ...overrides,
  });

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "stn");
    config = loadConfig(env());
    await runMigrations({ config: config.database, direction: "up", logger });
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    test = await buildApp({ config, logDestination: sink });
    prod = await buildApp({
      config: withoutDatabaseTls(loadConfig(env({ NODE_ENV: "production", ...PRODUCTION_REQUIRED, DATABASE_TLS: "verify", AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test", AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test" }))),
      logDestination: sink,
    });
  });

  afterAll(async () => {
    try {
      await Promise.all([test, prod].filter(Boolean).map((app) => app.close()));
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  });

  async function account() {
    const id = randomUUID();
    await admin.query("INSERT INTO iam.accounts (id, email, status) VALUES ($1, $2, 'active')", [id, `stn-${id.slice(0, 8)}@exemplo.test`]);
    return id;
  }
  async function tenant(displayName: string | null, status = "active") {
    const id = randomUUID();
    await admin.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, $2, $3)", [id, status, displayName]);
    return id;
  }
  async function membership(accountId: string, tenantId: string, role = "INSPECTOR", status = "active") {
    await admin.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, $4)", [accountId, tenantId, role, status]);
  }
  /** Sessão TENANT_MEMBER sem empresa ativa (a listagem só exige sessão). */
  async function session(accountId: string, mfa = false) {
    const token = generateSessionToken().reveal();
    await admin.query(
      `INSERT INTO iam.sessions (account_id, token_hash, principal_type, mfa_verified_at, idle_expires_at, absolute_expires_at)
       VALUES ($1, $2, 'TENANT_MEMBER', CASE WHEN $3::boolean THEN now() END, now() + interval '1 hour', now() + interval '2 hours')`,
      [accountId, hashSessionToken(token), mfa],
    );
    return token;
  }
  const list = (app: FastifyInstance, cookieName: string, token?: string) =>
    app.inject({ method: "GET", url: LIST_TENANTS_URL, headers: token ? { cookie: `${cookieName}=${token}` } : {} });
  const listTest = (token?: string) => list(test, "torres_vistoria_sid", token);
  const listProd = (token: string) => list(prod, "__Host-torres_vistoria_sid", token);

  it("todas as conexões apontam para o banco TEMPORÁRIO (nunca torres_dev)", async () => {
    assertTemporaryDatabaseName(temp.name, "stn");
    expect((await admin.query("SELECT current_database() AS name")).rows[0].name).toBe(temp.name);
    expect((await test.db!.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name).toBe(temp.name);
  });

  it("nome preenchido (com acentos) e nome nulo, vários vínculos, exatamente como persistidos", async () => {
    const id = await account();
    const named = await tenant("Vistorias São João & Cia.");
    const unnamed = await tenant(null, "trial");
    await membership(id, named, "INSPECTOR");
    await membership(id, unnamed, "SUPER_ADMIN");
    const response = await listTest(await session(id));
    expect(response.statusCode).toBe(200);
    const byId = new Map(response.json().tenants.map((t: { tenantId: string }) => [t.tenantId, t]));
    expect(byId.get(named)).toEqual({ tenantId: named, role: "INSPECTOR", displayName: "Vistorias São João & Cia." });
    expect(byId.get(unnamed)).toEqual({ tenantId: unnamed, role: "SUPER_ADMIN", displayName: null });
    expect(byId.size).toBe(2);
  });

  it("mudança do nome no banco aparece na próxima listagem (nada em cache)", async () => {
    const id = await account();
    const tenantId = await tenant(null);
    await membership(id, tenantId);
    const token = await session(id);
    expect((await listTest(token)).json().tenants[0].displayName).toBeNull();
    await admin.query("UPDATE tenancy.tenants SET display_name = 'Nome Novo' WHERE id = $1", [tenantId]);
    expect((await listTest(token)).json().tenants[0].displayName).toBe("Nome Novo");
  });

  it("empresas não autorizadas não aparecem: outra conta, vínculo suspenso/revogado, empresa suspensa/cancelada", async () => {
    const id = await account();
    const ok = await tenant("Autorizada");
    await membership(id, ok);
    await membership(id, await tenant("Empresa Suspensa", "suspended"));
    await membership(id, await tenant("Empresa Cancelada", "canceled"));
    await membership(id, await tenant("Vinculo Suspenso"), "INSPECTOR", "suspended");
    await membership(id, await tenant("Vinculo Revogado"), "INSPECTOR", "revoked");
    await membership(await account(), await tenant("Empresa Alheia"));
    const response = await listTest(await session(id));
    expect(response.json()).toEqual({ tenants: [{ tenantId: ok, role: "INSPECTOR", displayName: "Autorizada" }] });
    for (const hidden of ["Empresa Suspensa", "Empresa Cancelada", "Vinculo Suspenso", "Vinculo Revogado", "Empresa Alheia"]) {
      expect(response.body).not.toContain(hidden);
    }
  });

  // P1.5.3.1: dados da conta autenticada, com o SQL e o papel reais.
  it("identidade da sessão: conta e empresa ativa; vínculo revogado → 401 sem dados", async () => {
    const id = await account();
    const tenantId = await tenant("Empresa Ativa");
    await membership(id, tenantId);
    const token = await session(id);
    const identity = () => test.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie: `torres_vistoria_sid=${token}` } });
    const email = `stn-${id.slice(0, 8)}@exemplo.test`;

    const publicSession = { id: expect.stringMatching(/^[0-9a-f-]{36}$/) };
    expect((await identity()).json()).toEqual({ session: publicSession, account: { id, email, name: null }, tenant: null });
    await admin.query("UPDATE iam.sessions SET active_tenant_id = $2 WHERE account_id = $1", [id, tenantId]);
    expect((await identity()).json()).toEqual({
      session: publicSession,
      account: { id, email, name: null },
      tenant: { id: tenantId, displayName: "Empresa Ativa", role: "INSPECTOR" },
    });
    await admin.query("UPDATE iam.memberships SET status = 'revoked' WHERE account_id = $1", [id]);
    const refused = await identity();
    expect(refused.statusCode).toBe(401);
    expect(refused.body).not.toContain(email);
  });

  it("sem sessão válida → 401, sem nenhum nome", async () => {
    const id = await account();
    await membership(id, await tenant("Nome Protegido"));
    for (const response of [await listTest(), await listTest(generateSessionToken().reveal())]) {
      expect(response.statusCode).toBe(401);
      expect(response.body).not.toContain("Nome Protegido");
    }
  });

  it("production: SUPER_ADMIN sem MFA oculto com o nome; com MFA na sessão, visível", async () => {
    const id = await account();
    const inspector = await tenant("Empresa Inspetor");
    const blocked = await tenant("Empresa Admin Bloqueada");
    await membership(id, inspector, "INSPECTOR");
    await membership(id, blocked, "SUPER_ADMIN");

    const withoutMfa = await listProd(await session(id, false));
    expect(withoutMfa.json()).toEqual({ tenants: [{ tenantId: inspector, role: "INSPECTOR", displayName: "Empresa Inspetor" }] });
    expect(withoutMfa.body).not.toContain("Empresa Admin Bloqueada");

    const withMfa = await listProd(await session(id, true));
    expect(withMfa.json().tenants.map((t: { displayName: string }) => t.displayName).sort()).toEqual(["Empresa Admin Bloqueada", "Empresa Inspetor"]);
  });
});
