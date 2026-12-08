import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { INSPECTION_TYPES_URL } from "../../server/src/modules/vistoria/inspection-types/inspection-types.routes.ts";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs, type DevSeedPlan } from "../../server/scripts/seed-dev-account-core.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.4.4.2 — catálogo de tipos de vistoria e isolamento entre empresas no
 * PostgreSQL REAL, só em banco TEMPORÁRIO.
 *
 * Roda apenas com TORRES_TEST_DATABASE_URL validada por support/test-database.ts
 * (ausente → pulado). Cria `torres_ityptest_<aleatório>`, aplica TODAS as
 * migrations só nele e o remove ao final. Nunca usa torres_dev.
 *
 * Duas barreiras verificadas separadamente:
 * - aplicação: a API devolve só os tipos da empresa da sessão;
 * - banco: com a RLS (ENABLE + FORCE), o próprio PostgreSQL recusa ler ou
 *   gravar fora da empresa do contexto `app.tenant_id`, e sem contexto não há
 *   linhas. Pré-condição: o papel de teste não é superusuário nem BYPASSRLS
 *   (esses ignoram RLS; ver o primeiro caso).
 *
 * Pool da API com UMA conexão: requisições de empresas diferentes reutilizam a
 * mesma conexão, o que prova que o contexto não vaza entre transações.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaXR5cC1wMTQ0Mi0xMjM0NQ";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Catalogo-Ficticia-123";
const loginHeaders = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sink = { write: () => undefined };

