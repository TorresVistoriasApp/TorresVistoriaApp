import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import sharp from "sharp";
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
import { createMemoryPhotoStorage } from "../helpers/memory-photo-storage.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, testClientConfig, testDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";
import { assertSerialHomologation, HOMOLOG_API_POOL_MAX } from "./support/homologation-api.ts";

/**
 * P1.6.7 — fotos da vistoria com o PAPEL REAL DA API, num banco TEMPORÁRIO `torres_insptest_<aleatório>` (nunca
 * torres_dev), criado, migrado e removido aqui. Armazenamento: adaptador em memória no lugar do R2 (sem credencial
 * nem rede). Mesmas duas identidades das homologações anteriores (docs/backend-database-roles.md):
 * - torres_homolog_mfa (TORRES_TEST_DATABASE_URL): cria e remove o banco, aplica as migrations e só confere estado;
 * - torres_homolog_api (TORRES_TEST_API_DATABASE_URL): ÚNICA identidade da API, subida por `prepareApi` (o mesmo
 *   caminho do main.ts), que só aprova o papel de execução restrito.
 *
 * Completa tests/server/photos.integration.test.ts (regras do banco, como dono) provando que as rotas de fotos
 * funcionam com os privilégios concedidos a torres_runtime e nada além, e que nenhuma empresa alcança fotos de outra.
 * Executada só pelo runner aprovado.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const apiResolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_API_DATABASE_URL);
const ADMIN_ROLE = "torres_homolog_mfa";
const API_ROLE = "torres_homolog_api";
const MIN_VALIDITY = "20 minutes";
const PASSWORD = "frase-de-homologacao-fotos-123";
const ORIGIN = "http://127.0.0.1:35997";
const COOKIE = "torres_vistoria_sid";
const TABLE = "vistoria.inspection_photos";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const webp = (shade = "#336699") => sharp({ create: { width: 40, height: 30, channels: 3, background: shade } }).webp().toBuffer();

describe.skipIf(resolution.status === "absent" || apiResolution.status === "absent")("fotos da vistoria com o papel da API (PostgreSQL real)", () => {
  let temp: TemporaryDatabase;
  let owner: pg.Client;
  let app: FastifyInstance;
  let passwordHash: string;
  const storage = createMemoryPhotoStorage();
  const tenants = { X: randomUUID(), Y: randomUUID() };
  const accounts = { adminX: "", inspector1: "", inspector2: "", adminY: "" };
  const cookies = { adminX: "", inspector1: "", inspector2: "", adminY: "" };
  const sessionIds = new Map<string, string>();
  const emailOf = (key: keyof typeof accounts) => `${key.toLowerCase()}@fotos.test`;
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

  const create = async (cookie: string) => (await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload: {} })).json() as { id: string; rowVersion: number };
  const upload = async (cookie: string, id: string, category = "EXT_FRENTE_COMPLETA", data?: Buffer) =>
    app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${id}/photos`, headers: writeAs(cookie), payload: { category, mimeType: "image/webp", data: (data ?? (await webp())).toString("base64") } });
  const list = (cookie: string, id: string) => app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/photos`, headers: { cookie } });
  const content = (cookie: string, id: string, photoId: string) => app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/photos/${photoId}/content`, headers: { cookie } });
  const remove = (cookie: string, id: string, photoId: string) =>
    app.inject({ method: "DELETE", url: `${INSPECTIONS_URL}/${id}/photos/${photoId}`, headers: writeAs(cookie), payload: {} });
  /** Registros, lidos pelo dono do banco no contexto da empresa (a RLS vale também para ele). */
  async function stored(tenant: keyof typeof tenants, where = "TRUE", values: unknown[] = []) {
    await owner.query("BEGIN READ ONLY");
    try {
      await owner.query(SET_TENANT_CONTEXT_SQL, [tenants[tenant]]);
      return (await owner.query(`SELECT * FROM ${TABLE} WHERE ${where} ORDER BY created_at, id`, values)).rows;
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
    // Mesmo caminho do main.ts: só sobe se a verificação do papel de execução aprovar.
    app = await prepareApi(config, {
      buildApp: (options) => buildApp({ ...options, photoStorage: storage, logDestination: { write: () => undefined } }),
      verifyDatabaseRole: verifyRuntimeDatabaseRole,
    });
    if (!app.db) throw new Error("API sem conexão com o banco.");

    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    for (const [label, id] of Object.entries(tenants)) {
      await owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [id, `Empresa Fotos ${label}`]);
    }
    await createAccount("adminX", "X", "SUPER_ADMIN");
    await createAccount("inspector1", "X", "INSPECTOR");
    await createAccount("inspector2", "X", "INSPECTOR");
    await createAccount("adminY", "Y", "SUPER_ADMIN");
    for (const key of Object.keys(cookies) as Array<keyof typeof cookies>) cookies[key] = await login(key);
    console.log("[homologação] fotos: banco temporário e API com o papel restrito prontos");
  }, 300_000);

  afterAll(async () => {
    const steps: Array<() => Promise<unknown>> = [async () => app?.close(), async () => owner?.end(), async () => temp?.drop()];
    const failures: unknown[] = [];
    for (const step of steps) await step().catch((error: unknown) => failures.push(error));
    if (failures.length) throw failures[0];
  }, 120_000);

  it("a API usa só o papel restrito: identidade, verificação aprovada e privilégios mínimos na tabela de fotos", async () => {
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

  it("enviar, listar, ler e excluir pela API: registro com a empresa e a conta da sessão, arquivo idêntico e removido", async () => {
    const { id } = await create(cookies.inspector1);
    const data = await webp();
    const created = await upload(cookies.inspector1, id, "EXT_FRENTE_COMPLETA", data);
    expect(created.statusCode).toBe(201);
    const photo = created.json();
    const [row] = await stored("X", "inspection_id = $1", [id]);
    expect(row).toMatchObject({ tenant_id: tenants.X, created_by_account_id: accounts.inspector1, object_key: `tenants/${tenants.X}/inspections/${id}/photos/${photo.id}` });
    expect(row.stored_at).not.toBeNull();
    expect(storage.objects.get(row.object_key)!.body.equals(data)).toBe(true);
    expect((await list(cookies.inspector1, id)).json().photos.map((entry: { id: string }) => entry.id)).toEqual([photo.id]);
    const read = await content(cookies.inspector1, id, photo.id);
    expect(read.statusCode).toBe(200);
    expect(read.rawPayload.equals(data)).toBe(true);
    expect((await remove(cookies.inspector1, id, photo.id)).statusCode).toBe(204);
    const [after] = await stored("X", "inspection_id = $1", [id]);
    expect(after.deleted_by_account_id).toBe(accounts.inspector1);
    expect(after.purged_at).not.toBeNull();
    expect(storage.objects.has(row.object_key)).toBe(false);
    console.log("[homologação] fotos: envio, leitura e exclusão com o papel da API");
  });

  it("isolamento e papéis pela API: outra empresa e outro responsável → 404 em tudo; SUPER_ADMIN responde a do vistoriador", async () => {
    const { id } = await create(cookies.inspector1);
    const photo = (await upload(cookies.inspector1, id)).json();
    const { id: ofY } = await create(cookies.adminY);
    for (const cookie of [cookies.adminY, cookies.inspector2]) {
      expect((await list(cookie, id)).statusCode).toBe(404);
      expect((await content(cookie, id, photo.id)).statusCode).toBe(404);
      expect((await remove(cookie, id, photo.id)).statusCode).toBe(404);
      expect((await upload(cookie, id, "EXT_LATERAL_ESQ")).statusCode).toBe(404);
    }
    // O id da foto de X na vistoria de Y: também 404 (a foto só existe na vistoria e empresa dela).
    expect((await content(cookies.adminY, ofY, photo.id)).statusCode).toBe(404);
    expect((await remove(cookies.adminY, ofY, photo.id)).statusCode).toBe(404);
    expect((await stored("X", "id = $1", [photo.id]))[0]).toMatchObject({ deleted_at: null });
    expect(await stored("Y", "id = $1", [photo.id])).toEqual([]);
    expect((await content(cookies.adminX, id, photo.id)).statusCode).toBe(200);
  });

  it("RLS e privilégios no papel da API: sem contexto nada; com contexto só a empresa; sem DELETE nem TRUNCATE", async () => {
    const { id: ofX } = await create(cookies.adminX);
    const { id: ofY } = await create(cookies.adminY);
    const photoX = (await upload(cookies.adminX, ofX)).json();
    const photoY = (await upload(cookies.adminY, ofY)).json();
    const db = app.db!;
    expect((await db.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${TABLE}`)).rows[0]!.n).toBe(0);
    const seen = await db.transaction(async (tx) => {
      await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.X]);
      const rows = (await tx.query<{ tenant_id: string; id: string }>(`SELECT tenant_id, id FROM ${TABLE}`)).rows;
      const touched = await tx.query(`UPDATE ${TABLE} SET purged_at = now() WHERE id = $1`, [photoY.id]);
      return { tenants: new Set(rows.map((row) => row.tenant_id)), ids: rows.map((row) => row.id), touched: touched.rowCount };
    });
    expect(seen.tenants).toEqual(new Set([tenants.X]));
    expect(seen.ids).toContain(photoX.id);
    expect(seen.ids).not.toContain(photoY.id);
    expect(seen.touched).toBe(0);
    for (const statement of [`DELETE FROM ${TABLE} WHERE id = $1`, `TRUNCATE ${TABLE}`]) {
      const outcome = await db
        .transaction(async (tx) => {
          await tx.query(SET_TENANT_CONTEXT_SQL, [tenants.X]);
          await tx.query(statement, statement.includes("$1") ? [photoX.id] : []);
          return "executou";
        })
        .catch((error: { code?: string }) => error.code);
      expect(outcome, statement).toBe("PG_42501");
    }
    expect((await stored("Y", "id = $1", [photoY.id]))[0]).toMatchObject({ purged_at: null, deleted_at: null });
    console.log("[homologação] fotos: isolamento e privilégios do papel da API conferidos");
  });

  it("falhas do armazenamento com o papel da API: sem órfãos; todo arquivo tem registro; sobras na fila de limpeza", async () => {
    const { id } = await create(cookies.inspector1);
    storage.failNext("put", "unavailable");
    expect((await upload(cookies.inspector1, id)).statusCode).toBe(503);
    const photo = (await upload(cookies.inspector1, id)).json();
    storage.failNext("get", "corrupt");
    expect((await content(cookies.inspector1, id, photo.id)).statusCode).toBe(503);
    storage.failNext("delete", "unavailable");
    expect((await remove(cookies.inspector1, id, photo.id)).statusCode).toBe(204);
    const rows = await stored("X", "inspection_id = $1", [id]);
    expect(rows.map((row) => [row.stored_at !== null, row.deleted_at !== null, row.purged_at !== null])).toEqual([
      [false, true, true],
      [true, true, false],
    ]);
    const registered = new Set([...(await stored("X", "purged_at IS NULL")), ...(await stored("Y", "purged_at IS NULL"))].map((row) => row.object_key as string));
    for (const key of storage.objects.keys()) expect(registered.has(key), key).toBe(true);
    console.log("[homologação] fotos: consistência entre registros e arquivos conferida");
  });
});
