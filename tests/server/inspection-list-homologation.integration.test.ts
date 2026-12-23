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
 * P1.6.6 — listagem avançada (pesquisa geral, período, tipo, placa exata e ordenações) com o PAPEL REAL DA API, num
 * banco TEMPORÁRIO `torres_insptest_<aleatório>` (nunca torres_dev), criado, migrado e removido aqui. Mesmas duas
 * identidades das homologações anteriores (docs/backend-database-roles.md):
 * - torres_homolog_mfa (TORRES_TEST_DATABASE_URL): cria e remove o banco, aplica as migrations, cria empresas, contas e
 *   tipos, e só confere estado (contagens de referência);
 * - torres_homolog_api (TORRES_TEST_API_DATABASE_URL): ÚNICA identidade da API, subida por `prepareApi` (o mesmo
 *   caminho do main.ts). Todas as vistorias são criadas, arquivadas, excluídas e listadas por ela.
 *
 * Limitação documentada (P1.6.6): a pesquisa não ignora acentos (`jose` não acha `José`). Executada só pelo runner aprovado.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const ADMIN_ROLE = "torres_homolog_mfa";
const API_ROLE = "torres_homolog_api";
const MIN_VALIDITY = "20 minutes";
const PASSWORD = "frase-de-homologacao-listagem-123";
const ORIGIN = "http://127.0.0.1:35998";
const COOKIE = "torres_vistoria_sid";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const pad = (value: number) => String(value).padStart(2, "0");

interface Item {
  id: string;
  number: number;
  status: string;
  clientName: string | null;
  plate: string | null;
  inspectionDate: string | null;
  inspectionTypeId: string | null;
  responsibleAccountId: string;
}
interface Page {
  items: Item[];
  page: { limit: number; offset: number; total: number };
}

