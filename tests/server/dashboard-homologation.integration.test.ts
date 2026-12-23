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
import { BRANDS_SQL, MONTHLY_COUNTS_SQL, STATUS_TOTALS_SQL } from "../../server/src/modules/vistoria/dashboard/dashboard-repository.ts";
import { DASHBOARD_BRANDS_URL, DASHBOARD_MONTHLY_URL, DASHBOARD_SUMMARY_URL } from "../../server/src/modules/vistoria/dashboard/dashboard.routes.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { prepareApi } from "../../server/src/startup.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, testClientConfig, testDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";
import { assertSerialHomologation, HOMOLOG_API_POOL_MAX } from "./support/homologation-api.ts";

/**
 * P1.7.1 — indicadores operacionais do Dashboard com o PAPEL REAL DA API, num banco TEMPORÁRIO
 * `torres_insptest_<aleatório>` (nunca torres_dev), criado, migrado e removido aqui. Mesmas duas identidades
 * das homologações anteriores (docs/backend-database-roles.md):
 * - torres_homolog_mfa (TORRES_TEST_DATABASE_URL): cria e remove o banco, aplica as migrations, cria empresas,
 *   contas e tipos, gera as fixtures COMPLETED e só confere estado;
 * - torres_homolog_api (TORRES_TEST_API_DATABASE_URL): ÚNICA identidade da API, subida por `prepareApi` (o mesmo
 *   caminho do main.ts). Os rascunhos são criados, arquivados, excluídos e os indicadores lidos por ela.
 *
 * Fixture COMPLETED: a conclusão real exige laudo emitido (PDF no armazenamento), fora do escopo desta suíte. Como
 * na homologação do ciclo de vida, o dono do banco TEMPORÁRIO desliga o gatilho de UPDATE só dentro de uma
 * transação, conclui a vistoria já completa (o CHECK de completude continua valendo) e religa o gatilho antes do
 * COMMIT. O arquivamento de concluída também é feito pelo dono (a API exige o laudo para isso).
 *
 * Executada só pelo runner aprovado.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const ADMIN_ROLE = "torres_homolog_mfa";
const API_ROLE = "torres_homolog_api";
const MIN_VALIDITY = "20 minutes";
const PASSWORD = "frase-de-homologacao-dashboard-123";
const ORIGIN = "http://127.0.0.1:35997";
const COOKIE = "torres_vistoria_sid";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

type Key = "adminX" | "inspector1" | "inspector2" | "adminY";
interface Summary {
  scope: "TENANT" | "OWN";
  inspections: { total: number; draft: number; completed: number; archived: number };
}
interface Monthly {
  scope: "TENANT" | "OWN";
  year: number;
  months: { month: string; inspections: number }[];
}
interface Brands {
  scope: "TENANT" | "OWN";
  items: { brand: string; count: number }[];
  others: number;
  unknown: number;
  total: number;
}

describe.skipIf(resolution.status === "absent" || apiResolution.status === "absent")("Dashboard: indicadores operacionais com o papel da API (PostgreSQL real)", () => {
  let temp: TemporaryDatabase;
  let owner: pg.Client;
  let app: FastifyInstance;
  let passwordHash: string;
  const tenants = { X: randomUUID(), Y: randomUUID() };
  const types = { X: randomUUID(), Y: randomUUID() };
  const accounts: Record<Key, string> = { adminX: "", inspector1: "", inspector2: "", adminY: "" };
  const cookies: Record<Key, string> = { adminX: "", inspector1: "", inspector2: "", adminY: "" };
  const sessionIds = new Map<string, string>();
  const tenantOf = (key: Key) => (key === "adminY" ? "Y" : "X");
  const emailOf = (key: Key) => `${key.toLowerCase()}@dashboard.test`;
  const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });

  async function createAccount(key: Key, role: "SUPER_ADMIN" | "INSPECTOR") {
    const id = randomUUID();
    await owner.query("INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at) VALUES ($1, $2, $3, 'argon2id', now())", [
      id,
      emailOf(key),
      passwordHash,
    ]);
    await owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [id, tenants[tenantOf(key)], role]);
    accounts[key] = id;
  }

  async function login(key: Key): Promise<string> {
    const response = await app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email: emailOf(key), password: PASSWORD } });
    expect(response.statusCode, key).toBe(200);
    const cookie = `${COOKIE}=${response.cookies.find((entry) => entry.name === COOKIE)!.value}`;
    const identity = await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } });
    sessionIds.set(cookie, identity.json().session.id);
    return cookie;
  }

  /** Rascunho pela API (o autor é o responsável). `complete`: com todos os campos exigidos pela conclusão. */
  async function create(key: Key, brand: string | null, inspectionDate: string | null, complete = false): Promise<{ id: string; rowVersion: number }> {
    const payload: Record<string, unknown> = { brand, inspectionDate, clientName: "Cliente Dashboard", model: "Modelo" };
    if (complete) Object.assign(payload, { inspectionTypeId: types[tenantOf(key)], plate: "DSH1A23", chassis: "9BWZZZ377VT004251", situation: "PARTICULAR" });
    const response = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookies[key]), payload });
    expect(response.statusCode, `${JSON.stringify(payload)} → ${response.body}`).toBe(201);
    return response.json() as { id: string; rowVersion: number };
  }

  async function archiveDraft(key: Key, inspection: { id: string; rowVersion: number }) {
    const response = await app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${inspection.id}/archive`, headers: writeAs(cookies[key]), payload: { rowVersion: inspection.rowVersion } });
    expect(response.statusCode, response.body).toBe(200);
  }

  async function softDelete(inspection: { id: string; rowVersion: number }) {
    // Corpo `{}` obrigatório: a rota declara schema de corpo vazio.
    const response = await app.inject({ method: "DELETE", url: `${INSPECTIONS_URL}/${inspection.id}?rowVersion=${inspection.rowVersion}`, headers: writeAs(cookies.adminX), payload: {} });
    expect(response.statusCode, response.body).toBe(204);
  }

  /** Fixture do dono, numa transação com o contexto da empresa; qualquer erro desfaz tudo (inclusive o DISABLE). */
  async function asOwner(tenant: keyof typeof tenants, work: () => Promise<void>) {
    await owner.query("BEGIN");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      await work();
      await owner.query("COMMIT");
    } catch (error) {
      await owner.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }

  async function complete(tenant: keyof typeof tenants, id: string) {
    await asOwner(tenant, async () => {
      await owner.query("ALTER TABLE vistoria.inspections DISABLE TRIGGER inspections_before_update");
      const updated = await owner.query("UPDATE vistoria.inspections SET status = 'COMPLETED' WHERE tenant_id = $1 AND id = $2 AND status = 'DRAFT'", [tenants[tenant], id]);
      await owner.query("ALTER TABLE vistoria.inspections ENABLE TRIGGER inspections_before_update");
      expect(updated.rowCount).toBe(1);
    });
  }

  async function archiveCompleted(tenant: keyof typeof tenants, id: string) {
    await asOwner(tenant, async () => {
      // Gatilho LIGADO: COMPLETED → ARCHIVED é uma transição permitida pelo banco.
      const updated = await owner.query(
        "UPDATE vistoria.inspections SET status = 'ARCHIVED', status_before_archive = 'COMPLETED', archived_at = now() WHERE tenant_id = $1 AND id = $2",
        [tenants[tenant], id],
      );
      expect(updated.rowCount).toBe(1);
    });
  }

  const raw = (key: Key, url: string) => app.inject({ method: "GET", url, headers: { cookie: cookies[key] } });
  async function get<T>(key: Key, url: string): Promise<T> {
    const response = await raw(key, url);
    expect(response.statusCode, `${key} ${url} → ${response.body}`).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json() as T;
  }
  const summary = (key: Key) => get<Summary>(key, DASHBOARD_SUMMARY_URL);
  const monthly = (key: Key, year: number) => get<Monthly>(key, `${DASHBOARD_MONTHLY_URL}?year=${year}`);
  const brands = (key: Key) => get<Brands>(key, DASHBOARD_BRANDS_URL);
  /** Mapa mês → quantidade, só dos meses com vistorias. */
  const nonZero = (body: Monthly) => Object.fromEntries(body.months.filter((point) => point.inspections > 0).map((point) => [point.month, point.inspections]));
  /** Total da listagem (referência de consistência). Só exige 200: `Cache-Control: no-store` é contrato do Dashboard, não da listagem. */
  const listTotal = async (key: Key, query: string) => {
    const response = await raw(key, `${INSPECTIONS_URL}?limit=1&${query}`);
    expect(response.statusCode, `${key} ${query} → ${response.body}`).toBe(200);
    return (response.json() as { page: { total: number } }).page.total;
  };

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
      API_RATE_LIMIT_MAX: "100000",
    });
    app = await prepareApi(config, {
      buildApp: (options) => buildApp({ ...options, logDestination: { write: () => undefined } }),
      verifyDatabaseRole: verifyRuntimeDatabaseRole,
    });
    if (!app.db) throw new Error("API sem conexão com o banco.");

    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    for (const [label, id] of Object.entries(tenants)) {
      await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [id, `Empresa Dashboard ${label}`]);
    }
    for (const tenant of ["X", "Y"] as const) {
      await asOwner(tenant, async () => {
        await owner.query("INSERT INTO vistoria.inspection_types (id, tenant_id, name, price, is_active) VALUES ($1, $2, 'Cautelar', 100, true)", [types[tenant], tenants[tenant]]);
      });
    }
    await createAccount("adminX", "SUPER_ADMIN");
    await createAccount("inspector1", "INSPECTOR");
    await createAccount("inspector2", "INSPECTOR");
    await createAccount("adminY", "SUPER_ADMIN");
    for (const key of Object.keys(cookies) as Key[]) cookies[key] = await login(key);

    // Empresa X — administrador (responsável: adminX).
    await create("adminX", "Fiat", "2025-12-31"); //                       DRAFT, último dia de 2025
    await create("adminX", "  fiat ", "2026-01-01"); //                    DRAFT, a API apara → "fiat"
    const completedA = await create("adminX", "FIAT", "2026-12-31", true); // → COMPLETED
    const archivedCompleted = await create("adminX", "Mercedes  Benz", "2026-06-15", true); // → COMPLETED → ARCHIVED
    const archivedDraft = await create("adminX", "mercedes benz", "2027-01-01"); // → ARCHIVED (de DRAFT)
    await create("adminX", null, null); //                                 DRAFT, sem marca e sem data
    const deletedA = await create("adminX", "Honda", "2026-03-10"); //     → excluída
    await create("adminX", "   ", "2026-02-02"); //                        DRAFT, marca em branco → desconhecida
    // Empresa X — vistoriador 1.
    await create("inspector1", "Volkswagen", "2026-01-01");
    await create("inspector1", "volkswagen", null);
    const completedI1 = await create("inspector1", "Toyota", "2026-12-31", true); // → COMPLETED
    const deletedI1 = await create("inspector1", "Renault", "2026-05-05"); //      → excluída (pelo administrador)
    // Empresa X — vistoriador 2.
    await create("inspector2", "Fiat", "2026-01-01");

    await complete("X", completedA.id);
    await complete("X", archivedCompleted.id);
    await archiveCompleted("X", archivedCompleted.id);
    await complete("X", completedI1.id);
    await archiveDraft("adminX", archivedDraft);
    await softDelete(deletedA);
    await softDelete(deletedI1);

    // Empresa Y: 12 marcas (B01 ×3, B02 ×2, demais ×1), uma sem marca e uma "Fiat" de 2026-01-01 (mesmos textos da X).
    for (let i = 1; i <= 12; i += 1) {
      const label = `Marca B${String(i).padStart(2, "0")}`;
      const times = i === 1 ? 3 : i === 2 ? 2 : 1;
      for (let n = 0; n < times; n += 1) await create("adminY", n === 1 ? label.toUpperCase() : label, `2026-0${(i % 9) + 1}-10`);
    }
    await create("adminY", null, "2026-04-04");
    await create("adminY", "Fiat", "2026-01-01");
    console.log("[homologação] dashboard: banco temporário, API com o papel restrito e vistorias prontos");
  }, 300_000);

  afterAll(async () => {
    const steps: Array<() => Promise<unknown>> = [async () => app?.close(), async () => owner?.end(), async () => temp?.drop()];
    const failures: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => failures.push(error));
    if (failures.length) throw failures[0];
  }, 120_000);

  it("a API usa só o papel restrito, aprovado pela verificação de execução; fixtures no estado esperado", async () => {
    const identity = await app.db!.query<{ session_user: string; current_user: string }>("SELECT session_user::text, current_user::text");
    expect(identity.rows[0]).toEqual({ session_user: API_ROLE, current_user: API_ROLE });
    expect(await verifyRuntimeDatabaseRole(app.db!)).toMatchObject({ ok: true });
    // Gatilho de UPDATE religado depois das fixtures.
    const trigger = await owner.query<{ tgenabled: string }>(
      "SELECT tgenabled FROM pg_trigger WHERE tgname = 'inspections_before_update' AND tgrelid = 'vistoria.inspections'::regclass",
    );
    expect(trigger.rows[0]!.tgenabled).toBe("O");
    expect(await ownerCount("X", "status = 'ARCHIVED' AND status_before_archive = 'COMPLETED'")).toBe(1);
    expect(await ownerCount("X", "status = 'ARCHIVED' AND status_before_archive = 'DRAFT'")).toBe(1);
  });

  it("totais: SUPER_ADMIN vê a empresa inteira (três status, sem data incluída, excluídas fora)", async () => {
    expect(await summary("adminX")).toEqual({ scope: "TENANT", inspections: { total: 11, draft: 7, completed: 2, archived: 2 } });
    expect((await summary("adminX")).inspections.total).toBe(await ownerCount("X"));
    expect(await summary("adminY")).toEqual({ scope: "TENANT", inspections: { total: 17, draft: 17, completed: 0, archived: 0 } });
  });

  it("totais: INSPECTOR só as vistorias em que é o responsável", async () => {
    expect(await summary("inspector1")).toEqual({ scope: "OWN", inspections: { total: 3, draft: 2, completed: 1, archived: 0 } });
    expect(await summary("inspector2")).toEqual({ scope: "OWN", inspections: { total: 1, draft: 1, completed: 0, archived: 0 } });
    expect((await summary("inspector1")).inspections.total).toBe(await ownerCount("X", "responsible_account_id = $1", [accounts.inspector1]));
  });

  it("evolução mensal: 12 meses por inspection_date, fronteiras 31/dez e 1º/jan, sem data fora, arquivadas dentro", async () => {
    const x2026 = await monthly("adminX", 2026);
    expect(x2026.scope).toBe("TENANT");
    expect(x2026.year).toBe(2026);
    expect(x2026.months).toHaveLength(12);
    expect(x2026.months.map((point) => point.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`));
    // Jan: 3 (adminX, inspector1, inspector2 em 01/01) · Fev: 1 · Mar: 0 (excluída) · Mai: 0 (excluída) · Jun: 1 (arquivada de COMPLETED) · Dez: 2.
    expect(nonZero(x2026)).toEqual({ "2026-01": 3, "2026-02": 1, "2026-06": 1, "2026-12": 2 });
    expect(nonZero(await monthly("adminX", 2025))).toEqual({ "2025-12": 1 });
    expect(nonZero(await monthly("adminX", 2027))).toEqual({ "2027-01": 1 }); // arquivada de DRAFT
    expect(nonZero(await monthly("adminX", 2000))).toEqual({});
    expect(nonZero(await monthly("adminX", 2100))).toEqual({});
    // Sem data (2 na X) fica fora de todo ano: soma dos anos = total com data.
    const withDate = await ownerCount("X", "inspection_date IS NOT NULL");
    expect(withDate).toBe(9);
    const sum = (body: Monthly) => body.months.reduce((total, point) => total + point.inspections, 0);
    expect(sum(x2026) + sum(await monthly("adminX", 2025)) + sum(await monthly("adminX", 2027))).toBe(withDate);
  });

  it("evolução mensal: escopo do responsável aplicado antes do agrupamento", async () => {
    const own = await monthly("inspector1", 2026);
    expect(own.scope).toBe("OWN");
    expect(nonZero(own)).toEqual({ "2026-01": 1, "2026-12": 1 });
    expect(nonZero(await monthly("inspector2", 2026))).toEqual({ "2026-01": 1 });
    expect(nonZero(await monthly("inspector1", 2025))).toEqual({});
  });

  it("marcas: caixa e espaços normalizados, desconhecidas à parte, excluídas fora, escopo da empresa", async () => {
    expect(await brands("adminX")).toEqual({
      scope: "TENANT",
      items: [
        { brand: "Fiat", count: 4 }, //          Fiat, fiat, FIAT (adminX) + Fiat (inspector2)
        { brand: "Mercedes Benz", count: 2 }, // "Mercedes  Benz" e "mercedes benz" (arquivadas)
        { brand: "Volkswagen", count: 2 },
        { brand: "Toyota", count: 1 },
      ],
      others: 0,
      unknown: 2, // nula e em branco
      total: 11,
    });
  });

  it("marcas: INSPECTOR só as dele (marcas de outros responsáveis nem aparecem)", async () => {
    expect(await brands("inspector1")).toEqual({
      scope: "OWN",
      items: [
        { brand: "Volkswagen", count: 2 },
        { brand: "Toyota", count: 1 },
      ],
      others: 0,
      unknown: 0,
      total: 3,
    });
    expect(await brands("inspector2")).toEqual({ scope: "OWN", items: [{ brand: "Fiat", count: 1 }], others: 0, unknown: 0, total: 1 });
  });

  it("marcas: top 10 por quantidade (desempate pela marca normalizada) e as demais em others", async () => {
    const y = await brands("adminY");
    expect(y.items).toHaveLength(10);
    expect(y.items.slice(0, 2)).toEqual([
      { brand: "Marca B01", count: 3 }, // "Marca B01" ×2 e "MARCA B01" ×1: a grafia mais frequente
      { brand: "MARCA B02", count: 2 }, // empate 1 × 1: menor na ordem binária
    ]);
    // Com 1 vistoria cada: Fiat e B03..B12, em ordem da chave; entram fiat e b03..b09; b10..b12 vão para others.
    expect(y.items.slice(2).map((item) => item.brand)).toEqual(["Fiat", "Marca B03", "Marca B04", "Marca B05", "Marca B06", "Marca B07", "Marca B08", "Marca B09"]);
    expect(y.others).toBe(3);
    expect(y.unknown).toBe(1);
    expect(y.total).toBe(17);
    expect(y.items.reduce((sum, item) => sum + item.count, 0) + y.others + y.unknown).toBe(y.total);
  });

  it("consistência com a listagem: mesmos filtros, incluindo arquivadas", async () => {
    for (const key of ["adminX", "inspector1", "inspector2", "adminY"] as const) {
      const { inspections } = await summary(key);
      const active = await listTotal(key, ""); // a listagem sem status exclui ARCHIVED
      const archived = await listTotal(key, "status=ARCHIVED");
      expect(inspections.total, key).toBe(active + archived);
      expect(inspections.draft, key).toBe(await listTotal(key, "status=DRAFT"));
      expect(inspections.completed, key).toBe(await listTotal(key, "status=COMPLETED"));
      expect(inspections.archived, key).toBe(archived);
      const brandsBody = await brands(key);
      expect(brandsBody.total, key).toBe(inspections.total);
      for (const year of [2025, 2026, 2027]) {
        const period = `dateFrom=${year}-01-01&dateTo=${year}-12-31`;
        const listed = (await listTotal(key, period)) + (await listTotal(key, `${period}&status=ARCHIVED`));
        const series = await monthly(key, year);
        expect(series.months.reduce((total, point) => total + point.inspections, 0), `${key} ${year}`).toBe(listed);
        for (const [index, point] of series.months.entries()) {
          const month = String(index + 1).padStart(2, "0");
          const last = new Date(Date.UTC(year, index + 1, 0)).getUTCDate();
          const range = `dateFrom=${year}-${month}-01&dateTo=${year}-${month}-${last}`;
          const monthListed = (await listTotal(key, range)) + (await listTotal(key, `${range}&status=ARCHIVED`));
          expect(point.inspections, `${key} ${point.month}`).toBe(monthListed);
        }
      }
    }
    console.log("[homologação] dashboard: totais, meses e marcas batem com a listagem");
  }, 120_000);

  it("isolamento entre empresas: os mesmos textos não cruzam; identidade na query → 400", async () => {
    // "Fiat" de 2026-01-01 existe nas duas empresas: cada uma conta só a sua.
    expect((await brands("adminY")).items.find((item) => item.brand === "Fiat")?.count).toBe(1);
    expect((await brands("adminX")).items.find((item) => item.brand === "Fiat")?.count).toBe(4);
    expect((await brands("adminX")).items.map((item) => item.brand)).not.toContain("Marca B01");
    for (const key of ["adminX", "inspector1", "adminY"] as const) {
      for (const url of [
        `${DASHBOARD_SUMMARY_URL}?tenantId=${tenants.Y}`,
        `${DASHBOARD_SUMMARY_URL}?accountId=${accounts.adminY}`,
        `${DASHBOARD_BRANDS_URL}?responsibleId=${accounts.inspector2}`,
        `${DASHBOARD_MONTHLY_URL}?year=2026&tenantId=${tenants.X}`,
        `${DASHBOARD_MONTHLY_URL}?year=2026&responsibleAccountId=${accounts.adminX}`,
        `${DASHBOARD_MONTHLY_URL}?year=1999`,
        `${DASHBOARD_MONTHLY_URL}`,
      ]) {
        const response = await raw(key, url);
        expect(response.statusCode, `${key} ${url}`).toBe(400);
        expect(response.body).not.toMatch(/"inspections"|"items"|"months"/);
      }
    }
  });

  it("RLS com o papel da API: sem contexto nada é contado; contexto de outra empresa não vê a empresa pedida", async () => {
    const db = app.db!;
    // Sem contexto (fora de withTenantTransaction): mesmo com a empresa certa em $1, zero.
    const noContext = await db.query<{ total: number }>(STATUS_TOTALS_SQL, [tenants.X, null]);
    expect(noContext.rows[0]!.total).toBe(0);
    expect((await db.query(MONTHLY_COUNTS_SQL, [tenants.X, null, 2026])).rows).toEqual([]);
    const brandRows = (await db.query<{ kind: string; count: number }>(BRANDS_SQL, [tenants.X, null, 10])).rows;
    expect(brandRows.filter((row) => row.count !== 0)).toEqual([]);
    // Contexto da Y, filtro explícito da X: as duas barreiras precisam concordar → zero.
    const crossed = await db.transaction(async (tx) => {
      await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.Y]);
      return (await tx.query<{ total: number }>(STATUS_TOTALS_SQL, [tenants.X, null])).rows[0]!.total;
    });
    expect(crossed).toBe(0);
    // Contexto e filtro da Y: só a Y.
    const own = await db.transaction(async (tx) => {
      await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.Y]);
      return (await tx.query<{ total: number }>(STATUS_TOTALS_SQL, [tenants.Y, null])).rows[0]!.total;
    });
    expect(own).toBe(17);
    // A conexão volta ao pool sem contexto.
    expect((await db.query<{ total: number }>(STATUS_TOTALS_SQL, [tenants.Y, null])).rows[0]!.total).toBe(0);
    console.log("[homologação] dashboard: isolamento entre empresas e responsáveis conferido com o papel da API");
  });
});
