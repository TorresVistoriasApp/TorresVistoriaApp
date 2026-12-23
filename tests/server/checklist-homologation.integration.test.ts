import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { verifyRuntimeDatabaseRole } from "../../server/src/infra/database/runtime-role-guard.ts";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { prepareApi } from "../../server/src/startup.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, testClientConfig, testDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";
import { assertSerialHomologation, HOMOLOG_API_POOL_MAX } from "./support/homologation-api.ts";

/**
 * P1.6.5 — checklist da vistoria com o PAPEL REAL DA API, num banco TEMPORÁRIO `torres_insptest_<aleatório>` (nunca
 * torres_dev), criado, migrado e removido aqui. Mesmas duas identidades das homologações anteriores
 * (docs/backend-database-roles.md):
 * - torres_homolog_mfa (TORRES_TEST_DATABASE_URL): cria e remove o banco, aplica as migrations e só confere estado;
 * - torres_homolog_api (TORRES_TEST_API_DATABASE_URL): ÚNICA identidade da API, sem troca de papel, subida por
 *   `prepareApi` (o mesmo caminho do main.ts), que só aprova o papel de execução restrito.
 *
 * Completa tests/server/checklist.integration.test.ts (regras do banco, como dono) provando que as rotas do checklist
 * funcionam com os privilégios concedidos a torres_runtime e nada além. Executada só pelo runner aprovado.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const ADMIN_ROLE = "torres_homolog_mfa";
const API_ROLE = "torres_homolog_api";
const MIN_VALIDITY = "20 minutes";
const PASSWORD = "frase-de-homologacao-checklist-123";
const ORIGIN = "http://127.0.0.1:35999";
const COOKIE = "torres_vistoria_sid";
const TABLE = "vistoria.inspection_checklist_items";
const ITEM = { category: "ESTRUTURA", itemName: "Longarina dianteira" };
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe.skipIf(resolution.status === "absent" || apiResolution.status === "absent")("checklist da vistoria com o papel da API (PostgreSQL real)", () => {
  let temp: TemporaryDatabase;
  let owner: pg.Client;
  let app: FastifyInstance;
  let passwordHash: string;
  const tenants = { X: randomUUID(), Y: randomUUID() };
  const accounts = { adminX: "", inspector1: "", inspector2: "", adminY: "" };
  const cookies = { adminX: "", inspector1: "", inspector2: "", adminY: "" };
  /** E-mail da conta, já normalizado (iam.accounts exige minúsculas: accounts_email_normalized_check). */
  const emailOf = (key: keyof typeof accounts) => `${key.toLowerCase()}@checklist.test`;

  async function createAccount(key: keyof typeof accounts, tenant: keyof typeof tenants, role: "SUPER_ADMIN" | "INSPECTOR") {
    const id = randomUUID();
    await owner.query("INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at) VALUES ($1, $2, $3, 'argon2id', now())", [
      id,
      emailOf(key),
      passwordHash,
    ]);
    await owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [id, tenants[tenant], role]);
    accounts[key] = id;
  }

  async function login(key: keyof typeof accounts): Promise<string> {
    const response = await app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email: emailOf(key), password: PASSWORD } });
    expect(response.statusCode, key).toBe(200);
    const cookie = `${COOKIE}=${response.cookies.find((entry) => entry.name === COOKIE)!.value}`;
    const identity = await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } });
    sessionIds.set(cookie, identity.json().session.id);
    return cookie;
  }

  const create = async (cookie: string) => (await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload: {} })).json() as { id: string; rowVersion: number };
  const read = (cookie: string, id: string) => app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/checklist`, headers: { cookie } });
  const save = (cookie: string, id: string, payload: Record<string, unknown>, headers: Record<string, string> = writeAs(cookie)) =>
    app.inject({ method: "PUT", url: `${INSPECTIONS_URL}/${id}/checklist/items`, headers, payload });
  /** Respostas gravadas, lidas pelo dono do banco no contexto da empresa (a RLS vale também para ele). */
  async function stored(tenant: keyof typeof tenants, inspectionId: string) {
    await owner.query("BEGIN READ ONLY");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      return (
        await owner.query(`SELECT tenant_id, category, item_name, status, notes, row_version, created_by_account_id, updated_by_account_id FROM ${TABLE} WHERE inspection_id = $1`, [inspectionId])
      ).rows;
    } finally {
      await owner.query("ROLLBACK");
    }
  }

  beforeAll(async () => {
    // Papel da API com CONNECTION LIMIT 5: só em execução serial (P1.7.4d). Antes de criar qualquer banco.
    assertSerialHomologation();
    const admin = requireTestTarget(resolution);
    if (apiResolution.status !== "ok") throw new Error("TORRES_TEST_API_DATABASE_URL recusada pelo helper.");
    const api = apiResolution.target;
    if (admin.user !== ADMIN_ROLE || api.user !== API_ROLE || api.host !== admin.host || api.port !== admin.port) {
      throw new Error(`Conexões fora do contrato: ${ADMIN_ROLE} e ${API_ROLE}, mesmo host e porta.`);
    }

    // Antes de criar qualquer coisa: só leitura do catálogo de papéis.
    const check = new pg.Client(testClientConfig(admin));
    await check.connect();
    try {
      const roles = (
        await check.query<{ name: string; valid: boolean; login: boolean; admin_attrs: boolean; createdb: boolean; dev: boolean }>(
          `SELECT r.rolname::text AS name,
                  (r.rolvaliduntil IS NOT NULL AND r.rolvaliduntil > now() + $3::interval) AS valid,
                  r.rolcanlogin AS login,
                  (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolreplication) AS admin_attrs,
                  r.rolcreatedb AS createdb,
                  has_database_privilege(r.oid, 'torres_dev', 'CONNECT') AS dev
             FROM pg_roles r WHERE r.rolname IN ($1, $2)`,
          [ADMIN_ROLE, API_ROLE, MIN_VALIDITY],
        )
      ).rows;
      for (const name of [ADMIN_ROLE, API_ROLE]) {
        const role = roles.find((row) => row.name === name);
        if (!role) throw new Error(`Papel ${name} ausente: abortado antes de criar o banco.`);
        if (!role.valid) throw new Error(`Papel ${name} vencido ou sem prazo (VALID UNTIL): abortado antes de criar o banco.`);
        if (!role.login || role.admin_attrs) throw new Error(`Papel ${name} com atributos diferentes do aprovado: abortado.`);
        if (role.createdb !== (name === ADMIN_ROLE)) throw new Error(`CREATEDB de ${name} diferente do aprovado: abortado.`);
        if (role.dev) throw new Error(`Papel ${name} conseguiria conectar ao torres_dev: abortado antes de criar o banco.`);
      }
    } finally {
      await check.end();
    }

    temp = await createTemporaryDatabase(admin, "insp");
    owner = new pg.Client(temp.clientConfig);
    await owner.connect();
    const dbOwner = await owner.query<{ owner: string }>("SELECT pg_get_userbyid(datdba)::text AS owner FROM pg_database WHERE datname = current_database()");
    if (dbOwner.rows[0]!.owner !== ADMIN_ROLE) throw new Error("O banco temporário não pertence ao papel administrativo: abortado.");
    const migrationConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" });
    await runMigrations({ config: migrationConfig.database!, direction: "up", logger: silent });
    // Fechado para PUBLIC e aberto só ao papel da API. Vale só neste banco e some com ele.
    await owner.query(`REVOKE CONNECT, TEMPORARY ON DATABASE ${temp.name} FROM PUBLIC`);
    await owner.query(`GRANT CONNECT ON DATABASE ${temp.name} TO ${API_ROLE}`);

    const config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: testDatabaseUrl(api, temp.name),
      DATABASE_TLS: "disable",
      DATABASE_POOL_MAX: HOMOLOG_API_POOL_MAX,
      AUTH_VISTORIA_ORIGINS: ORIGIN,
      AUTH_CONSULTA_ORIGINS: "http://127.0.0.1:1",
    });
    // Mesmo caminho do main.ts: só sobe se a verificação do papel de execução aprovar.
    app = await prepareApi(config, {
      buildApp: (options) => buildApp({ ...options, logDestination: { write: () => undefined } }),
      verifyDatabaseRole: verifyRuntimeDatabaseRole,
    });
    if (!app.db) throw new Error("API sem conexão com o banco.");

    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    for (const [label, id] of Object.entries(tenants)) {
      await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [id, `Empresa Checklist ${label}`]);
    }
    await createAccount("adminX", "X", "SUPER_ADMIN");
    await createAccount("inspector1", "X", "INSPECTOR");
    await createAccount("inspector2", "X", "INSPECTOR");
    await createAccount("adminY", "Y", "SUPER_ADMIN");
    for (const key of Object.keys(cookies) as Array<keyof typeof cookies>) cookies[key] = await login(key);
    console.log("[homologação] checklist: banco temporário e API com o papel restrito prontos");
  }, 300_000);

  afterAll(async () => {
    const steps: Array<() => Promise<unknown>> = [async () => app?.close(), async () => owner?.end(), async () => temp?.drop()];
    const failures: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => failures.push(error));
    if (failures.length) throw failures[0];
  }, 120_000);

  it("a API usa só o papel restrito: identidade, verificação aprovada e privilégios mínimos na tabela do checklist", async () => {
    const identity = await app.db!.query<{ session_user: string; current_user: string }>("SELECT session_user::text, current_user::text");
    expect(identity.rows[0]).toEqual({ session_user: API_ROLE, current_user: API_ROLE });
    expect(await verifyRuntimeDatabaseRole(app.db!)).toMatchObject({ ok: true });
    const privileges = await owner.query<Record<string, boolean>>(
      `SELECT ${["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]
        .map((privilege) => `has_table_privilege($1, '${TABLE}', '${privilege}') AS "${privilege}"`)
        .join(", ")},
              EXISTS (SELECT 1 FROM pg_class c WHERE c.oid = '${TABLE}'::regclass AND c.relowner = (SELECT oid FROM pg_roles WHERE rolname = $1)) AS owner`,
      [API_ROLE],
    );
    expect(privileges.rows[0]).toEqual({ SELECT: true, INSERT: true, UPDATE: true, DELETE: false, TRUNCATE: false, REFERENCES: false, TRIGGER: false, owner: false });
  });

  it("ler, inserir, atualizar e reler pela API: gravado com a empresa e a conta da sessão", async () => {
    const { id } = await create(cookies.inspector1);
    const empty = await read(cookies.inspector1, id);
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ inspectionId: id, editable: true, summary: { total: 45, pending: 45 } });

    const inserted = await save(cookies.inspector1, id, { ...ITEM, status: "NAO_CONFORME", notes: "Amassada", rowVersion: 0 });
    expect(inserted.statusCode).toBe(200);
    expect(inserted.json()).toMatchObject({ item: { status: "NAO_CONFORME", notes: "Amassada", rowVersion: 1 } });
    const updated = await save(cookies.inspector1, id, { ...ITEM, status: "CONFORME", notes: null, rowVersion: 1 });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ item: { status: "CONFORME", notes: null, rowVersion: 2 }, summary: { conforme: 1, pending: 44 } });

    expect((await read(cookies.inspector1, id)).json().categories[0].items[0]).toMatchObject({ status: "CONFORME", rowVersion: 2 });
    expect(await stored("X", id)).toEqual([
      {
        tenant_id: tenants.X,
        category: ITEM.category,
        item_name: ITEM.itemName,
        status: "CONFORME",
        notes: null,
        row_version: 2,
        created_by_account_id: accounts.inspector1,
        updated_by_account_id: accounts.inspector1,
      },
    ]);
    // Versão antiga: 409, nada sobrescrito.
    const stale = await save(cookies.inspector1, id, { ...ITEM, status: "NA", notes: null, rowVersion: 1 });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: "CHECKLIST_ITEM_VERSION_CONFLICT" } });
    console.log("[homologação] checklist: leitura, inserção e atualização com o papel da API");
  });

  it("recusas: sem sessão, sem CSRF, campo de empresa, item fora do catálogo e vistoria fora do rascunho; nada gravado", async () => {
    const { id, rowVersion } = await create(cookies.adminX);
    const answer = { ...ITEM, status: "NA", notes: null, rowVersion: 0 };
    expect((await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/checklist` })).statusCode).toBe(401);
    const { "x-torres-request": _csrf, ...noCsrf } = writeAs(cookies.adminX);
    expect((await save(cookies.adminX, id, answer, noCsrf)).statusCode).toBe(403);
    expect((await save(cookies.adminX, id, { ...answer, tenantId: tenants.Y })).statusCode).toBe(400);
    expect((await save(cookies.adminX, id, { ...answer, itemName: "Inventado" })).statusCode).toBe(400);
    expect(await stored("X", id)).toEqual([]);

    const archived = await app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${id}/archive`, headers: writeAs(cookies.adminX), payload: { rowVersion } });
    expect(archived.statusCode).toBe(200);
    const refused = await save(cookies.adminX, id, answer);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: "INSPECTION_INVALID_STATE" } });
    expect((await read(cookies.adminX, id)).json()).toMatchObject({ editable: false });
    expect(await stored("X", id)).toEqual([]);
  });

  it("isolamento e papéis pela API: outra empresa e outro responsável → 404; SUPER_ADMIN responde a do vistoriador", async () => {
    const { id } = await create(cookies.inspector1);
    for (const cookie of [cookies.adminY, cookies.inspector2]) {
      expect((await read(cookie, id)).statusCode).toBe(404);
      const write = await save(cookie, id, { ...ITEM, status: "NA", notes: null, rowVersion: 0 });
      expect(write.statusCode).toBe(404);
      expect(write.json()).toMatchObject({ error: { code: "INSPECTION_NOT_FOUND" } });
    }
    expect(await stored("X", id)).toEqual([]);
    expect((await save(cookies.adminX, id, { ...ITEM, status: "NA", notes: null, rowVersion: 0 })).statusCode).toBe(200);
    expect(await stored("X", id)).toEqual([expect.objectContaining({ created_by_account_id: accounts.adminX })]);
    expect(await stored("Y", id)).toEqual([]);
  });

  it("RLS e privilégios no papel da API: sem contexto nada; com contexto só a empresa; sem DELETE nem TRUNCATE", async () => {
    const ofX = await create(cookies.adminX);
    const ofY = await create(cookies.adminY);
    await save(cookies.adminX, ofX.id, { ...ITEM, status: "CONFORME", notes: null, rowVersion: 0 });
    await save(cookies.adminY, ofY.id, { ...ITEM, status: "CONFORME", notes: null, rowVersion: 0 });
    const db = app.db!;
    expect((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${TABLE}`)).rows[0]!.n).toBe(0);
    const seen = await db.transaction(async (tx) => {
      await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.X]);
      const rows = (await tx.query<{ tenant_id: string }>(`SELECT tenant_id FROM ${TABLE}`)).rows;
      const touched = await tx.query(`UPDATE ${TABLE} SET status = 'NA' WHERE inspection_id = $1`, [ofY.id]);
      return { tenants: new Set(rows.map((row) => row.tenant_id)), touched: touched.rowCount };
    });
    expect(seen.tenants).toEqual(new Set([tenants.X]));
    expect(seen.touched).toBe(0);
    for (const statement of [`DELETE FROM ${TABLE} WHERE inspection_id = $1`, `TRUNCATE ${TABLE}`]) {
      const outcome = await db
        .transaction(async (tx) => {
          await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.X]);
          await tx.query(statement, statement.includes("$1") ? [ofX.id] : []);
          return "executou";
        })
        .catch((error: { code?: string }) => error.code);
      expect(outcome, statement).toBe("PG_42501"); // sem o privilégio
    }
    expect(await stored("X", ofX.id)).toEqual([expect.objectContaining({ status: "CONFORME", row_version: 1 })]);
    expect(await stored("Y", ofY.id)).toEqual([expect.objectContaining({ status: "CONFORME", row_version: 1 })]);
    console.log("[homologação] checklist: isolamento e privilégios do papel da API conferidos");
  });
});
