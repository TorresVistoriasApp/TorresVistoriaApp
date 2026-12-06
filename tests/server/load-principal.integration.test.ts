import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { requirePrincipal } from "../../server/src/modules/auth/auth-plugin.ts";
import { createPrincipalLoader, type PrincipalLoader } from "../../server/src/modules/auth/principal/load-principal.ts";
import {
  createSessionService,
  type IssuedSession,
  type SessionPrincipal,
  type SessionService,
} from "../../server/src/modules/auth/session/session-service.ts";
import {
  createTemporaryDatabase,
  requireTestTarget,
  resolveTestDatabaseUrl,
  type TemporaryDatabase,
} from "./support/test-database.ts";

/**
 * P1.3.4D — `loadPrincipal` contra PostgreSQL REAL e LOCAL (allowlist na
 * P1.3.4E.1; papéis empresariais na P1.3.5.1/P1.3.5.3). Roda só com
 * TORRES_TEST_DATABASE_URL validada por support/test-database.ts (definida mas
 * recusada → os testes falham). Cria `torres_printest_<aleatório>`, aplica
 * TODAS as migrations do repositório nesse banco temporário, usa só dados
 * sintéticos e remove o banco ao final.
 *
 * Sessões nascem pelo serviço real (createSession) e são validadas pelo serviço
 * real (resolveSession); a empresa ativa é gravada direto no banco, porque não
 * há troca de empresa nesta etapa. As mudanças de estado (revogar vínculo,
 * suspender empresa...) são feitas por uma conexão administrativa separada.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe.skipIf(resolution.status === "absent")("loadPrincipal no PostgreSQL local (integração)", () => {
  let temp: TemporaryDatabase;
  let config: ApiConfig;
  /** Conexão administrativa do teste (fora da API) para preparar e alterar dados. */
  let admin: pg.Client;
  let db: Database;
  let sessions: SessionService;
  let loader: PrincipalLoader;

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "prin");
    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: temp.url,
      DATABASE_TLS: "disable",
      AUTH_VISTORIA_ORIGINS: "http://localhost:3000",
    });
    await runMigrations({ config: config.database, direction: "up", logger });
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    db = createPostgresDatabase(config.database!, { logger });
    sessions = createSessionService({ db, config: config.session, environment: "test" });
    loader = createPrincipalLoader({ db, environment: config.env });
  });

  afterAll(async () => {
    try {
      await db?.close();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  });

  // -------------------------------------------------------------------------
  // Dados sintéticos
  // -------------------------------------------------------------------------

  async function account(status = "active") {
    const id = randomUUID();
    await admin.query("INSERT INTO iam.accounts (id, email, status) VALUES ($1, $2, $3)", [id, `prin-${id.slice(0, 8)}@exemplo.test`, status]);
    return id;
  }

  async function tenant(status = "active") {
    const id = randomUUID();
    await admin.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, $2)", [id, status]);
    return id;
  }

  async function membership(accountId: string, tenantId: string, role = "INSPECTOR", status = "active") {
    const result = await admin.query<{ id: string }>(
      "INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, $4) RETURNING id",
      [accountId, tenantId, role, status],
    );
    return result.rows[0]!.id;
  }

  async function platformAdmin(accountId: string) {
    await admin.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [accountId]);
  }

  /** Sessão real; com `tenantId`, grava a empresa ativa (a FK exige vínculo da mesma conta). */
  async function sessionFor(
    accountId: string,
    principalType: "PLATFORM_ADMIN" | "TENANT_MEMBER" | "PENDING_INSPECTOR",
    tenantId: string | null = null,
  ): Promise<{ issued: IssuedSession; current: () => Promise<SessionPrincipal> }> {
    const issued = (await sessions.createSession({ product: "vistoria", accountId, principalType }))!;
    if (tenantId) {
      await admin.query("UPDATE iam.sessions SET active_tenant_id = $2 WHERE id = $1", [issued.principal.sessionId, tenantId]);
    }
    const current = async () => {
      const resolved = await sessions.resolveSession("vistoria", issued.token.reveal());
      if (!resolved.ok) throw new Error(`sessão recusada: ${resolved.reason}`);
      return resolved.principal;
    };
    return { issued, current };
  }

  const load = async (session: { current: () => Promise<SessionPrincipal> }) => loader.loadPrincipal(await session.current());

  // -------------------------------------------------------------------------
  // Casos
  // -------------------------------------------------------------------------

  it("administrador da plataforma: ativo aceito; revogado recusado na próxima resolução", async () => {
    const id = await account();
    await platformAdmin(id);
    const session = await sessionFor(id, "PLATFORM_ADMIN");
    const first = await load(session);
    expect(first).toEqual({ ok: true, principal: { type: "PLATFORM_ADMIN", accountId: id, sessionId: session.issued.principal.sessionId } });

    await admin.query("UPDATE iam.platform_admins SET status = 'revoked', revoked_at = now() WHERE account_id = $1", [id]);
    expect(await load(session)).toEqual({ ok: false, reason: "not_platform_admin" });
  });

  it("membro: papel do banco; mudança de papel e revogação valem na próxima resolução", async () => {
    const id = await account();
    const company = await tenant("trial");
    const membershipId = await membership(id, company, "INSPECTOR");
    const session = await sessionFor(id, "TENANT_MEMBER", company);

    expect(await load(session)).toEqual({
      ok: true,
      principal: {
        type: "TENANT_MEMBER",
        accountId: id,
        sessionId: session.issued.principal.sessionId,
        tenantId: company,
        membershipId,
        role: "INSPECTOR",
      },
    });

    await admin.query("UPDATE iam.memberships SET role = 'SUPER_ADMIN' WHERE id = $1", [membershipId]);
    expect(await load(session)).toMatchObject({ ok: true, principal: { role: "SUPER_ADMIN" } });

    await admin.query("UPDATE iam.memberships SET status = 'suspended' WHERE id = $1", [membershipId]);
    expect(await load(session)).toEqual({ ok: false, reason: "membership_inactive" });

    await admin.query("UPDATE iam.memberships SET status = 'revoked' WHERE id = $1", [membershipId]);
    expect(await load(session)).toEqual({ ok: false, reason: "membership_inactive" });
  });

  it("empresa: trial e active aceitas; suspended e canceled recusadas", async () => {
    const id = await account();
    const company = await tenant("active");
    await membership(id, company);
    const session = await sessionFor(id, "TENANT_MEMBER", company);
    const setStatus = (status: string) => admin.query("UPDATE tenancy.tenants SET status = $2 WHERE id = $1", [company, status]);

    expect(await load(session)).toMatchObject({ ok: true });
    await setStatus("suspended");
    expect(await load(session)).toEqual({ ok: false, reason: "tenant_inactive" });
    await setStatus("canceled");
    expect(await load(session)).toEqual({ ok: false, reason: "tenant_inactive" });
    await setStatus("trial");
    expect(await load(session)).toMatchObject({ ok: true });
  });

  it("membro sem empresa ativa na sessão → tenant_not_selected", async () => {
    const id = await account();
    await membership(id, await tenant());
    expect(await load(await sessionFor(id, "TENANT_MEMBER"))).toEqual({ ok: false, reason: "tenant_not_selected" });
  });

  it("conta locked ou disabled depois da validação da sessão → account_inactive", async () => {
    for (const status of ["locked", "disabled"]) {
      const id = await account();
      const company = await tenant();
      await membership(id, company);
      const session = await sessionFor(id, "TENANT_MEMBER", company);
      const validated = await session.current();
      await admin.query("UPDATE iam.accounts SET status = $2 WHERE id = $1", [id, status]);
      expect(await loader.loadPrincipal(validated), status).toEqual({ ok: false, reason: "account_inactive" });
    }
  });

  it("sessão revogada depois da validação → session_revoked", async () => {
    const id = await account();
    await platformAdmin(id);
    const session = await sessionFor(id, "PLATFORM_ADMIN");
    const validated = await session.current();
    await sessions.revokeSession(validated.sessionId, "logout");
    expect(await loader.loadPrincipal(validated)).toEqual({ ok: false, reason: "session_revoked" });
  });

  it("conflito: administrador ativo com vínculo ativo é recusado nos DOIS tipos de sessão", async () => {
    const id = await account();
    const company = await tenant();
    await membership(id, company);
    await platformAdmin(id);
    expect(await load(await sessionFor(id, "PLATFORM_ADMIN"))).toEqual({ ok: false, reason: "identity_conflict" });
    expect(await load(await sessionFor(id, "TENANT_MEMBER", company))).toEqual({ ok: false, reason: "identity_conflict" });
  });

  it("tipo declarado diverge da identidade real → principal_type_mismatch", async () => {
    const memberOnly = await account();
    await membership(memberOnly, await tenant());
    expect(await load(await sessionFor(memberOnly, "PLATFORM_ADMIN"))).toEqual({ ok: false, reason: "principal_type_mismatch" });
  });

  it("PENDING_INSPECTOR → unsupported_principal_type", async () => {
    const id = await account();
    expect(await load(await sessionFor(id, "PENDING_INSPECTOR"))).toEqual({ ok: false, reason: "unsupported_principal_type" });
  });

  it("pela aplicação: requirePrincipal 200 e, após suspender a empresa, 401 na requisição seguinte", async () => {
    const app = await buildApp({ config });
    app.get(
      "/api/v1/vistoria/identidade",
      { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } } },
      async (request) =>
      requirePrincipal(request),
    );
    try {
      const id = await account();
      const company = await tenant();
      await membership(id, company, "SUPER_ADMIN");
      const session = await sessionFor(id, "TENANT_MEMBER", company);
      const request = () =>
        app.inject({
          method: "GET",
          url: "/api/v1/vistoria/identidade",
          headers: { cookie: `torres_vistoria_sid=${session.issued.token.reveal()}` },
        });

      const ok = await request();
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toMatchObject({ type: "TENANT_MEMBER", tenantId: company, role: "SUPER_ADMIN" });

      await admin.query("UPDATE tenancy.tenants SET status = 'suspended' WHERE id = $1", [company]);
      expect((await request()).statusCode).toBe(401);
    } finally {
      await app.close();
    }
  });

  // -------------------------------------------------------------------------
  // P1.3.4E.1 — allowlist por rota com identidades reais
  // -------------------------------------------------------------------------

  describe("allowlist por rota (P1.3.4E.1)", () => {
    async function appWithRoutes() {
      const app = await buildApp({ config });
      app.get(
        "/api/v1/vistoria/so-membro",
        { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } } },
        async (request) => requirePrincipal(request),
      );
      app.get("/api/v1/vistoria/so-admin", { config: { auth: { requirePrincipal: { allow: ["PLATFORM_ADMIN"] } } } }, async (request) =>
        requirePrincipal(request),
      );
      // P1.3.5.1: allowlist mista deixou de ser aceita; a terceira rota restringe o papel.
      app.get(
        "/api/v1/vistoria/so-super-admin",
        { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } } } },
        async (request) => requirePrincipal(request),
      );
      const get = (url: string, session: { issued: IssuedSession }) =>
        app.inject({ method: "GET", url, headers: { cookie: `torres_vistoria_sid=${session.issued.token.reveal()}` } });
      return { app, get };
    }

    it("administrador real em rota exclusiva de membro → 403; na rota de administrador → 200", async () => {
      const { app, get } = await appWithRoutes();
      try {
        const id = await account();
        await platformAdmin(id);
        const session = await sessionFor(id, "PLATFORM_ADMIN");
        const denied = await get("/api/v1/vistoria/so-membro", session);
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error.code).toBe("FORBIDDEN");
        expect(denied.headers["set-cookie"]).toBeUndefined();
        expect((await get("/api/v1/vistoria/so-admin", session)).statusCode).toBe(200);
        // A sessão não foi revogada pelo 403.
        const row = await admin.query("SELECT revoked_at FROM iam.sessions WHERE id = $1", [session.issued.principal.sessionId]);
        expect(row.rows[0].revoked_at).toBeNull();
      } finally {
        await app.close();
      }
    });

    it("membro real em rota exclusiva de administrador → 403; na rota de membro → 200; papel fora da rota → 403", async () => {
      const { app, get } = await appWithRoutes();
      try {
        const id = await account();
        const company = await tenant();
        await membership(id, company);
        const session = await sessionFor(id, "TENANT_MEMBER", company);
        expect((await get("/api/v1/vistoria/so-admin", session)).statusCode).toBe(403);
        expect((await get("/api/v1/vistoria/so-membro", session)).json()).toMatchObject({ type: "TENANT_MEMBER", tenantId: company });
        // Vínculo INSPECTOR (padrão do helper) em rota só de SUPER_ADMIN.
        expect((await get("/api/v1/vistoria/so-super-admin", session)).statusCode).toBe(403);
      } finally {
        await app.close();
      }
    });

    it("identidade em conflito (admin ativo + vínculo ativo) → 401 em todas as rotas, inclusive a de papel restrito", async () => {
      const { app, get } = await appWithRoutes();
      try {
        const id = await account();
        const company = await tenant();
        await membership(id, company);
        await platformAdmin(id);
        const asAdmin = await sessionFor(id, "PLATFORM_ADMIN");
        const asMember = await sessionFor(id, "TENANT_MEMBER", company);
        for (const url of ["/api/v1/vistoria/so-membro", "/api/v1/vistoria/so-admin", "/api/v1/vistoria/so-super-admin"]) {
          expect((await get(url, asAdmin)).statusCode, `admin ${url}`).toBe(401);
          expect((await get(url, asMember)).statusCode, `membro ${url}`).toBe(401);
        }
      } finally {
        await app.close();
      }
    });
  });

  // -------------------------------------------------------------------------
  // P1.3.5.3 — papéis empresariais com vínculos reais
  // -------------------------------------------------------------------------

  describe("papéis empresariais com vínculos reais (P1.3.5.3)", () => {
    /** Rotas só desta suíte (não são rotas de negócio). */
    async function appWithRoleRoutes() {
      const app = await buildApp({ config });
      app.get(
        "/api/v1/vistoria/papel/so-super-admin",
        { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } } } },
        async (request) => requirePrincipal(request),
      );
      app.get(
        "/api/v1/vistoria/papel/ambos",
        { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } } },
        async (request) => requirePrincipal(request),
      );
      const get = (url: string, session: { issued: IssuedSession }) =>
        app.inject({ method: "GET", url, headers: { cookie: `torres_vistoria_sid=${session.issued.token.reveal()}` } });
      return { app, get };
    }

    /** Membro real (conta + empresa + vínculo) com sessão real apontando para a empresa. */
    async function memberWithRole(role: "SUPER_ADMIN" | "INSPECTOR") {
      const id = await account();
      const company = await tenant();
      const membershipId = await membership(id, company, role);
      const session = await sessionFor(id, "TENANT_MEMBER", company);
      return { id, company, membershipId, session };
    }

    /** Estado da sessão no banco (a fonte de verdade, não a resposta HTTP). */
    async function sessionRow(sessionId: string) {
      const result = await admin.query<{ revoked_at: Date | null; principal_type: string; active_tenant_id: string | null }>(
        "SELECT revoked_at, principal_type, active_tenant_id FROM iam.sessions WHERE id = $1",
        [sessionId],
      );
      return result.rows[0]!;
    }

    it("A — SUPER_ADMIN real na rota exclusiva de SUPER_ADMIN → 200 com o papel do banco", async () => {
      const { app, get } = await appWithRoleRoutes();
      try {
        const { id, company, membershipId, session } = await memberWithRole("SUPER_ADMIN");
        const response = await get("/api/v1/vistoria/papel/so-super-admin", session);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({
          type: "TENANT_MEMBER",
          accountId: id,
          sessionId: session.issued.principal.sessionId,
          tenantId: company,
          membershipId,
          role: "SUPER_ADMIN",
        });
      } finally {
        await app.close();
      }
    });

    it("B — INSPECTOR real na rota exclusiva de SUPER_ADMIN → 403 FORBIDDEN; sessão continua ativa no banco", async () => {
      const { app, get } = await appWithRoleRoutes();
      try {
        const { company, session } = await memberWithRole("INSPECTOR");
        const sessionId = session.issued.principal.sessionId;
        const before = await sessionRow(sessionId);

        const denied = await get("/api/v1/vistoria/papel/so-super-admin", session);
        expect(denied.statusCode).toBe(403);
        expect(denied.json().error.code).toBe("FORBIDDEN");
        expect(denied.body).not.toMatch(/SUPER_ADMIN|INSPECTOR/);
        expect(denied.headers["set-cookie"]).toBeUndefined();

        // Sessão intacta no banco: não revogada, mesmo tipo e mesma empresa ativa.
        const after = await sessionRow(sessionId);
        expect(after.revoked_at).toBeNull();
        expect(after).toEqual(before);
        expect(after.active_tenant_id).toBe(company);
        // E continua válida para o serviço real de sessão e numa rota que aceita o papel.
        await expect(session.current()).resolves.toMatchObject({ sessionId, accountId: session.issued.principal.accountId });
        expect((await get("/api/v1/vistoria/papel/ambos", session)).json()).toMatchObject({ role: "INSPECTOR", tenantId: company });
      } finally {
        await app.close();
      }
    });

    it("C — papel alterado no banco entre requisições, com a mesma sessão: 403 → 200 → 403", async () => {
      const { app, get } = await appWithRoleRoutes();
      try {
        const { membershipId, session } = await memberWithRole("INSPECTOR");
        const sessionId = session.issued.principal.sessionId;
        const setRole = async (role: "SUPER_ADMIN" | "INSPECTOR") => {
          const updated = await admin.query("UPDATE iam.memberships SET role = $2 WHERE id = $1", [membershipId, role]);
          expect(updated.rowCount).toBe(1);
        };

        // 1–2. INSPECTOR → 403.
        expect((await get("/api/v1/vistoria/papel/so-super-admin", session)).statusCode).toBe(403);
        // 3–4. Promovido no banco → 200 na requisição seguinte, já com o papel novo.
        await setRole("SUPER_ADMIN");
        const promoted = await get("/api/v1/vistoria/papel/so-super-admin", session);
        expect(promoted.statusCode).toBe(200);
        expect(promoted.json()).toMatchObject({ role: "SUPER_ADMIN", membershipId, sessionId });
        // 5–6. Rebaixado no banco → 403 na requisição seguinte.
        await setRole("INSPECTOR");
        expect((await get("/api/v1/vistoria/papel/so-super-admin", session)).statusCode).toBe(403);

        // A sessão não guarda papel (não há coluna de papel em iam.sessions) e
        // continua a mesma e ativa durante todo o cenário.
        const columns = await admin.query<{ column_name: string }>(
          "SELECT column_name FROM information_schema.columns WHERE table_schema = 'iam' AND table_name = 'sessions'",
        );
        expect(columns.rows.map((row) => row.column_name)).not.toContain("role");
        expect((await sessionRow(sessionId)).revoked_at).toBeNull();
        await expect(session.current()).resolves.toMatchObject({ sessionId });
      } finally {
        await app.close();
      }
    });

    it("D — rota que aceita os dois papéis: SUPER_ADMIN e INSPECTOR reais → 200", async () => {
      const { app, get } = await appWithRoleRoutes();
      try {
        const superAdmin = await memberWithRole("SUPER_ADMIN");
        const inspector = await memberWithRole("INSPECTOR");
        expect((await get("/api/v1/vistoria/papel/ambos", superAdmin.session)).json()).toMatchObject({
          role: "SUPER_ADMIN",
          tenantId: superAdmin.company,
        });
        expect((await get("/api/v1/vistoria/papel/ambos", inspector.session)).json()).toMatchObject({
          role: "INSPECTOR",
          tenantId: inspector.company,
        });
      } finally {
        await app.close();
      }
    });
  });
});
