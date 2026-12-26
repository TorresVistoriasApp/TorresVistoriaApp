import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { DatabaseQueryError } from "../../server/src/infra/database/postgres.ts";
import { verifyRuntimeDatabaseRole } from "../../server/src/infra/database/runtime-role-guard.ts";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { INSPECTION_TYPE_URL, INSPECTION_TYPES_URL } from "../../server/src/modules/vistoria/inspection-types/inspection-types.routes.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { prepareApi } from "../../server/src/startup.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, testClientConfig, testDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";
import { assertSerialHomologation, HOMOLOG_API_POOL_MAX } from "./support/homologation-api.ts";

/**
 * P1.7.5 — cadastro e edição do catálogo de tipos de vistoria com o PAPEL REAL DA API, num banco TEMPORÁRIO
 * `torres_insptest_<aleatório>` (nunca torres_dev), criado, migrado e removido aqui. Mesmas duas identidades das
 * homologações anteriores (docs/backend-database-roles.md):
 * - torres_homolog_mfa (TORRES_TEST_DATABASE_URL): cria e remove o banco, aplica as migrations, cria empresas, contas e
 *   o tipo inativo de referência, e só confere estado;
 * - torres_homolog_api (TORRES_TEST_API_DATABASE_URL): ÚNICA identidade da API, subida por `prepareApi` (o mesmo
 *   caminho do main.ts). Cadastro, edição e vistorias são feitos por ela.
 * Prova: privilégios por coluna do papel da API, RLS na escrita, somente SUPER_ADMIN, nome único por empresa
 * (inclusive em corrida), 404 fora da empresa ou para tipo inativo, e o vínculo das vistorias preservado na edição.
 *
 * Executada só pelo runner aprovado.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const ADMIN_ROLE = "torres_homolog_mfa";
const API_ROLE = "torres_homolog_api";
const MIN_VALIDITY = "20 minutes";
const PASSWORD = "frase-de-homologacao-catalogo-123";
const ORIGIN = "http://127.0.0.1:35998";
const COOKIE = "torres_vistoria_sid";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };

type Key = "adminX" | "inspectorX" | "adminY";
interface TypeView {
  id: string;
  name: string;
  price: string;
  sortOrder: number;
}
interface StoredType {
  tenant_id: string;
  name: string;
  price: string;
  is_active: boolean;
  sort_order: number;
  changed: boolean;
}

describe.skipIf(resolution.status === "absent" || apiResolution.status === "absent")("catálogo: cadastro e edição com o papel da API (PostgreSQL real)", () => {
  let temp: TemporaryDatabase;
  let owner: pg.Client;
  let app: FastifyInstance;
  let passwordHash: string;
  const tenants = { X: randomUUID(), Y: randomUUID() };
  const inactiveX = randomUUID();
  const cookies: Record<Key, string> = { adminX: "", inspectorX: "", adminY: "" };
  const sessionIds = new Map<string, string>();
  const tenantOf = (key: Key) => (key === "adminY" ? "Y" : "X");
  const emailOf = (key: Key) => `${key.toLowerCase()}@catalogo.test`;
  const writeAs = (key: Key) => ({ ...write, cookie: cookies[key], "x-torres-session": sessionIds.get(cookies[key])! });
  const typeUrl = (id: string) => INSPECTION_TYPE_URL.replace(":id", id);

  async function createAccount(key: Key, role: "SUPER_ADMIN" | "INSPECTOR") {
    const id = randomUUID();
    await owner.query("INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at) VALUES ($1, $2, $3, 'argon2id', now())", [
      id,
      emailOf(key),
      passwordHash,
    ]);
    await owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [id, tenants[tenantOf(key)], role]);
  }

  async function login(key: Key): Promise<string> {
    const response = await app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email: emailOf(key), password: PASSWORD } });
    expect(response.statusCode, key).toBe(200);
    const cookie = `${COOKIE}=${response.cookies.find((entry) => entry.name === COOKIE)!.value}`;
    const identity = await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } });
    sessionIds.set(cookie, identity.json().session.id);
    return cookie;
  }

  const createType = (key: Key, payload: unknown) => app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: writeAs(key), payload: payload as object });
  const updateType = (key: Key, id: string, payload: unknown) => app.inject({ method: "PATCH", url: typeUrl(id), headers: writeAs(key), payload: payload as object });
  async function listNames(key: Key): Promise<string[]> {
    const response = await app.inject({ method: "GET", url: `${INSPECTION_TYPES_URL}?limit=100&sort=name`, headers: { cookie: cookies[key] } });
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as { items: TypeView[] }).items.map((item) => item.name);
  }

  /** Estado gravado, como dono, no contexto da empresa (a RLS vale também para ele). */
  async function stored(tenant: keyof typeof tenants, id: string): Promise<StoredType | null> {
    await owner.query("BEGIN READ ONLY");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      const result = await owner.query<StoredType>(
        "SELECT tenant_id::text, name, price::text, is_active, sort_order, updated_at > created_at AS changed FROM vistoria.inspection_types WHERE id = $1",
        [id],
      );
      return result.rows[0] ?? null;
    } finally {
      await owner.query("ROLLBACK");
    }
  }

  async function countByName(tenant: keyof typeof tenants, name: string): Promise<number> {
    await owner.query("BEGIN READ ONLY");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      return (await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspection_types WHERE lower(name) = lower($1)", [name])).rows[0]!.n;
    } finally {
      await owner.query("ROLLBACK");
    }
  }

  /** Instrução direta com a conexão da API, no contexto da empresa X, devolvendo o SQLSTATE (ou null). */
  async function apiSqlState(text: string, values: unknown[]): Promise<string | null> {
    try {
      await app.db!.transaction(async (tx) => {
        await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.X]);
        await tx.query(text, values);
      });
      return null;
    } catch (error) {
      if (error instanceof DatabaseQueryError) return error.code;
      throw error;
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
      await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [id, `Empresa Catálogo ${label}`]);
    }
    // Tipo INATIVO da X (a API não desativa nem cria inativo): referência para o 404 da edição.
    await owner.query("BEGIN");
    await owner.query(SET_TENANT_CONTEXT_SQL, [tenants.X]);
    await owner.query("INSERT INTO vistoria.inspection_types (id, tenant_id, name, price, is_active) VALUES ($1, $2, 'Antigo inativo', 50, false)", [inactiveX, tenants.X]);
    await owner.query("COMMIT");
    await createAccount("adminX", "SUPER_ADMIN");
    await createAccount("inspectorX", "INSPECTOR");
    await createAccount("adminY", "SUPER_ADMIN");
    for (const key of Object.keys(cookies) as Key[]) cookies[key] = await login(key);
    console.log("[homologação] catálogo: banco temporário, API com o papel restrito e contas prontos");
  }, 300_000);

  afterAll(async () => {
    const steps: Array<() => Promise<unknown>> = [async () => app?.close(), async () => owner?.end(), async () => temp?.drop()];
    const failures: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => failures.push(error));
    if (failures.length) throw failures[0];
  }, 120_000);

  it("a API usa só o papel restrito; privilégios por coluna no catálogo: INSERT (empresa, nome, preço), UPDATE (nome, preço), sem DELETE", async () => {
    const identity = await app.db!.query<{ session_user: string; current_user: string }>("SELECT session_user::text, current_user::text");
    expect(identity.rows[0]).toEqual({ session_user: API_ROLE, current_user: API_ROLE });
    expect(await verifyRuntimeDatabaseRole(app.db!)).toMatchObject({ ok: true });
    const privileges = await owner.query<{ column: string; ins: boolean; upd: boolean }>(
      `SELECT a.attname::text AS column,
              has_column_privilege($1, 'vistoria.inspection_types', a.attname, 'INSERT') AS ins,
              has_column_privilege($1, 'vistoria.inspection_types', a.attname, 'UPDATE') AS upd
         FROM pg_attribute a WHERE a.attrelid = 'vistoria.inspection_types'::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attname`,
      [API_ROLE],
    );
    expect(Object.fromEntries(privileges.rows.map((row) => [row.column, [row.ins, row.upd]]))).toEqual({
      created_at: [false, false],
      id: [false, false],
      is_active: [false, false],
      name: [true, true],
      price: [true, true],
      sort_order: [false, false],
      tenant_id: [true, false],
      updated_at: [false, false],
    });
    const table = await owner.query<{ del: boolean; trunc: boolean }>(
      "SELECT has_table_privilege($1, 'vistoria.inspection_types', 'DELETE') AS del, has_table_privilege($1, 'vistoria.inspection_types', 'TRUNCATE') AS trunc",
      [API_ROLE],
    );
    expect(table.rows[0]).toEqual({ del: false, trunc: false });
  });

  it("banco: a conexão da API não grava colunas fora da concessão, não exclui e não grava fora da empresa do contexto (RLS)", async () => {
    expect(await apiSqlState("INSERT INTO vistoria.inspection_types (tenant_id, name, price, is_active) VALUES ($1, 'Direto', 1, false)", [tenants.X])).toBe("PG_42501");
    expect(await apiSqlState("UPDATE vistoria.inspection_types SET is_active = false WHERE tenant_id = $1", [tenants.X])).toBe("PG_42501");
    expect(await apiSqlState("DELETE FROM vistoria.inspection_types WHERE tenant_id = $1", [tenants.X])).toBe("PG_42501");
    // Empresa Y com o contexto da X: a política (WITH CHECK) recusa.
    expect(await apiSqlState("INSERT INTO vistoria.inspection_types (tenant_id, name, price) VALUES ($1, 'Invasão', 1)", [tenants.Y])).toBe("PG_42501");
    expect(await countByName("Y", "Invasão")).toBe(0);
    expect(await countByName("X", "Direto")).toBe(0);
  });

  it("SUPER_ADMIN cadastra: 201, tipo ATIVO na empresa da sessão com ordem 0; aparece só no catálogo da própria empresa", async () => {
    const response = await createType("adminX", { name: "  Vistoria Cautelar  ", price: "350.00" });
    expect(response.statusCode, response.body).toBe(201);
    const created = response.json() as TypeView;
    expect(created).toMatchObject({ name: "Vistoria Cautelar", price: "350.00", sortOrder: 0 });
    expect(await stored("X", created.id)).toMatchObject({ tenant_id: tenants.X, name: "Vistoria Cautelar", price: "350.00", is_active: true, sort_order: 0 });
    expect(await stored("Y", created.id)).toBeNull();
    expect(await listNames("adminX")).toContain("Vistoria Cautelar");
    expect(await listNames("inspectorX")).toContain("Vistoria Cautelar");
    expect(await listNames("adminY")).not.toContain("Vistoria Cautelar");
  });

  it("nome único por empresa sem diferenciar maiúsculas (inclusive contra tipo inativo); o mesmo nome em outra empresa é aceito", async () => {
    const repeated = await createType("adminX", { name: "VISTORIA CAUTELAR", price: "1.00" });
    expect(repeated.statusCode).toBe(409);
    expect(repeated.json()).toMatchObject({ error: { code: "INSPECTION_TYPE_NAME_TAKEN" } });
    expect(repeated.body).not.toMatch(/23505|inspection_types|duplicate/i);
    expect((await createType("adminX", { name: "antigo INATIVO", price: "1.00" })).statusCode).toBe(409);
    expect(await countByName("X", "Vistoria Cautelar")).toBe(1);

    const otherTenant = await createType("adminY", { name: "Vistoria Cautelar", price: "99.90" });
    expect(otherTenant.statusCode, otherTenant.body).toBe(201);
    expect(await countByName("Y", "Vistoria Cautelar")).toBe(1);
  });

  it("corrida: dois cadastros simultâneos com o mesmo nome → exatamente um 201 e um 409", async () => {
    const [first, second] = await Promise.all([
      createType("adminX", { name: "Corrida", price: "10.00" }),
      createType("adminX", { name: "corrida", price: "20.00" }),
    ]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([201, 409]);
    expect(await countByName("X", "corrida")).toBe(1);
  });

  it("INSPECTOR não cadastra nem edita (403) e nada muda no banco", async () => {
    const created = (await createType("adminX", { name: "Só do administrador", price: "5.00" })).json() as TypeView;
    const denied = await createType("inspectorX", { name: "Do vistoriador", price: "1.00" });
    expect(denied.statusCode).toBe(403);
    expect(await countByName("X", "Do vistoriador")).toBe(0);
    expect((await updateType("inspectorX", created.id, { name: "Alterado" })).statusCode).toBe(403);
    expect(await stored("X", created.id)).toMatchObject({ name: "Só do administrador", price: "5.00", changed: false });
  });

  it("validação: entrada inválida → 400 sem gravar", async () => {
    for (const payload of [{ name: "", price: "1.00" }, { name: "Sem preço" }, { name: "Preço ruim", price: "1,00" }, { name: "Com empresa", price: "1.00", tenantId: tenants.Y }]) {
      const response = await createType("adminX", payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(await countByName("X", "Sem preço")).toBe(0);
    expect(await countByName("Y", "Com empresa")).toBe(0);
  });

  it("edição: nome e preço mudam; ativo, ordem e empresa não; tipo de outra empresa ou inativo → 404 sem alteração", async () => {
    const created = (await createType("adminX", { name: "Transferência", price: "120.00" })).json() as TypeView;
    const renamed = await updateType("adminX", created.id, { name: " Transferência veicular ", price: "135.50" });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toEqual({ id: created.id, name: "Transferência veicular", price: "135.50", sortOrder: 0 });
    expect(await stored("X", created.id)).toMatchObject({ name: "Transferência veicular", price: "135.50", is_active: true, sort_order: 0, changed: true });

    const onlyPrice = await updateType("adminX", created.id, { price: "140.00" });
    expect(onlyPrice.json()).toMatchObject({ name: "Transferência veicular", price: "140.00" });

    const crossTenant = await updateType("adminY", created.id, { name: "Tomado" });
    expect(crossTenant.statusCode).toBe(404);
    expect(crossTenant.json()).toMatchObject({ error: { code: "INSPECTION_TYPE_NOT_FOUND" } });
    expect(await stored("X", created.id)).toMatchObject({ name: "Transferência veicular", price: "140.00" });

    const inactive = await updateType("adminX", inactiveX, { name: "Reativado" });
    expect(inactive.statusCode).toBe(404);
    expect(await stored("X", inactiveX)).toMatchObject({ name: "Antigo inativo", is_active: false, changed: false });
    expect((await updateType("adminX", randomUUID(), { name: "Fantasma" })).statusCode).toBe(404);

    const clash = await updateType("adminX", created.id, { name: "vistoria cautelar" });
    expect(clash.statusCode).toBe(409);
    expect(await stored("X", created.id)).toMatchObject({ name: "Transferência veicular" });
  });

  it("vínculo preservado: a vistoria continua no MESMO tipo depois da edição (detalhe e filtro da listagem)", async () => {
    const type = (await createType("adminX", { name: "Pré-compra", price: "200.00" })).json() as TypeView;
    const draft = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs("inspectorX"), payload: { inspectionTypeId: type.id, clientName: "Cliente Catálogo" } });
    expect(draft.statusCode, draft.body).toBe(201);
    const inspection = draft.json() as { id: string; inspectionTypeId: string; rowVersion: number };

    expect((await updateType("adminX", type.id, { name: "Pré-compra completa", price: "220.00" })).statusCode).toBe(200);

    const detail = await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${inspection.id}`, headers: { cookie: cookies.inspectorX } });
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({ inspectionTypeId: type.id, rowVersion: inspection.rowVersion });
    const filtered = await app.inject({ method: "GET", url: `${INSPECTIONS_URL}?inspectionTypeId=${type.id}`, headers: { cookie: cookies.adminX } });
    expect((filtered.json() as { items: { id: string }[] }).items.map((item) => item.id)).toEqual([inspection.id]);
    // O tipo editado continua selecionável numa vistoria nova.
    const another = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs("adminX"), payload: { inspectionTypeId: type.id } });
    expect(another.statusCode, another.body).toBe(201);
  });
});
