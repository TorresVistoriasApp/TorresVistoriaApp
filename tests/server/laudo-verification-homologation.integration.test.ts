import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { verifyRuntimeDatabaseRole } from "../../server/src/infra/database/runtime-role-guard.ts";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { VERIFY_LAUDO_CODE_SQL } from "../../server/src/modules/laudo-verification/laudo-verification-repository.ts";
import { PUBLIC_LAUDO_VERIFICATION_URL } from "../../server/src/modules/laudo-verification/laudo-verification.routes.ts";
import { buildVerificationCode, formatLaudoNumber, laudoObjectKey } from "../../server/src/modules/vistoria/laudos/laudo-requirements.ts";
import { prepareApi } from "../../server/src/startup.ts";
import { createMemoryPhotoStorage } from "../helpers/memory-photo-storage.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, testClientConfig, testDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";
import { assertSerialHomologation, HOMOLOG_API_POOL_MAX } from "./support/homologation-api.ts";

/**
 * P1.7.4 — validação pública do laudo com o PAPEL REAL DA API, num banco TEMPORÁRIO `torres_insptest_<aleatório>`
 * (nunca torres_dev), criado, migrado e removido aqui. As mesmas duas identidades das homologações anteriores
 * (docs/backend-database-roles.md):
 * - torres_homolog_mfa (TORRES_TEST_DATABASE_URL): cria e remove o banco, aplica as migrations (inclusive o Down/Up
 *   da migration desta etapa), cria empresas, contas e as fixtures de laudo, e só confere estado;
 * - torres_homolog_api (TORRES_TEST_API_DATABASE_URL): ÚNICA identidade da API, subida por `prepareApi` (o mesmo
 *   caminho do main.ts). A rota pública é chamada sem cookie; as consultas diretas provam o que esse papel enxerga.
 *
 * Pré-requisito manual (docs/backend-database-roles.md): grupo torres_laudo_verifier (NOLOGIN, sem atributos, sem
 * pertencimento) e SET de torres_homolog_mfa para ele. Faltando, a suíte aborta ANTES de criar o banco.
 *
 * Fixture do laudo: a emissão real (PDF, fotos, avaliação) está provada em laudos.integration.test.ts. Aqui o dono do
 * banco TEMPORÁRIO grava o laudo com o gatilho de emissão LIGADO (a vistoria ainda é rascunho) e conclui a vistoria com
 * o gatilho de UPDATE desligado só dentro da transação (o CHECK de completude continua valendo). O PDF fica no
 * armazenamento em memória (sem R2), com SHA-256 e tamanho gravados no registro.
 *
 * Executada só pelo runner aprovado.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const ADMIN_ROLE = "torres_homolog_mfa";
const API_ROLE = "torres_homolog_api";
const VERIFIER = "torres_laudo_verifier";
const MIGRATION = "create-vistoria-laudo-verification";
const FUNCTION = "vistoria.verify_laudo_code(text)";
const MIN_VALIDITY = "20 minutes";
const PASSWORD = "frase-de-homologacao-validacao-123";
const ORIGIN = "http://127.0.0.1:35998";
const COOKIE = "torres_vistoria_sid";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const PUBLIC_FIELDS = ["companyName", "inspectionDate", "integrity", "issuedAt", "laudoNumber", "valid"];
const FUNCTION_COLUMNS = ["laudo_number", "issued_at", "company_name", "inspection_date", "object_key", "size_bytes", "sha256"];

type Tenant = "X" | "Y";
interface Fixture {
  tenant: Tenant;
  inspectionId: string;
  number: number;
  laudoId: string;
  code: string;
  laudoNumber: string;
  key: string;
  pdf: Buffer;
  clientName: string;
  plate: string;
  chassis: string;
}

describe.skipIf(resolution.status === "absent" || apiResolution.status === "absent")("validação pública do laudo com o papel da API (PostgreSQL real)", () => {
  let temp: TemporaryDatabase;
  let owner: pg.Client;
  let apiSql: pg.Client;
  let app: FastifyInstance;
  let subset: MigrationSubset;
  let migrationConfig: DatabaseConfig;
  const storage = createMemoryPhotoStorage();
  const tenants: Record<Tenant, string> = { X: randomUUID(), Y: randomUUID() };
  const types: Record<Tenant, string> = { X: randomUUID(), Y: randomUUID() };
  const admins: Record<Tenant, { id: string; email: string; cookie: string }> = {
    X: { id: "", email: "admin-x@validacao.test", cookie: "" },
    Y: { id: "", email: "admin-y@validacao.test", cookie: "" },
  };
  const sessionIds = new Map<string, string>();
  const fixtures: Record<"x" | "y" | "deleted", Fixture> = {} as never;

  const verify = (code: string) => app.inject({ method: "GET", url: PUBLIC_LAUDO_VERIFICATION_URL.replace(":code", encodeURIComponent(code)) });

  /** Transação do dono no contexto da empresa (a RLS vale também para ele); qualquer erro desfaz tudo. */
  async function asOwner<T>(tenant: Tenant, work: () => Promise<T>): Promise<T> {
    await owner.query("BEGIN");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      const result = await work();
      await owner.query("COMMIT");
      return result;
    } catch (error) {
      await owner.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }

  async function login(tenant: Tenant): Promise<string> {
    const response = await app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email: admins[tenant].email, password: PASSWORD } });
    expect(response.statusCode, tenant).toBe(200);
    const cookie = `${COOKIE}=${response.cookies.find((entry) => entry.name === COOKIE)!.value}`;
    const identity = await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } });
    sessionIds.set(cookie, identity.json().session.id);
    return cookie;
  }

  /**
   * Vistoria completa pela API, laudo gravado pelo dono (rascunho) e PDF no armazenamento. `complete`: conclusão pelo
   * dono (o normal). Sem ela, fica o rascunho com laudo, só para provar o filtro defensivo da vistoria excluída (o
   * CHECK inspections_delete_check proíbe excluir concluída).
   */
  async function emit(tenant: Tenant, label: string, fields: { plate: string; chassis: string }, complete = true): Promise<Fixture> {
    const cookie = admins[tenant].cookie;
    const sensitive = { clientName: `Cliente Sigiloso ${label}`, ...fields };
    const created = await app.inject({
      method: "POST",
      url: INSPECTIONS_URL,
      headers: { ...write, cookie, "x-torres-session": sessionIds.get(cookie)! },
      payload: {
        inspectionTypeId: types[tenant],
        inspectionDate: "2026-12-18",
        brand: "Fiat",
        model: "Argo",
        situation: "PARTICULAR",
        ...sensitive,
      },
    });
    expect(created.statusCode, created.body).toBe(201);
    const inspection = created.json() as { id: string; number: number };
    const laudoId = randomUUID();
    const code = buildVerificationCode();
    const laudoNumber = formatLaudoNumber(inspection.number, new Date());
    const key = laudoObjectKey(tenants[tenant], inspection.id, laudoId);
    const pdf = Buffer.from(`%PDF-1.7\nlaudo ${label} ${randomUUID()}\n%%EOF`);
    await storage.put(key, pdf, "application/pdf", createHash("sha256").update(pdf).digest("hex"));
    await asOwner(tenant, async () => {
      await owner.query(
        `INSERT INTO vistoria.inspection_laudos (tenant_id, id, inspection_id, laudo_number, verification_code, content_digest, object_key, size_bytes, sha256, issued_by_account_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [tenants[tenant], laudoId, inspection.id, laudoNumber, code, "a".repeat(64), key, pdf.length, createHash("sha256").update(pdf).digest("hex"), admins[tenant].id],
      );
      if (!complete) return;
      await owner.query("ALTER TABLE vistoria.inspections DISABLE TRIGGER inspections_before_update");
      const updated = await owner.query("UPDATE vistoria.inspections SET status = 'COMPLETED' WHERE tenant_id = $1 AND id = $2 AND status = 'DRAFT'", [tenants[tenant], inspection.id]);
      await owner.query("ALTER TABLE vistoria.inspections ENABLE TRIGGER inspections_before_update");
      expect(updated.rowCount).toBe(1);
    });
    return { tenant, inspectionId: inspection.id, number: inspection.number, laudoId, code, laudoNumber, key, pdf, ...sensitive };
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
      const verifier = (
        await check.query<{ ok: boolean; set: boolean; api_member: boolean }>(
          `SELECT NOT (r.rolcanlogin OR r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication)
                  AND NOT EXISTS (SELECT 1 FROM pg_auth_members m WHERE m.member = r.oid) AS ok,
                  pg_has_role($2, r.oid, 'SET') AS set,
                  pg_has_role($3, r.oid, 'MEMBER') AS api_member
             FROM pg_roles r WHERE r.rolname = $1`,
          [VERIFIER, ADMIN_ROLE, API_ROLE],
        )
      ).rows[0];
      if (!verifier) throw new Error(`Grupo ${VERIFIER} ausente (provisionamento manual): abortado antes de criar o banco.`);
      if (!verifier.ok) throw new Error(`Grupo ${VERIFIER} com login, atributos ou pertencimento: abortado.`);
      if (!verifier.set) throw new Error(`${ADMIN_ROLE} sem SET para ${VERIFIER} (provisionamento manual): abortado.`);
      if (verifier.api_member) throw new Error(`${API_ROLE} não pode ser membro de ${VERIFIER}: abortado.`);
    } finally {
      await check.end();
    }

    subset = await migrationsUpTo(MIGRATION);
    temp = await createTemporaryDatabase(admin, "insp");
    owner = new pg.Client(temp.clientConfig);
    await owner.connect();
    const dbOwner = await owner.query<{ owner: string }>("SELECT pg_get_userbyid(datdba)::text AS owner FROM pg_database WHERE datname = current_database()");
    if (dbOwner.rows[0]!.owner !== ADMIN_ROLE) throw new Error("O banco temporário não pertence ao papel administrativo: abortado.");
    migrationConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    await runMigrations({ config: migrationConfig, direction: "up", logger: silent, dir: subset.dir });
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
      buildApp: (options) => buildApp({ ...options, photoStorage: storage, logDestination: { write: () => undefined } }),
      verifyDatabaseRole: verifyRuntimeDatabaseRole,
    });
    if (!app.db) throw new Error("API sem conexão com o banco.");
    apiSql = new pg.Client(testClientConfig(api, temp.name));
    await apiSql.connect();

    const passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', 'Vistorias Alfa Homologação')", [tenants.X]);
    await owner.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, 'active')", [tenants.Y]); // sem nome de exibição
    for (const tenant of ["X", "Y"] as const) {
      await asOwner(tenant, async () => {
        await owner.query("INSERT INTO vistoria.inspection_types (id, tenant_id, name, price, is_active) VALUES ($1, $2, 'Cautelar', 100, true)", [types[tenant], tenants[tenant]]);
      });
      const id = randomUUID();
      await owner.query("INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at) VALUES ($1, $2, $3, 'argon2id', now())", [
        id,
        admins[tenant].email,
        passwordHash,
      ]);
      await owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, 'SUPER_ADMIN', 'active')", [id, tenants[tenant]]);
      admins[tenant].id = id;
      admins[tenant].cookie = await login(tenant);
    }
    fixtures.x = await emit("X", "Xis", { plate: "ABC1D23", chassis: "9BWZZZ377VT004251" });
    fixtures.y = await emit("Y", "Ypsilon", { plate: "DEF2G34", chassis: "9BWZZZ377VT004252" });
    fixtures.deleted = await emit("X", "Excluida", { plate: "HIJ3K45", chassis: "9BWZZZ377VT004253" }, false);
    console.log("[homologação] validação pública: banco temporário, API com o papel restrito e laudos prontos");
  }, 300_000);

  afterAll(async () => {
    const steps: Array<() => Promise<unknown>> = [
      async () => app?.close(),
      async () => apiSql?.end(),
      async () => owner?.end(),
      async () => temp?.drop(),
      async () => subset?.remove(),
    ];
    const failures: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => failures.push(error));
    if (failures.length) throw failures[0];
  }, 120_000);

  // ---------------------------------------------------------------------------
  // Banco: função, dono, privilégios e RLS
  // ---------------------------------------------------------------------------

  it("a API usa só o papel restrito, aprovado pela verificação de execução (o dono da função não é ela)", async () => {
    const identity = await app.db!.query<{ session_user: string; current_user: string }>("SELECT session_user::text, current_user::text");
    expect(identity.rows[0]).toEqual({ session_user: API_ROLE, current_user: API_ROLE });
    expect(await verifyRuntimeDatabaseRole(app.db!)).toEqual({ ok: true });
  });

  it("função: SECURITY DEFINER do grupo dedicado, search_path fixo, só leitura, EXECUTE só para torres_runtime", async () => {
    const fn = (
      await owner.query<{ definer: boolean; owner: string; config: string[]; volatile: string; strict: boolean; acl: string[]; language: string }>(
        `SELECT p.prosecdef AS definer, pg_get_userbyid(p.proowner)::text AS owner, p.proconfig AS config, p.provolatile AS volatile,
                p.proisstrict AS strict, p.proacl::text[] AS acl, l.lanname::text AS language
           FROM pg_proc p JOIN pg_language l ON l.oid = p.prolang WHERE p.oid = $1::regprocedure`,
        [FUNCTION],
      )
    ).rows[0]!;
    expect(fn).toEqual({
      definer: true,
      owner: VERIFIER,
      config: ["search_path=pg_catalog, pg_temp"],
      volatile: "s",
      strict: true,
      acl: [`${VERIFIER}=X/${VERIFIER}`, `torres_runtime=X/${VERIFIER}`],
      language: "sql",
    });
    const can = async (role: string) =>
      (await owner.query<{ ok: boolean }>("SELECT has_function_privilege($1, $2::regprocedure, 'EXECUTE') AS ok", [role, FUNCTION])).rows[0]!.ok;
    expect(await can("torres_runtime")).toBe(true);
    expect(await can(API_ROLE)).toBe(true); // por herança de torres_runtime
    expect(await can(ADMIN_ROLE)).toBe(false); // dono do banco, sem EXECUTE (PUBLIC revogado)
    expect(await can("torres_maintenance")).toBe(false);
    await expect(owner.query("SELECT * FROM vistoria.verify_laudo_code($1)", [fixtures.x.code])).rejects.toMatchObject({ code: "42501" });
  });

  it("grupo dono: NOLOGIN, sem atributos, dono só da função, sem CREATE no esquema e só com as colunas previstas", async () => {
    const owned = await owner.query<{ object: string }>(
      `SELECT 'function:' || p.oid::regprocedure::text AS object FROM pg_proc p WHERE pg_get_userbyid(p.proowner) = $1
       UNION ALL SELECT 'relation:' || c.oid::regclass::text FROM pg_class c WHERE pg_get_userbyid(c.relowner) = $1
       UNION ALL SELECT 'schema:' || n.nspname FROM pg_namespace n WHERE pg_get_userbyid(n.nspowner) = $1
       UNION ALL SELECT 'type:' || t.oid::regtype::text FROM pg_type t WHERE pg_get_userbyid(t.typowner) = $1 AND t.typrelid = 0`,
      [VERIFIER],
    );
    expect(owned.rows.map((row) => row.object)).toEqual([`function:${FUNCTION}`]);
    const privilege = async (expression: string) => (await owner.query<{ ok: boolean }>(`SELECT ${expression} AS ok`)).rows[0]!.ok;
    expect(await privilege(`has_schema_privilege('${VERIFIER}', 'vistoria', 'CREATE')`)).toBe(false);
    expect(await privilege(`has_schema_privilege('${VERIFIER}', 'vistoria', 'USAGE')`)).toBe(true);
    for (const table of ["vistoria.inspection_laudos", "vistoria.inspections", "tenancy.tenants"]) {
      for (const kind of ["SELECT", "INSERT", "UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect(await privilege(`has_table_privilege('${VERIFIER}', '${table}', '${kind}')`), `${table} ${kind}`).toBe(false);
      }
    }
    const allowed: Record<string, string[]> = {
      "vistoria.inspection_laudos": ["tenant_id", "inspection_id", "laudo_number", "verification_code", "object_key", "size_bytes", "sha256", "issued_at"],
      "vistoria.inspections": ["tenant_id", "id", "inspection_date", "deleted_at"],
      "tenancy.tenants": ["id", "display_name"],
    };
    for (const [table, columns] of Object.entries(allowed)) {
      const all = (
        await owner.query<{ column: string; ok: boolean }>(
          `SELECT a.attname::text AS column, has_column_privilege($2, $1::regclass, a.attname, 'SELECT') AS ok
             FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`,
          [table, VERIFIER],
        )
      ).rows;
      expect(all.filter((row) => row.ok).map((row) => row.column).sort(), table).toEqual([...columns].sort());
    }
    // Sem nada em contas, sessões, fotos, checklist, avaliação ou eventos.
    for (const table of ["iam.accounts", "iam.sessions", "iam.memberships", "vistoria.inspection_photos", "vistoria.inspection_checklist_items", "vistoria.inspection_assessments", "vistoria.inspection_events"]) {
      const columns = await owner.query<{ n: number }>(
        "SELECT count(*)::int AS n FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND has_column_privilege($2, $1::regclass, a.attname, 'SELECT')",
        [table, VERIFIER],
      );
      expect(columns.rows[0]!.n, table).toBe(0);
    }
  });

  it("RLS preservada: políticas por empresa intactas, as do grupo só de leitura e só para ele; FORCE ligado", async () => {
    const policies = await owner.query<{ table: string; name: string; cmd: string; roles: string[] }>(
      `SELECT tablename::text AS table, policyname::text AS name, cmd::text AS cmd, roles::text[] AS roles FROM pg_policies
        WHERE schemaname = 'vistoria' AND tablename IN ('inspection_laudos', 'inspections') ORDER BY 1, 2`,
    );
    expect(policies.rows).toEqual([
      { table: "inspection_laudos", name: "inspection_laudos_tenant_insert", cmd: "INSERT", roles: ["public"] },
      { table: "inspection_laudos", name: "inspection_laudos_tenant_select", cmd: "SELECT", roles: ["public"] },
      { table: "inspection_laudos", name: "inspection_laudos_verifier_select", cmd: "SELECT", roles: [VERIFIER] },
      { table: "inspections", name: "inspections_tenant_insert", cmd: "INSERT", roles: ["public"] },
      { table: "inspections", name: "inspections_tenant_select", cmd: "SELECT", roles: ["public"] },
      { table: "inspections", name: "inspections_tenant_update", cmd: "UPDATE", roles: ["public"] },
      { table: "inspections", name: "inspections_verifier_select", cmd: "SELECT", roles: [VERIFIER] },
    ]);
    const force = await owner.query<{ ok: boolean }>(
      "SELECT bool_and(relrowsecurity AND relforcerowsecurity) AS ok FROM pg_class WHERE oid IN ('vistoria.inspection_laudos'::regclass, 'vistoria.inspections'::regclass)",
    );
    expect(force.rows[0]!.ok).toBe(true);
  });

  it("papel da API fora da função: sem contexto não vê laudo nenhum; com contexto, só os da própria empresa; não assume o grupo", async () => {
    const count = async (sql: string) => (await apiSql.query<{ n: number }>(sql)).rows[0]!.n;
    expect(await count("SELECT count(*)::int AS n FROM vistoria.inspection_laudos")).toBe(0);
    expect(await count("SELECT count(*)::int AS n FROM vistoria.inspections")).toBe(0);
    await apiSql.query("BEGIN");
    try {
      await apiSql.query(SET_TENANT_CONTEXT_SQL, [tenants.Y]);
      const codes = (await apiSql.query<{ code: string }>("SELECT verification_code AS code FROM vistoria.inspection_laudos")).rows.map((row) => row.code);
      expect(codes).toEqual([fixtures.y.code]);
    } finally {
      await apiSql.query("ROLLBACK");
    }
    await expect(apiSql.query(`SET ROLE ${VERIFIER}`)).rejects.toMatchObject({ code: "42501" });
  });

  it("função pelo papel da API: igualdade exata, entre empresas, só as sete colunas; nada para variações, padrões ou NULL", async () => {
    const lookup = async (code: unknown) => apiSql.query("SELECT * FROM vistoria.verify_laudo_code($1)", [code]);
    const x = await lookup(fixtures.x.code);
    const y = await lookup(fixtures.y.code);
    expect(x.fields.map((field) => field.name)).toEqual(FUNCTION_COLUMNS);
    expect(x.rows).toHaveLength(1);
    expect(y.rows).toHaveLength(1);
    expect(x.rows[0]).toMatchObject({ laudo_number: fixtures.x.laudoNumber, company_name: "Vistorias Alfa Homologação", object_key: fixtures.x.key });
    expect(y.rows[0]).toMatchObject({ laudo_number: fixtures.y.laudoNumber, company_name: null });
    for (const variation of [fixtures.x.code.toLowerCase(), `${fixtures.x.code} `, fixtures.x.code.slice(0, 12), "%", "TV-%", `${fixtures.x.code.slice(0, 16)}_`, null, ""]) {
      expect((await lookup(variation)).rows, String(variation)).toEqual([]);
    }
    // A consulta exata da API (mesmo texto do repositório).
    const repository = await apiSql.query(VERIFY_LAUDO_CODE_SQL, [fixtures.y.code]);
    expect(repository.rows[0]).toMatchObject({ inspection_date: "2026-12-18" });
  });

  // ---------------------------------------------------------------------------
  // Rota pública pela API real
  // ---------------------------------------------------------------------------

  it("rota pública, sem cookie: laudo de cada empresa com integridade OK e só os campos de identificação", async () => {
    for (const fixture of [fixtures.x, fixtures.y]) {
      const response = await verify(fixture.code);
      expect(response.statusCode).toBe(200);
      expect(response.headers["cache-control"]).toBe("private, no-store");
      expect(response.headers["set-cookie"]).toBeUndefined();
      const body = response.json() as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(PUBLIC_FIELDS);
      expect(body).toMatchObject({
        valid: true,
        laudoNumber: fixture.laudoNumber,
        inspectionDate: "2026-12-18",
        companyName: fixture.tenant === "X" ? "Vistorias Alfa Homologação" : null,
        integrity: "OK",
      });
      for (const secret of [fixture.clientName, fixture.plate, fixture.chassis, fixture.key, fixture.inspectionId, fixture.laudoId, tenants[fixture.tenant], admins[fixture.tenant].id, createHash("sha256").update(fixture.pdf).digest("hex")]) {
        expect(response.body, secret).not.toContain(secret);
      }
    }
  });

  it("código inválido e inexistente: a mesma resposta; laudo de vistoria excluída também não é encontrado", async () => {
    // Antes da exclusão, o laudo do rascunho é encontrado (prova de que quem esconde é o filtro deleted_at).
    expect((await verify(fixtures.deleted.code)).json()).toMatchObject({ valid: true, laudoNumber: fixtures.deleted.laudoNumber });
    await asOwner("X", async () => {
      await owner.query("ALTER TABLE vistoria.inspections DISABLE TRIGGER inspections_before_update");
      await owner.query("UPDATE vistoria.inspections SET deleted_at = now(), deleted_by_account_id = $3 WHERE tenant_id = $1 AND id = $2", [
        tenants.X,
        fixtures.deleted.inspectionId,
        admins.X.id,
      ]);
      await owner.query("ALTER TABLE vistoria.inspections ENABLE TRIGGER inspections_before_update");
    });
    const bodies = [];
    for (const code of ["TV-AAAA-BBBB-CCCC", fixtures.x.code.toLowerCase(), "abc", fixtures.deleted.code]) {
      const response = await verify(code);
      bodies.push(JSON.stringify([response.statusCode, response.headers["cache-control"], response.body]));
    }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual([200, "private, no-store", JSON.stringify({ valid: false })]);
  });

  it("laudo de vistoria arquivada (pela API, COMPLETED → ARCHIVED) continua válido e íntegro", async () => {
    const cookie = admins.Y.cookie;
    const detail = await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${fixtures.y.inspectionId}`, headers: { cookie } });
    expect(detail.statusCode, detail.body).toBe(200);
    const archived = await app.inject({
      method: "POST",
      url: `${INSPECTIONS_URL}/${fixtures.y.inspectionId}/archive`,
      headers: { ...write, cookie, "x-torres-session": sessionIds.get(cookie)! },
      payload: { rowVersion: (detail.json() as { rowVersion: number }).rowVersion },
    });
    expect(archived.statusCode, archived.body).toBe(200);
    expect(archived.json()).toMatchObject({ status: "ARCHIVED" });
    expect((await verify(fixtures.y.code)).json()).toMatchObject({ valid: true, laudoNumber: fixtures.y.laudoNumber, integrity: "OK" });
  });

  it("integridade: FALHA com o PDF substituído (mesmo tamanho ou não); INDISPONIVEL sem o objeto ou com o armazenamento fora do ar", async () => {
    const original = storage.objects.get(fixtures.x.key)!;
    try {
      const tampered = Buffer.from(original.body);
      tampered[tampered.length - 2] = tampered[tampered.length - 2]! ^ 0x01;
      storage.objects.set(fixtures.x.key, { ...original, body: tampered });
      expect((await verify(fixtures.x.code)).json()).toMatchObject({ valid: true, integrity: "FALHA" });
      storage.objects.set(fixtures.x.key, { ...original, body: Buffer.concat([original.body, Buffer.from("x")]) });
      expect((await verify(fixtures.x.code)).json()).toMatchObject({ valid: true, integrity: "FALHA" });
      storage.objects.delete(fixtures.x.key);
      expect((await verify(fixtures.x.code)).json()).toMatchObject({ valid: true, integrity: "INDISPONIVEL" });
    } finally {
      storage.objects.set(fixtures.x.key, original);
    }
    storage.failNext("get", "unavailable");
    expect((await verify(fixtures.x.code)).json()).toMatchObject({ valid: true, integrity: "INDISPONIVEL" });
    expect((await verify(fixtures.x.code)).json()).toMatchObject({ valid: true, integrity: "OK" });
    // O banco nunca é alterado pela validação.
    const stored = await asOwner("X", async () =>
      (await owner.query<{ size: number; sha: string }>("SELECT size_bytes AS size, sha256 AS sha FROM vistoria.inspection_laudos WHERE tenant_id = $1 AND id = $2", [tenants.X, fixtures.x.laudoId])).rows[0],
    );
    expect(stored).toEqual({ size: fixtures.x.pdf.length, sha: createHash("sha256").update(fixtures.x.pdf).digest("hex") });
  });

  it("querystring extra: 400 sem consultar; empresa nunca é entrada", async () => {
    for (const query of [`tenantId=${tenants.Y}`, "x=1"]) {
      const response = await app.inject({ method: "GET", url: `${PUBLIC_LAUDO_VERIFICATION_URL.replace(":code", fixtures.x.code)}?${query}` });
      expect(response.statusCode, query).toBe(400);
      expect(response.body).not.toContain(fixtures.x.laudoNumber);
    }
  });

  // ---------------------------------------------------------------------------
  // Down / Up da migration
  // ---------------------------------------------------------------------------

  it("Down remove função, políticas e privilégios do grupo sem tocar em dados, RLS ou no papel; Up restaura tudo", async () => {
    const laudoCount = async () => asOwner("X", async () => (await owner.query<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspection_laudos")).rows[0]!.n);
    const before = await laudoCount();
    await runMigrations({ config: migrationConfig, direction: "down", count: 1, logger: silent, dir: subset.dir });

    const fn = await owner.query("SELECT 1 FROM pg_proc WHERE proname = 'verify_laudo_code'");
    expect(fn.rowCount).toBe(0);
    const policies = await owner.query("SELECT policyname FROM pg_policies WHERE policyname IN ('inspection_laudos_verifier_select', 'inspections_verifier_select')");
    expect(policies.rowCount).toBe(0);
    const verifierPrivileges = await owner.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM information_schema.column_privileges WHERE grantee = $1`,
      [VERIFIER],
    );
    expect(verifierPrivileges.rows[0]!.n).toBe(0);
    for (const schema of ["vistoria", "tenancy"]) {
      expect((await owner.query<{ ok: boolean }>("SELECT has_schema_privilege($1, $2, 'USAGE') AS ok", [VERIFIER, schema])).rows[0]!.ok, schema).toBe(false);
    }
    expect((await owner.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [VERIFIER])).rowCount).toBe(1);
    expect(await laudoCount()).toBe(before);
    expect(await verifyRuntimeDatabaseRole(app.db!)).toEqual({ ok: true });
    // Sem a função, a rota pública falha fechada (erro genérico), sem dados.
    const broken = await verify(fixtures.x.code);
    expect(broken.statusCode).toBe(500);
    expect(broken.body).not.toContain(fixtures.x.laudoNumber);

    await runMigrations({ config: migrationConfig, direction: "up", logger: silent, dir: subset.dir });
    const owner2 = await owner.query<{ owner: string; definer: boolean }>(
      "SELECT pg_get_userbyid(proowner)::text AS owner, prosecdef AS definer FROM pg_proc WHERE oid = $1::regprocedure",
      [FUNCTION],
    );
    expect(owner2.rows[0]).toEqual({ owner: VERIFIER, definer: true });
    expect((await owner.query<{ ok: boolean }>(`SELECT has_schema_privilege('${VERIFIER}', 'vistoria', 'CREATE') AS ok`)).rows[0]!.ok).toBe(false);
    expect((await verify(fixtures.x.code)).json()).toMatchObject({ valid: true, integrity: "OK" });
    expect(await verifyRuntimeDatabaseRole(app.db!)).toEqual({ ok: true });
  });
});