describe.skipIf(resolution.status === "absent")("catálogo de tipos de vistoria e RLS no PostgreSQL local (integração, banco temporário)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;
  let db: Database;
  let a: DevSeedPlan;
  let b: DevSeedPlan;
  let platform: DevSeedPlan;
  let selecting: DevSeedPlan;
  const typesA: string[] = [];
  const typesB: string[] = [];
  const emails = { a: `ityp-a-${Date.now()}@exemplo.test`, b: `ityp-b-${Date.now()}@exemplo.test` };

  /** Executa `work` numa transação com o contexto de empresa (como a aplicação faz). */
  async function asTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
    await admin.query("BEGIN");
    try {
      await admin.query(SET_TENANT_CONTEXT_SQL, [tenantId]);
      const result = await work();
      await admin.query("COMMIT");
      return result;
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  }

  async function insertType(tenantId: string, name: string, price: string, sortOrder: number, isActive = true): Promise<string> {
    const id = randomUUID();
    await asTenant(tenantId, () =>
      admin.query("INSERT INTO vistoria.inspection_types (id, tenant_id, name, price, sort_order, is_active) VALUES ($1, $2, $3, $4, $5, $6)", [
        id,
        tenantId,
        name,
        price,
        sortOrder,
        isActive,
      ]),
    );
    return id;
  }

  async function login(email: string): Promise<string> {
    const response = await app.inject({ method: "POST", url: LOGIN_URL, headers: loginHeaders, payload: { email, password: PASSWORD } });
    expect(response.statusCode, email).toBe(200);
    return `${COOKIE}=${response.cookies.find((cookie) => cookie.name === COOKIE)!.value}`;
  }

  const list = (cookie: string | null, query = "") =>
    app.inject({ method: "GET", url: `${INSPECTION_TYPES_URL}${query}`, headers: cookie ? { cookie } : {} });

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "ityp");
    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: temp.url,
      DATABASE_TLS: "disable",
      DATABASE_POOL_MAX: "1",
      AUTH_VISTORIA_ORIGINS: ORIGIN,
      AUTH_RATE_LIMIT_HMAC_KEY: TEST_HMAC_KEY,
      AUTH_LOGIN_EMAIL_MAX: "1000",
      AUTH_LOGIN_IP_MAX: "100000",
      API_RATE_LIMIT_MAX: "100000",
    });
    await runMigrations({ config: config.database, direction: "up", logger });
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();

    const hash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    const seed = async (args: string[]) => {
      const plan = buildSeedPlan(parseSeedArgs(args), hash, () => randomUUID());
      await executeSeedPlan(admin, plan);
      return plan;
    };
    a = await seed(["--email", emails.a, "--tenant", "Empresa ITYP A:SUPER_ADMIN"]);
    b = await seed(["--email", emails.b, "--tenant", "Empresa ITYP B:INSPECTOR"]);
    platform = await seed(["--email", `ityp-admin-${Date.now()}@exemplo.test`, "--platform-admin"]);
    selecting = await seed(["--email", `ityp-sel-${Date.now()}@exemplo.test`, "--tenant", "Empresa ITYP C:INSPECTOR", "--tenant", "Empresa ITYP D:INSPECTOR"]);

    const tenantA = a.tenants[0]!.id;
    const tenantB = b.tenants[0]!.id;
    typesA.push(await insertType(tenantA, "Vistoria Cautelar", "350.00", 1));
    typesA.push(await insertType(tenantA, "Vistoria Leilão", "280.00", 2));
    typesA.push(await insertType(tenantA, "Vistoria Judicial", "400.00", 3));
    typesA.push(await insertType(tenantA, "Tipo Antigo", "100.00", 4, false));
    typesB.push(await insertType(tenantB, "Vistoria Detran", "250.00", 1));
    typesB.push(await insertType(tenantB, "Vistoria Seguradora", "350.50", 2));

    app = await buildApp({ config, logDestination: sink });
    db = createPostgresDatabase(config.database!, { logger });
  });

  afterAll(async () => {
    try {
      await app?.close();
      await db?.close();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  });

  it("pré-condições: banco temporário; papel de teste sem superusuário/BYPASSRLS; RLS ligada e forçada", async () => {
    expect(temp.name).toMatch(/^torres_ityptest_[0-9a-f]{12}$/);
    const role = await admin.query<{ rolsuper: boolean; rolbypassrls: boolean }>(
      "SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user",
    );
    // Superusuário e BYPASSRLS ignoram RLS: com eles, os casos de banco abaixo não provariam nada.
    expect(role.rows[0], "o papel de teste não pode ser superusuário nem BYPASSRLS").toEqual({ rolsuper: false, rolbypassrls: false });
    const table = await admin.query("SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'vistoria.inspection_types'::regclass");
    expect(table.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
  });

  // ---------------------------------------------------------------------------
  // API (primeira barreira + contrato)
  // ---------------------------------------------------------------------------

  it("1. empresa A lista só os seus tipos ATIVOS, na ordem", async () => {
    const response = await list(await login(emails.a));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        { id: typesA[0], name: "Vistoria Cautelar", price: "350.00", sortOrder: 1 },
        { id: typesA[1], name: "Vistoria Leilão", price: "280.00", sortOrder: 2 },
        { id: typesA[2], name: "Vistoria Judicial", price: "400.00", sortOrder: 3 },
      ],
      page: { limit: 50, offset: 0, total: 3 },
    });
  });

  it("2. empresa B lista só os seus tipos", async () => {
    const response = await list(await login(emails.b));
    expect(response.statusCode).toBe(200);
    expect(response.json().items.map((item: { id: string }) => item.id)).toEqual(typesB);
    expect(response.json().page.total).toBe(2);
  });

  it("3 e 4. A não vê os tipos privados de B, e B não vê os de A (mesma conexão do pool, em sequência)", async () => {
    const cookieA = await login(emails.a);
    const cookieB = await login(emails.b);
    for (let round = 0; round < 3; round += 1) {
      const fromA = (await list(cookieA)).body;
      const fromB = (await list(cookieB)).body;
      for (const id of typesB) expect(fromA).not.toContain(id);
      for (const id of typesA) expect(fromB).not.toContain(id);
    }
  });

  it("paginação e ordenação reais", async () => {
    const cookie = await login(emails.a);
    const first = (await list(cookie, "?limit=2")).json();
    expect(first.items.map((item: { id: string }) => item.id)).toEqual([typesA[0], typesA[1]]);
    expect(first.page).toEqual({ limit: 2, offset: 0, total: 3 });
    const second = (await list(cookie, "?limit=2&offset=2")).json();
    expect(second.items.map((item: { id: string }) => item.id)).toEqual([typesA[2]]);
    const byName = (await list(cookie, "?sort=name")).json();
    expect(byName.items.map((item: { name: string }) => item.name)).toEqual(["Vistoria Cautelar", "Vistoria Judicial", "Vistoria Leilão"]);
  });

  it("9. sem papel autorizado: sem sessão → 401; PLATFORM_ADMIN → 403; conta sem empresa ativa (seleção pendente) → 401", async () => {
    expect((await list(null)).statusCode).toBe(401);
    expect(platform.platformAdmin).toBe(true);
    expect((await list(await login(platform.account.email))).statusCode).toBe(403);
    expect((await list(await login(selecting.account.email))).statusCode).toBe(401);
  });

  it("10. a API não aceita empresa como entrada: ?tenantId de B → 400, e a resposta normal continua sendo de A", async () => {
    const cookie = await login(emails.a);
    for (const query of [`?tenantId=${b.tenants[0]!.id}`, `?tenant_id=${b.tenants[0]!.id}`]) {
      const response = await list(cookie, query);
      expect(response.statusCode, query).toBe(400);
      expect(response.body).not.toContain(typesB[0]!);
    }
    expect((await list(cookie)).json().page.total).toBe(3);
  });

  // ---------------------------------------------------------------------------
  // PostgreSQL (segunda barreira: RLS por app.tenant_id)
  // ---------------------------------------------------------------------------

  it("5. modelo sem tipos globais: tipo sem empresa é recusado pela RLS, mesmo com contexto; tenant_id é NOT NULL no catálogo", async () => {
    // No INSERT, o PostgreSQL avalia o WITH CHECK da RLS ANTES das restrições da tabela:
    // `NULL = current_tenant_id()` não é verdadeiro, então a recusa vem da RLS (42501).
    await expect(
      asTenant(a.tenants[0]!.id, () =>
        admin.query("INSERT INTO vistoria.inspection_types (tenant_id, name, price) VALUES (NULL, 'Global', 1)"),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    // Independente da RLS: a coluna não aceita NULL (a restrição existe no catálogo).
    const column = await admin.query(
      `SELECT is_nullable FROM information_schema.columns
        WHERE table_schema = 'vistoria' AND table_name = 'inspection_types' AND column_name = 'tenant_id'`,
    );
    expect(column.rows).toEqual([{ is_nullable: "NO" }]);
  });

  it("6. no contexto de A, o banco não deixa ler, alterar, apagar nem criar tipos de B", async () => {
    const tenantA = a.tenants[0]!.id;
    const tenantB = b.tenants[0]!.id;
    const seen = await asTenant(tenantA, () => admin.query("SELECT id FROM vistoria.inspection_types WHERE tenant_id = $1", [tenantB]));
    expect(seen.rowCount).toBe(0);
    const updated = await asTenant(tenantA, () => admin.query("UPDATE vistoria.inspection_types SET price = 0 WHERE tenant_id = $1", [tenantB]));
    expect(updated.rowCount).toBe(0);
    const deleted = await asTenant(tenantA, () => admin.query("DELETE FROM vistoria.inspection_types WHERE tenant_id = $1", [tenantB]));
    expect(deleted.rowCount).toBe(0);
    await expect(
      asTenant(tenantA, () =>
        admin.query("INSERT INTO vistoria.inspection_types (tenant_id, name, price) VALUES ($1, 'Intruso', 1)", [tenantB]),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    // Mover um tipo de A para B também é barrado (WITH CHECK).
    await expect(
      asTenant(tenantA, () => admin.query("UPDATE vistoria.inspection_types SET tenant_id = $1 WHERE id = $2", [tenantB, typesA[0]])),
    ).rejects.toMatchObject({ code: "42501" });
    // B continua intacto.
    const intact = await asTenant(tenantB, () => admin.query("SELECT price::text AS price FROM vistoria.inspection_types ORDER BY sort_order"));
    expect(intact.rows).toEqual([{ price: "250.00" }, { price: "350.50" }]);
  });

  it("7. sem contexto de empresa: nenhuma linha visível e nenhuma gravação", async () => {
    const total = await admin.query("SELECT count(*)::int AS n FROM vistoria.inspection_types");
    expect(total.rows[0]).toEqual({ n: 0 });
    await expect(
      admin.query("INSERT INTO vistoria.inspection_types (tenant_id, name, price) VALUES ($1, 'Sem contexto', 1)", [a.tenants[0]!.id]),
    ).rejects.toMatchObject({ code: "42501" });
  });

  it("8. o contexto não vaza: termina com a transação, na mesma conexão e pelo pool da aplicação", async () => {
    // Mesma conexão: dentro da transação vê A; depois do COMMIT, nada e sem valor de contexto.
    const inside = await asTenant(a.tenants[0]!.id, () => admin.query("SELECT count(*)::int AS n FROM vistoria.inspection_types"));
    expect(inside.rows[0]).toEqual({ n: 4 });
    const after = await admin.query("SELECT count(*)::int AS n, NULLIF(current_setting('app.tenant_id', true), '') AS context FROM vistoria.inspection_types");
    expect(after.rows[0]).toEqual({ n: 0, context: null });

    // Pool da aplicação com uma conexão: transação com contexto e, em seguida, consulta sem transação.
    const counted = await db.transaction(async (tx) => {
      await tx.query(SET_TENANT_CONTEXT_SQL, [b.tenants[0]!.id]);
      return (await tx.query<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspection_types")).rows[0]!.n;
    });
    expect(counted).toBe(2);
    expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspection_types")).rows[0]).toEqual({ n: 0 });
    // A guarda de SQL recusa definir contexto fora de transação.
    await expect(db.query(SET_TENANT_CONTEXT_SQL, [a.tenants[0]!.id])).rejects.toMatchObject({ name: "DatabaseStatementError" });
  });
});
