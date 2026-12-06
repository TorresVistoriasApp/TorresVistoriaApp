import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { requirePrincipal } from "../../server/src/modules/auth/auth-plugin.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { createPrincipalLoader, type PrincipalLoader } from "../../server/src/modules/auth/principal/load-principal.ts";
import {
  createSessionService,
  type IssuedSession,
  type SessionService,
} from "../../server/src/modules/auth/session/session-service.ts";
import {
  assertTemporaryDatabaseName,
  createTemporaryDatabase,
  requireTestTarget,
  resolveTestDatabaseUrl,
  type TemporaryDatabase,
} from "./support/test-database.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";

/**
 * P1.3.6.1 — troca da empresa ativa contra PostgreSQL REAL e LOCAL.
 *
 * Preparado nesta etapa; execução só com autorização. Roda apenas com
 * TORRES_TEST_DATABASE_URL validada por support/test-database.ts (ausente →
 * pulado; definida mas recusada → falha). Cria `torres_acttest_<aleatório>`,
 * aplica TODAS as migrations do repositório SÓ nesse banco, usa dados
 * sintéticos e remove o banco ao final. Nenhum dado de `torres_dev` é lido
 * ou alterado: a conexão administrativa do helper só cria/remove o banco
 * temporário, e todas as conexões dos testes apontam para ele (verificado no
 * primeiro caso).
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe.skipIf(resolution.status === "absent")("troca de empresa ativa no PostgreSQL local (integração)", () => {
  let temp: TemporaryDatabase;
  let config: ApiConfig;
  /** Conexão administrativa do teste (fora da API), no banco TEMPORÁRIO. */
  let admin: pg.Client;
  let db: Database;
  let sessions: SessionService;
  let loader: PrincipalLoader;

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "act");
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
    await admin.query("INSERT INTO iam.accounts (id, email, status) VALUES ($1, $2, $3)", [id, `act-${id.slice(0, 8)}@exemplo.test`, status]);
    return id;
  }
  async function tenant(status = "active") {
    const id = randomUUID();
    await admin.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, $2)", [id, status]);
    return id;
  }
  async function membership(accountId: string, tenantId: string, role = "INSPECTOR", status = "active") {
    await admin.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, $4)", [
      accountId,
      tenantId,
      role,
      status,
    ]);
  }
  async function member() {
    const id = await account();
    const tenantA = await tenant("active");
    const tenantB = await tenant("trial");
    await membership(id, tenantA, "INSPECTOR");
    await membership(id, tenantB, "SUPER_ADMIN");
    const issued = (await sessions.createSession({ product: "vistoria", accountId: id, principalType: "TENANT_MEMBER" }))!;
    return { id, tenantA, tenantB, issued };
  }
  const sessionRow = async (id: string) =>
    (
      await admin.query(
        `SELECT id, account_id, family_id, principal_type, active_tenant_id, mfa_verified_at, idle_expires_at,
                absolute_expires_at, revoked_at, revoked_reason
           FROM iam.sessions WHERE id = $1`,
        [id],
      )
    ).rows[0];
  const familyRows = async (familyId: string) =>
    (await admin.query("SELECT id, revoked_reason FROM iam.sessions WHERE family_id = $1 ORDER BY created_at, id", [familyId])).rows;
  const events = async (accountId: string) =>
    (
      await admin.query(
        `SELECT account_id, event, session_id, previous_session_id, tenant_id, previous_tenant_id, ip_hash
           FROM iam.auth_events WHERE account_id = $1 ORDER BY created_at, id`,
        [accountId],
      )
    ).rows;
  /** Estado das sessões da conta e da auditoria (para provar que nada mudou). */
  const stateOf = async (accountId: string) => ({
    sessions: (
      await admin.query("SELECT id, active_tenant_id, revoked_at, revoked_reason FROM iam.sessions WHERE account_id = $1 ORDER BY id", [accountId])
    ).rows,
    events: await events(accountId),
  });

  // -------------------------------------------------------------------------
  // Isolamento
  // -------------------------------------------------------------------------

  it("todas as conexões usam o banco TEMPORÁRIO (nunca torres_dev)", async () => {
    assertTemporaryDatabaseName(temp.name, "act");
    expect((await admin.query("SELECT current_database() AS name")).rows[0].name).toBe(temp.name);
    expect((await db.query<{ name: string }>("SELECT current_database() AS name")).rows[0]!.name).toBe(temp.name);
    expect(temp.name).not.toBe("torres_dev");
    expect(temp.name).toMatch(/^torres_acttest_[0-9a-f]{12}$/);
  });

  it("a migration de auditoria foi aplicada no banco temporário", async () => {
    const columns = await admin.query(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_schema = 'iam' AND table_name = 'auth_events'
          AND column_name IN ('session_id', 'previous_session_id', 'tenant_id', 'previous_tenant_id') ORDER BY column_name`,
    );
    expect(columns.rows).toEqual(
      ["previous_session_id", "previous_tenant_id", "session_id", "tenant_id"].map((column_name) => ({
        column_name,
        data_type: "uuid",
        is_nullable: "YES",
      })),
    );
    // Coerência: tenant_switched sem empresa e outro evento com empresa são recusados pelo banco.
    await expect(admin.query("INSERT INTO iam.auth_events (event) VALUES ('tenant_switched')")).rejects.toMatchObject({ code: "23514" });
    await expect(admin.query("INSERT INTO iam.auth_events (event, tenant_id) VALUES ('logout', $1)", [randomUUID()])).rejects.toMatchObject({
      code: "23514",
    });
  });

  // -------------------------------------------------------------------------
  // Listagem
  // -------------------------------------------------------------------------

  it("listagem: só vínculos ativos em empresas trial/active; nada de outras contas", async () => {
    const { id, tenantA, tenantB, issued } = await member();
    await membership(id, await tenant("suspended"), "SUPER_ADMIN");
    await membership(id, await tenant("canceled"));
    await membership(id, await tenant("active"), "INSPECTOR", "suspended");
    await membership(id, await tenant("active"), "INSPECTOR", "revoked");
    await membership(await account(), await tenant("active"));
    expect(await sessions.listSelectableTenants(issued.principal)).toEqual([
      { tenantId: tenantA, role: "INSPECTOR", displayName: null },
      { tenantId: tenantB, role: "SUPER_ADMIN", displayName: null },
    ]);
  });

  // -------------------------------------------------------------------------
  // Troca
  // -------------------------------------------------------------------------

  it("troca válida: sucessora com nova empresa, mesma família/MFA/absoluta; anterior tenant_changed; auditoria", async () => {
    const { id, tenantA, issued } = await member();
    await admin.query("UPDATE iam.sessions SET mfa_verified_at = now() - interval '1 minute' WHERE id = $1", [issued.principal.sessionId]);
    const before = await sessionRow(issued.principal.sessionId);

    const switched = (await sessions.switchActiveTenant(issued.principal, tenantA))!;
    expect(switched).not.toBeNull();
    expect(switched.token.reveal()).not.toBe(issued.token.reveal());

    const previous = await sessionRow(issued.principal.sessionId);
    const next = await sessionRow(switched.principal.sessionId);
    expect(previous.revoked_reason).toBe("tenant_changed");
    expect(previous.revoked_at).not.toBeNull();
    expect(next).toMatchObject({
      account_id: id,
      family_id: before.family_id,
      principal_type: "TENANT_MEMBER",
      active_tenant_id: tenantA,
      revoked_at: null,
      revoked_reason: null,
    });
    expect(next.mfa_verified_at).toEqual(before.mfa_verified_at);
    expect(next.absolute_expires_at).toEqual(before.absolute_expires_at);
    expect(next.idle_expires_at.getTime()).toBeLessThanOrEqual(next.absolute_expires_at.getTime());

    expect(await events(id)).toEqual([
      {
        account_id: id,
        event: "tenant_switched",
        session_id: switched.principal.sessionId,
        previous_session_id: issued.principal.sessionId,
        tenant_id: tenantA,
        previous_tenant_id: null,
        ip_hash: null,
      },
    ]);
  });

  it("depois da troca, loadPrincipal carrega a empresa e o papel novos do banco; nova troca registra a anterior", async () => {
    const { id, tenantA, tenantB, issued } = await member();
    const first = (await sessions.switchActiveTenant(issued.principal, tenantA))!;
    const resolvedA = await sessions.resolveSession("vistoria", first.token.reveal());
    expect(resolvedA.ok).toBe(true);
    expect(await loader.loadPrincipal(resolvedA.ok ? resolvedA.principal : (undefined as never))).toMatchObject({
      ok: true,
      principal: { type: "TENANT_MEMBER", tenantId: tenantA, role: "INSPECTOR" },
    });

    const second = (await sessions.switchActiveTenant(first.principal, tenantB))!;
    const resolvedB = await sessions.resolveSession("vistoria", second.token.reveal());
    expect(await loader.loadPrincipal(resolvedB.ok ? resolvedB.principal : (undefined as never))).toMatchObject({
      ok: true,
      principal: { tenantId: tenantB, role: "SUPER_ADMIN" },
    });
    expect((await events(id)).at(-1)).toMatchObject({ tenant_id: tenantB, previous_tenant_id: tenantA, previous_session_id: first.principal.sessionId });
  });

  it("token antigo recusado como substituído ('rotated'), sem revogar nem gravar nada", async () => {
    const { id, tenantA, issued } = await member();
    const switched = (await sessions.switchActiveTenant(issued.principal, tenantA))!;
    const state = await stateOf(id);
    expect(await sessions.resolveSession("vistoria", issued.token.reveal())).toEqual({ ok: false, reason: "rotated" });
    expect(await stateOf(id)).toEqual(state);
    expect((await sessions.resolveSession("vistoria", switched.token.reveal())).ok).toBe(true);
  });

  type Arrange = (ctx: Awaited<ReturnType<typeof member>>) => Promise<string>;
  it.each<[string, Arrange]>([
    ["vínculo suspenso", async ({ id }) => { const t = await tenant(); await membership(id, t, "INSPECTOR", "suspended"); return t; }],
    ["vínculo revogado", async ({ id }) => { const t = await tenant(); await membership(id, t, "INSPECTOR", "revoked"); return t; }],
    ["vínculo de outra conta", async () => { const t = await tenant(); await membership(await account(), t, "SUPER_ADMIN"); return t; }],
    ["empresa inexistente", async () => randomUUID()],
    ["empresa suspensa", async ({ id }) => { const t = await tenant("suspended"); await membership(id, t); return t; }],
    ["empresa cancelada", async ({ id }) => { const t = await tenant("canceled"); await membership(id, t); return t; }],
    [
      "conflito com administração ativa da plataforma",
      async ({ id, tenantA }) => {
        await admin.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [id]);
        return tenantA;
      },
    ],
    ["conta bloqueada", async ({ id, tenantA }) => { await admin.query("UPDATE iam.accounts SET status = 'locked' WHERE id = $1", [id]); return tenantA; }],
    [
      "sessão revogada",
      async ({ issued, tenantA }) => {
        await sessions.revokeSession(issued.principal.sessionId, "logout");
        return tenantA;
      },
    ],
    [
      "sessão expirada",
      async ({ issued, tenantA }) => {
        await admin.query(
          "UPDATE iam.sessions SET created_at = now() - interval '2 hours', idle_expires_at = now() - interval '1 second', absolute_expires_at = now() + interval '1 hour' WHERE id = $1",
          [issued.principal.sessionId],
        );
        return tenantA;
      },
    ],
  ])("%s → null; nada muda (sem revogação, sucessora ou auditoria)", async (_label, arrange) => {
    const ctx = await member();
    const tenantId = await arrange(ctx);
    const before = await stateOf(ctx.id);
    expect(await sessions.switchActiveTenant(ctx.issued.principal, tenantId)).toBeNull();
    expect(await stateOf(ctx.id)).toEqual(before);
  });

  it("sessão de tipo incompatível no banco (PENDING_INSPECTOR) → recusada pela instrução", async () => {
    const { id, tenantA, issued } = await member();
    await admin.query("UPDATE iam.sessions SET principal_type = 'PENDING_INSPECTOR' WHERE id = $1", [issued.principal.sessionId]);
    const before = await stateOf(id);
    expect(await sessions.switchActiveTenant(issued.principal, tenantA)).toBeNull();
    expect(await stateOf(id)).toEqual(before);
  });

  it("concorrência com a mesma sessão: no máximo uma sucessora e uma auditoria", async () => {
    const { id, tenantA, tenantB, issued } = await member();
    const results = await Promise.all([
      sessions.switchActiveTenant(issued.principal, tenantA),
      sessions.switchActiveTenant(issued.principal, tenantB),
      sessions.switchActiveTenant(issued.principal, tenantA),
      sessions.rotateSession(issued.principal),
    ]);
    expect(results.filter((result): result is IssuedSession => result !== null)).toHaveLength(1);
    const family = await familyRows(issued.principal.familyId);
    expect(family).toHaveLength(2);
    expect(family.filter((row) => row.revoked_reason === null)).toHaveLength(1);
    expect((await events(id)).length).toBeLessThanOrEqual(1);
  });

  it("falha na auditoria impede a troca: erro propagado, sessão intacta, nada criado", async () => {
    const { id, tenantA, issued } = await member();
    // Só no banco temporário: gatilho que recusa a auditoria da troca.
    await admin.query(`CREATE FUNCTION iam.test_reject_tenant_switch() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'auditoria recusada pelo teste'; END $$`);
    await admin.query(`CREATE TRIGGER test_reject_tenant_switch BEFORE INSERT ON iam.auth_events
      FOR EACH ROW WHEN (NEW.event = 'tenant_switched') EXECUTE FUNCTION iam.test_reject_tenant_switch()`);
    try {
      const before = await stateOf(id);
      await expect(sessions.switchActiveTenant(issued.principal, tenantA)).rejects.toThrow();
      expect(await stateOf(id)).toEqual(before);
      expect((await sessions.resolveSession("vistoria", issued.token.reveal())).ok).toBe(true);
    } finally {
      await admin.query("DROP TRIGGER test_reject_tenant_switch ON iam.auth_events");
      await admin.query("DROP FUNCTION iam.test_reject_tenant_switch()");
    }
    // Sem o gatilho, a mesma sessão troca normalmente.
    expect(await sessions.switchActiveTenant(issued.principal, tenantA)).not.toBeNull();
  });

  // -------------------------------------------------------------------------
  // P1.3.6.2 — pela aplicação real (rotas HTTP + loader real)
  // -------------------------------------------------------------------------

  describe("rotas HTTP com PostgreSQL (P1.3.6.2)", () => {
    const csrf = { origin: "http://localhost:3000", "x-torres-request": "1", "content-type": "application/json" };
    const tokenFrom = (header: unknown) => /^torres_vistoria_sid=([^;]+);/.exec(String(header))?.[1] ?? null;

    async function appWithPrincipalRoute() {
      const app = await buildApp({ config });
      app.get(
        "/api/v1/vistoria/teste/principal",
        { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } } },
        async (request) => requirePrincipal(request),
      );
      const cookie = (token: string) => ({ cookie: `torres_vistoria_sid=${token}` });
      return {
        app,
        list: (token: string) => app.inject({ method: "GET", url: "/api/v1/vistoria/session/tenants", headers: cookie(token) }),
        put: (token: string, tenantId: string) =>
          app.inject({ method: "PUT", url: "/api/v1/vistoria/session/active-tenant", headers: { ...cookie(token), ...csrf }, payload: { tenantId } }),
        principal: (token: string) => app.inject({ method: "GET", url: "/api/v1/vistoria/teste/principal", headers: cookie(token) }),
      };
    }

    it("listar, trocar e a requisição seguinte carregar empresa e papel do banco; papel alterado vale na seguinte", async () => {
      const { app, list, put, principal } = await appWithPrincipalRoute();
      try {
        const { id, tenantA, tenantB, issued } = await member();
        const old = issued.token.reveal();
        expect((await list(old)).json()).toEqual({
          tenants: [
            { tenantId: tenantA, role: "INSPECTOR", displayName: null },
            { tenantId: tenantB, role: "SUPER_ADMIN", displayName: null },
          ],
        });
        expect((await principal(old)).statusCode).toBe(401); // sem empresa ativa

        const switched = await put(old, tenantB);
        expect(switched.statusCode).toBe(200);
        expect(switched.json()).toMatchObject({ session: { activeTenantId: tenantB } });
        const token = tokenFrom(switched.headers["set-cookie"])!;
        expect((await principal(token)).json()).toMatchObject({ type: "TENANT_MEMBER", tenantId: tenantB, role: "SUPER_ADMIN" });

        await admin.query("UPDATE iam.memberships SET role = 'INSPECTOR' WHERE account_id = $1 AND tenant_id = $2", [id, tenantB]);
        expect((await principal(token)).json()).toMatchObject({ tenantId: tenantB, role: "INSPECTOR" });

        // Token anterior: 401 sem apagar o cookie novo.
        const stale = await list(old);
        expect(stale.statusCode).toBe(401);
        expect(stale.headers["set-cookie"]).toBeUndefined();
        expect((await events(id)).filter((event) => event.event === "tenant_switched")).toHaveLength(1);
      } finally {
        await app.close();
      }
    });

    it("empresa de outra conta → 404 genérico; nada revogado nem auditado", async () => {
      const { app, put } = await appWithPrincipalRoute();
      try {
        const { id, issued } = await member();
        const other = await member();
        const before = await stateOf(id);
        const response = await put(issued.token.reveal(), other.tenantA);
        expect(response.statusCode).toBe(404);
        expect(response.json().error.code).toBe("TENANT_NOT_SELECTABLE");
        expect(response.headers["set-cookie"]).toBeUndefined();
        expect(await stateOf(id)).toEqual(before);
      } finally {
        await app.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Rollback da migration add-tenant-switch-audit (banco temporário próprio)
// ---------------------------------------------------------------------------

describe.skipIf(resolution.status === "absent")("migration add-tenant-switch-audit: Down (integração)", () => {
  const NAME = "add-tenant-switch-audit";
  let temp: TemporaryDatabase;
  let subset: MigrationSubset;
  let databaseConfig: NonNullable<ApiConfig["database"]>;
  let client: pg.Client;

  beforeAll(async () => {
    subset = await migrationsUpTo(NAME);
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "act");
    databaseConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    await runMigrations({ config: databaseConfig, direction: "up", logger, dir: subset.dir });
    client = new pg.Client(temp.clientConfig);
    await client.connect();
  });

  afterAll(async () => {
    try {
      await client?.end();
    } finally {
      try {
        await temp?.drop();
      } finally {
        await subset?.remove();
      }
    }
  });

  const down = () => runMigrations({ config: databaseConfig, direction: "down", count: 1, logger, dir: subset.dir });
  const structure = async () => {
    const columns = await client.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.columns
        WHERE table_schema = 'iam' AND table_name = 'auth_events'
          AND column_name IN ('session_id', 'previous_session_id', 'tenant_id', 'previous_tenant_id')`,
    );
    const check = await client.query<{ def: string }>(
      "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'auth_events_event_check'",
    );
    const coherence = await client.query("SELECT 1 FROM pg_constraint WHERE conname = 'auth_events_tenant_switch_check'");
    const applied = await client.query("SELECT 1 FROM public.pgmigrations WHERE name LIKE $1", [`%_${NAME}`]);
    return {
      columns: columns.rows[0]!.n,
      allowsTenantSwitched: check.rows[0]!.def.includes("tenant_switched"),
      coherence: coherence.rows.length === 1,
      applied: applied.rows.length === 1,
    };
  };

  it("com 'tenant_switched': rollback interrompido com mensagem clara e NADA alterado", async () => {
    await client.query(
      "INSERT INTO iam.auth_events (event, session_id, previous_session_id, tenant_id) VALUES ('tenant_switched', $1, $2, $3)",
      [randomUUID(), randomUUID(), randomUUID()],
    );
    await expect(down()).rejects.toThrow(/Rollback de add-tenant-switch-audit interrompido: .*tenant_switched.*Decisão manual necessária/);
    expect(await structure()).toEqual({ columns: 4, allowsTenantSwitched: true, coherence: true, applied: true });
    expect((await client.query("SELECT 1 FROM iam.auth_events WHERE event = 'tenant_switched'")).rows).toHaveLength(1);
  });

  it("sem 'tenant_switched': rollback restaura a estrutura original; Up de novo reaplica", async () => {
    // Decisão manual simulada no banco TEMPORÁRIO (dados sintéticos).
    await client.query("DELETE FROM iam.auth_events WHERE event = 'tenant_switched'");
    await client.query("INSERT INTO iam.auth_events (event) VALUES ('logout')");
    await down();
    expect(await structure()).toEqual({ columns: 0, allowsTenantSwitched: false, coherence: false, applied: false });
    // Linha antiga preservada; o evento novo deixa de ser aceito.
    expect((await client.query("SELECT 1 FROM iam.auth_events WHERE event = 'logout'")).rows).toHaveLength(1);
    await expect(client.query("INSERT INTO iam.auth_events (event) VALUES ('tenant_switched')")).rejects.toMatchObject({ code: "23514" });

    await runMigrations({ config: databaseConfig, direction: "up", logger, dir: subset.dir });
    expect(await structure()).toEqual({ columns: 4, allowsTenantSwitched: true, coherence: true, applied: true });
  });
});