describe.skipIf(resolution.status === "absent" || apiResolution.status === "absent")("listagem avançada de vistorias com o papel da API (PostgreSQL real)", () => {
  let temp: TemporaryDatabase;
  let owner: pg.Client;
  let app: FastifyInstance;
  let passwordHash: string;
  const tenants = { X: randomUUID(), Y: randomUUID() };
  const types = { A: randomUUID(), B: randomUUID(), Y: randomUUID() };
  const accounts = { adminX: "", inspector1: "", inspector2: "", adminY: "" };
  const cookies = { adminX: "", inspector1: "", inspector2: "", adminY: "" };
  const sessionIds = new Map<string, string>();
  /** Ids de tudo o que foi criado em cada empresa (para provar que nada cruza). */
  const created = { X: new Set<string>(), Y: new Set<string>() };
  const emailOf = (key: keyof typeof accounts) => `${key.toLowerCase()}@listagem.test`;
  const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });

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

  async function create(key: keyof typeof cookies, payload: Record<string, unknown>): Promise<{ id: string; rowVersion: number; number: number }> {
    const response = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookies[key]), payload });
    expect(response.statusCode, `${JSON.stringify(payload)} → ${response.body}`).toBe(201);
    const body = response.json() as { id: string; rowVersion: number; number: number };
    created[key === "adminY" ? "Y" : "X"].add(body.id);
    return body;
  }

  const raw = (key: keyof typeof cookies, query = "") => app.inject({ method: "GET", url: `${INSPECTIONS_URL}${query}`, headers: { cookie: cookies[key] } });
  async function list(key: keyof typeof cookies, query = ""): Promise<Page> {
    const response = await raw(key, query);
    expect(response.statusCode, query).toBe(200);
    return response.json() as Page;
  }
  /** Números da página e o total; confere que total e itens batem quando cabem numa página. */
  async function numbers(key: keyof typeof cookies, query: string): Promise<number[]> {
    const page = await list(key, `?limit=100&${query}`);
    expect(page.page.total, query).toBe(page.items.length);
    return page.items.map((item) => item.number);
  }
  const q = (value: string) => `q=${encodeURIComponent(value)}`;

  /** Contagem de referência, como dono, no contexto da empresa (a RLS vale também para ele). */
  async function ownerCount(tenant: keyof typeof tenants, where = "TRUE", values: unknown[] = []): Promise<number> {
    await owner.query("BEGIN READ ONLY");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      return (await owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM vistoria.inspections WHERE deleted_at IS NULL AND ${where}`, values)).rows[0]!.n;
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
    app = await prepareApi(config, {
      buildApp: (options) => buildApp({ ...options, logDestination: { write: () => undefined } }),
      verifyDatabaseRole: verifyRuntimeDatabaseRole,
    });
    if (!app.db) throw new Error("API sem conexão com o banco.");

    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    for (const [label, id] of Object.entries(tenants)) {
      await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [id, `Empresa Listagem ${label}`]);
    }
    for (const [key, tenant, name] of [["A", "X", "Cautelar"], ["B", "X", "Transferência"], ["Y", "Y", "Cautelar Y"]] as const) {
      await owner.query("BEGIN");
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      await owner.query("INSERT INTO vistoria.inspection_types (id, tenant_id, name, price, is_active) VALUES ($1, $2, $3, 100, true)", [types[key], tenants[tenant], name]);
      await owner.query("COMMIT");
    }
    await createAccount("adminX", "X", "SUPER_ADMIN");
    await createAccount("inspector1", "X", "INSPECTOR");
    await createAccount("inspector2", "X", "INSPECTOR");
    await createAccount("adminY", "Y", "SUPER_ADMIN");
    for (const key of Object.keys(cookies) as Array<keyof typeof cookies>) cookies[key] = await login(key);

    // Empresa X (nº pela ordem): 1–4 e 6–7 do administrador, 5 do vistoriador 1, 6 arquivada, 7 excluída, 8–19 lote.
    await create("adminX", { clientName: "José Ávila", plate: "ABC-1D23", chassis: "9BWZZZ377VT004251", brand: "Fiat", model: "Argo", inspectionDate: "2026-01-10", inspectionTypeId: types.A });
    await create("adminX", { clientName: "Maria 100%_real\\x", plate: "ABC1D24", brand: "Volkswagen", model: "Gol", inspectionDate: "2026-01-15", inspectionTypeId: types.B });
    await create("adminX", { clientName: "Pedro", plate: "XYZ9K87", chassis: "8AP3721", brand: "Honda", model: "Civic Ação", inspectionDate: "2026-02-01", inspectionTypeId: types.A });
    await create("adminX", { clientName: "Sem Data", plate: "ABC1D2", brand: "Fiat", model: "Uno" });
    await create("inspector1", { clientName: "Carla Fiat Lux", plate: "INS0001", brand: "Fiat", model: "Mobi", inspectionDate: "2026-01-10", inspectionTypeId: types.A });
    const archived = await create("adminX", { clientName: "Arquivada Fiat", plate: "ARC0001", brand: "Fiat", inspectionDate: "2026-01-12" });
    const archive = await app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${archived.id}/archive`, headers: writeAs(cookies.adminX), payload: { rowVersion: archived.rowVersion } });
    expect(archive.statusCode, archive.body).toBe(200);
    const deleted = await create("adminX", { clientName: "Excluída Fiat", plate: "DEL0001", brand: "Fiat", inspectionDate: "2026-01-12" });
    // Corpo `{}` obrigatório: a rota declara schema de corpo vazio, e sem corpo o Fastify responde 400.
    const removal = await app.inject({ method: "DELETE", url: `${INSPECTIONS_URL}/${deleted.id}?rowVersion=${deleted.rowVersion}`, headers: writeAs(cookies.adminX), payload: {} });
    expect(removal.statusCode, removal.body).toBe(204);
    // Lote: datas em ordem inversa à criação (nº 8 tem a data mais nova), para distinguir as ordenações.
    for (let i = 1; i <= 12; i += 1) {
      await create("adminX", { clientName: `Lote ${i}`, plate: `LOT${1000 + i}`, brand: "Renault", model: "Kwid", inspectionDate: `2026-03-${pad(13 - i)}` });
    }
    // Empresa Y: os mesmos textos da nº 1 da X.
    await create("adminY", { clientName: "José Ávila", plate: "ABC1D23", chassis: "9BWZZZ377VT004251", brand: "Fiat", model: "Argo", inspectionDate: "2026-01-10", inspectionTypeId: types.Y });
    console.log("[homologação] listagem: banco temporário, API com o papel restrito e vistorias prontos");
  }, 300_000);

  afterAll(async () => {
    const steps: Array<() => Promise<unknown>> = [async () => app?.close(), async () => owner?.end(), async () => temp?.drop()];
    const failures: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => failures.push(error));
    if (failures.length) throw failures[0];
  }, 120_000);

  it("a API usa só o papel restrito, aprovado pela verificação de execução", async () => {
    const identity = await app.db!.query<{ session_user: string; current_user: string }>("SELECT session_user::text, current_user::text");
    expect(identity.rows[0]).toEqual({ session_user: API_ROLE, current_user: API_ROLE });
    expect(await verifyRuntimeDatabaseRole(app.db!)).toMatchObject({ ok: true });
  });

  it("pesquisa geral: cliente, marca, modelo, placa e chassi com separadores e número", async () => {
    expect(await numbers("adminX", q("fiat"))).toEqual([5, 4, 1]);
    expect(await numbers("adminX", q("  Ávila "))).toEqual([1]);
    expect(await numbers("adminX", q("ARGO"))).toEqual([1]);
    expect(await numbers("adminX", q("civic ação"))).toEqual([3]);
    expect(await numbers("adminX", q("gol"))).toEqual([2]);
    expect(await numbers("adminX", q("abc-1d2"))).toEqual([4, 2, 1]);
    expect(await numbers("adminX", q("9bw.zzz 377"))).toEqual([1]);
    expect(await numbers("adminX", q("8ap"))).toEqual([3]);
    expect(await numbers("adminX", q("17"))).toEqual([17]);
    expect(await numbers("adminX", q("99999999999"))).toEqual([]); // além do inteiro: sem número, sem erro
    expect(await numbers("adminX", q("nada disso"))).toEqual([]);
    // Fora da pesquisa: arquivada (sem status) e excluída.
    expect(await numbers("adminX", q("arquivada"))).toEqual([]);
    expect(await numbers("adminX", `${q("arquivada")}&status=ARCHIVED`)).toEqual([6]);
    expect(await numbers("adminX", q("excluída"))).toEqual([]);
    console.log("[homologação] listagem: pesquisa geral conferida no PostgreSQL");
  });

  it("pesquisa com %, _, \\ e acentos: literais; acento não é ignorado (limitação documentada)", async () => {
    expect(await numbers("adminX", q("100%"))).toEqual([2]);
    expect(await numbers("adminX", q("%_"))).toEqual([2]);
    expect(await numbers("adminX", q("_r"))).toEqual([2]); // com _ curinga, "Pedro" também entraria
    expect(await numbers("adminX", q("l\\x"))).toEqual([2]);
    expect(await numbers("adminX", q("l\\"))).toEqual([2]);
    expect(await numbers("adminX", q("%%"))).toEqual([]);
    expect(await numbers("adminX", q("' OR 1=1 --"))).toEqual([]);
    expect(await numbers("adminX", q("--"))).toEqual([]);
    expect(await numbers("adminX", q("josé"))).toEqual([1]);
    expect(await numbers("adminX", q("jose"))).toEqual([]);
    expect(await numbers("adminX", q("acao"))).toEqual([]);
  });

  it("período inclusivo, de um dia e só de um lado; sem data fica fora com o período ativo", async () => {
    expect(await numbers("adminX", "dateFrom=2026-01-10&dateTo=2026-01-15")).toEqual([5, 2, 1]);
    expect(await numbers("adminX", "dateFrom=2026-01-10&dateTo=2026-01-10")).toEqual([5, 1]);
    expect(await numbers("adminX", "dateFrom=2026-01-11&dateTo=2026-01-14")).toEqual([]);
    expect(await numbers("adminX", "dateFrom=2026-01-10&dateTo=2026-01-15&status=ARCHIVED")).toEqual([6]);
    expect(await numbers("adminX", "dateFrom=2026-03-12")).toEqual([8]);
    expect(await numbers("adminX", "dateTo=2026-01-10")).toEqual([5, 1]);
    const all = await numbers("adminX", "");
    const anyDate = await numbers("adminX", "dateFrom=1990-01-01&dateTo=2100-12-31");
    expect(all).toContain(4);
    expect(anyDate).not.toContain(4);
    expect(anyDate).toEqual(all.filter((number) => number !== 4));
    expect(anyDate.length).toBe(await ownerCount("X", "status <> 'ARCHIVED' AND inspection_date IS NOT NULL"));
  });

  it("combinação de período, pesquisa, status, placa, cliente e tipo", async () => {
    const base = `${q("fiat")}&dateFrom=2026-01-01&dateTo=2026-01-31&inspectionTypeId=${types.A}&status=DRAFT`;
    expect(await numbers("adminX", base)).toEqual([5, 1]);
    expect(await numbers("adminX", `${base}&clientName=jos`)).toEqual([1]);
    expect(await numbers("adminX", `${base}&plate=ABC`)).toEqual([1]);
    expect(await numbers("adminX", `${base}&plate=ABC&plateMatch=exact`)).toEqual([]);
    expect(await numbers("adminX", `${base}&plate=ABC1D23&plateMatch=exact`)).toEqual([1]);
    expect(await numbers("adminX", `${base}&status=ARCHIVED`.replace("&status=DRAFT", ""))).toEqual([]);
    expect(await numbers("adminX", `inspectionTypeId=${types.B}`)).toEqual([2]);
    expect(await numbers("adminX", `inspectionTypeId=${types.A}&sort=number`)).toEqual([5, 3, 1]);
  });

  it("placa pelo começo (padrão, normalizada) e exata", async () => {
    expect(await numbers("adminX", "plate=ABC1D2")).toEqual([4, 2, 1]);
    expect(await numbers("adminX", "plate=abc-1d2&plateMatch=prefix")).toEqual([4, 2, 1]);
    expect(await numbers("adminX", "plate=ABC1D2&plateMatch=exact")).toEqual([4]);
    expect(await numbers("adminX", "plate=abc-1d23&plateMatch=exact")).toEqual([1]);
    expect(await numbers("adminX", "plate=1D23")).toEqual([]); // começo, não trecho
  });

  it("as três ordenações, com desempate e sem data por último", async () => {
    const lot = Array.from({ length: 12 }, (_, index) => 19 - index);
    expect(await numbers("adminX", q("kwid"))).toEqual(lot);
    expect(await numbers("adminX", `${q("kwid")}&sort=createdAt`)).toEqual(lot);
    expect(await numbers("adminX", `${q("kwid")}&sort=number`)).toEqual(lot);
    expect(await numbers("adminX", `${q("kwid")}&sort=inspectionDate`)).toEqual([...lot].reverse());
    // Mesma data (5 e 1): mais nova primeiro; sem data (4) no fim.
    expect(await numbers("adminX", `${q("fiat")}&sort=inspectionDate`)).toEqual([5, 1, 4]);
  });

  it("paginação: páginas sem repetição nem falta, total igual à contagem e à referência do banco", async () => {
    const pages: number[] = [];
    for (const offset of [0, 5, 10]) {
      const page = await list("adminX", `?${q("kwid")}&sort=inspectionDate&limit=5&offset=${offset}`);
      expect(page.page).toEqual({ limit: 5, offset, total: 12 });
      pages.push(...page.items.map((item) => item.number));
    }
    expect(pages).toEqual(Array.from({ length: 12 }, (_, index) => 8 + index));
    expect(await list("adminX", `?${q("kwid")}&limit=5&offset=15`)).toEqual({ items: [], page: { limit: 5, offset: 15, total: 12 } });
    const everything = await list("adminX", "?limit=10");
    expect(everything.page.total).toBe(await ownerCount("X", "status <> 'ARCHIVED'"));
    expect(everything.items).toHaveLength(10);
    expect((await list("adminX", "?status=ARCHIVED")).page.total).toBe(await ownerCount("X", "status = 'ARCHIVED'"));
    expect((await list("adminX", `?${q("fiat")}&limit=1&offset=1`)).page.total).toBe(3);
    expect((await list("adminX", `?${q("fiat")}&limit=1&offset=1`)).items.map((item) => item.number)).toEqual([4]);
  });

  it("isolamento entre empresas com o papel da API: os mesmos textos não cruzam, nem por tipo nem por tenantId", async () => {
    for (const query of [q("fiat"), q("josé"), q("abc1d23"), q("9bwzzz"), "plate=ABC1D23&plateMatch=exact", "dateFrom=2026-01-10&dateTo=2026-01-10", ""]) {
      const y = await list("adminY", `?limit=100&${query}`);
      expect(y.items.map((item) => item.number), query).toEqual([1]);
      expect(created.Y.has(y.items[0]!.id)).toBe(true);
      const x = await list("adminX", `?limit=100&${query}`);
      for (const item of x.items) expect(created.X.has(item.id), query).toBe(true);
    }
    expect(await numbers("adminX", `inspectionTypeId=${types.Y}`)).toEqual([]);
    expect(await numbers("adminY", `inspectionTypeId=${types.A}`)).toEqual([]);
    expect(await numbers("adminY", q("kwid"))).toEqual([]);
    for (const key of ["adminX", "adminY"] as const) {
      for (const query of [`?tenantId=${tenants.X}`, `?tenantId=${tenants.Y}`, `?${q("fiat")}&tenantId=${tenants.Y}`]) expect((await raw(key, query)).statusCode, query).toBe(400);
    }
    // RLS no papel da API: sem contexto nada; com contexto só a empresa.
    const db = app.db!;
    expect((await db.query<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspections")).rows[0]!.n).toBe(0);
    const seen = await db.transaction(async (tx) => {
      await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.Y]);
      return new Set((await tx.query<{ tenant_id: string }>("SELECT tenant_id FROM vistoria.inspections")).rows.map((row) => row.tenant_id));
    });
    expect(seen).toEqual(new Set([tenants.Y]));
    console.log("[homologação] listagem: isolamento entre empresas conferido com o papel da API");
  });

  it("escopo: INSPECTOR só as dele, com os mesmos filtros; SUPER_ADMIN vê as do vistoriador", async () => {
    expect(await numbers("inspector1", "")).toEqual([5]);
    expect(await numbers("inspector1", q("fiat"))).toEqual([5]);
    expect(await numbers("inspector1", `${q("fiat")}&dateFrom=2026-01-10&dateTo=2026-01-10&inspectionTypeId=${types.A}`)).toEqual([5]);
    expect(await numbers("inspector1", q("josé"))).toEqual([]);
    expect(await numbers("inspector1", q("kwid"))).toEqual([]);
    expect(await numbers("inspector2", q("fiat"))).toEqual([]);
    expect((await list("inspector2", "")).page.total).toBe(0);
    expect(await numbers("adminX", q("carla"))).toEqual([5]);
    const page = await list("inspector1", "?limit=100");
    for (const item of page.items) expect(item.responsibleAccountId).toBe(accounts.inspector1);
  });

  it.each([
    "limit=0",
    "limit=101",
    "offset=-1",
    "offset=10001",
    "sort=updatedAt",
    "plateMatch=contains",
    "inspectionTypeId=123",
    "status=CANCELED",
    "q=a",
    `q=${"x".repeat(101)}`,
    "q=ab%07c",
    "dateFrom=2026-02-30",
    "dateFrom=1989-12-31",
    "dateTo=2026-1-5",
    "dateFrom=2026-02-01&dateTo=2026-01-31",
    "q=ab&q=cd",
    "dateFrom=2026-01-01&dateFrom=2026-01-02",
    "limit=5&limit=6",
    "foo=1",
    "responsibleAccountId=00000000-0000-4000-8000-000000000000",
    "tenant_id=x",
  ])("parâmetro inválido, repetido ou desconhecido (%s) → 400 sem dados", async (query) => {
    const response = await raw("adminX", `?${query}`);
    expect(response.statusCode).toBe(400);
    expect(response.body).not.toMatch(/José|Fiat|Lote/);
  });

  it("regressão: filtros anteriores (status, começo da placa, cliente, paginação) inalterados", async () => {
    expect(await numbers("adminX", "status=DRAFT&plate=LOT101&clientName=lote")).toEqual([19, 18, 17]);
    expect(await numbers("adminX", `clientName=${encodeURIComponent("%_")}`)).toEqual([2]);
    expect((await list("adminX", "?limit=25&offset=0")).page).toEqual({ limit: 25, offset: 0, total: 17 });
    expect((await list("adminX")).page.limit).toBe(25);
    expect(await numbers("adminX", "status=COMPLETED")).toEqual([]);
    console.log("[homologação] listagem: parâmetros inválidos e regressões conferidos");
  });
});
