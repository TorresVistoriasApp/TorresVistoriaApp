import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs } from "../../server/scripts/seed-dev-account-core.ts";
import { createMemoryPhotoStorage } from "../helpers/memory-photo-storage.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.6.7 — fotos da vistoria no PostgreSQL REAL, só em banco TEMPORÁRIO `torres_insptest_<aleatório>` (nunca
 * torres_dev), removido ao final. O armazenamento é o adaptador em memória (sem R2, sem credenciais).
 *
 * Empresa A: SUPER_ADMIN + dois INSPECTOR; empresa B: SUPER_ADMIN. Aplicação real (`buildApp` + `inject`, login real)
 * para as rotas; conexão administrativa separada só para conferir o banco: RLS ENABLE + FORCE, gatilho do ciclo de
 * vida (só para frente, só rascunho, identidade imutável), CHECK da chave do objeto, FKs compostas, sem exclusão
 * física, e a consistência entre registros e arquivos. Pré-condição: o papel de teste não é superusuário nem BYPASSRLS.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtZm90b3MtcDE2Ny0xMjM0NTY3OA";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Fotos-Ficticia-123";
const TABLE = "vistoria.inspection_photos";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const sink = { write: () => undefined };
const webp = (shade = "#336699") => sharp({ create: { width: 40, height: 30, channels: 3, background: shade } }).webp().toBuffer();

describe.skipIf(resolution.status === "absent")("fotos da vistoria no PostgreSQL (integração, banco temporário)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;
  let passwordHash: string;
  const storage = createMemoryPhotoStorage();
  const tag = Date.now();
  const ids = { tenantA: "", tenantB: "", adminA: "", inspector1: "", inspector2: "", adminB: "" };
  const emails = {
    adminA: `ft-admin-a-${tag}@exemplo.test`,
    inspector1: `ft-1-${tag}@exemplo.test`,
    inspector2: `ft-2-${tag}@exemplo.test`,
    adminB: `ft-admin-b-${tag}@exemplo.test`,
  };
  const cookies: Record<keyof typeof emails, string> = { adminA: "", inspector1: "", inspector2: "", adminB: "" };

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
  /** SQLSTATE da instrução, executada no contexto da empresa (desfeita se falhar). */
  const sqlState = (tenantId: string, text: string, values: unknown[] = []) =>
    asTenant(tenantId, () => admin.query(text, values)).then(
      () => "ok",
      (error: { code?: string }) => error.code ?? "?",
    );

  async function addMember(email: string, tenantId: string, role: "SUPER_ADMIN" | "INSPECTOR"): Promise<string> {
    const id = randomUUID();
    await admin.query(
      "INSERT INTO iam.accounts (id, email, password_hash, password_algo, status, password_changed_at) VALUES ($1, $2, $3, 'argon2id', 'active', now())",
      [id, email, passwordHash],
    );
    await admin.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [id, tenantId, role]);
    return id;
  }
  async function login(email: string): Promise<string> {
    const response = await app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email, password: PASSWORD } });
    expect(response.statusCode, email).toBe(200);
    const cookie = `${COOKIE}=${response.cookies.find((entry) => entry.name === COOKIE)!.value}`;
    const identity = await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } });
    sessionIds.set(cookie, identity.json().session.id);
    return cookie;
  }

  const create = async (cookie: string) => (await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload: {} })).json() as { id: string; rowVersion: number };
  const upload = async (cookie: string, id: string, category = "EXT_FRENTE_COMPLETA", data?: Buffer) =>
    app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${id}/photos`, headers: writeAs(cookie), payload: { category, mimeType: "image/webp", data: (data ?? (await webp())).toString("base64") } });
  const remove = (cookie: string, id: string, photoId: string) =>
    app.inject({ method: "DELETE", url: `${INSPECTIONS_URL}/${id}/photos/${photoId}`, headers: writeAs(cookie), payload: {} });
  const rows = (tenantId: string, inspectionId: string) =>
    asTenant(tenantId, () => admin.query(`SELECT * FROM ${TABLE} WHERE inspection_id = $1 ORDER BY created_at, id`, [inspectionId])).then((result) => result.rows);
  /** Registro pendente inserido direto (como a API faz no 1º passo), com a chave no formato exigido. */
  async function insertPending(tenantId: string, inspectionId: string, accountId: string, overrides: Record<string, unknown> = {}) {
    const id = randomUUID();
    const values = {
      tenant_id: tenantId,
      id,
      inspection_id: inspectionId,
      category: "EXT_LATERAL_ESQ",
      object_key: `tenants/${tenantId}/inspections/${inspectionId}/photos/${id}`,
      mime_type: "image/webp",
      size_bytes: 10,
      width: 4,
      height: 3,
      sha256: "a".repeat(64),
      created_by_account_id: accountId,
      ...overrides,
    };
    const columns = Object.keys(values);
    const state = await sqlState(tenantId, `INSERT INTO ${TABLE} (${columns.join(", ")}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(", ")})`, Object.values(values));
    return { id, state };
  }

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "insp");
    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: temp.url,
      DATABASE_TLS: "disable",
      AUTH_VISTORIA_ORIGINS: ORIGIN,
      AUTH_RATE_LIMIT_HMAC_KEY: TEST_HMAC_KEY,
      AUTH_LOGIN_EMAIL_MAX: "1000",
      AUTH_LOGIN_IP_MAX: "100000",
      API_RATE_LIMIT_MAX: "100000",
    });
    await runMigrations({ config: config.database!, direction: "up", logger });
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    const seed = async (args: string[]) => {
      const plan = buildSeedPlan(parseSeedArgs(args), passwordHash, () => randomUUID());
      await executeSeedPlan(admin, plan);
      return plan;
    };
    const a = await seed(["--email", emails.adminA, "--tenant", "Empresa FT A:SUPER_ADMIN"]);
    const b = await seed(["--email", emails.adminB, "--tenant", "Empresa FT B:SUPER_ADMIN"]);
    ids.tenantA = a.tenants[0]!.id;
    ids.tenantB = b.tenants[0]!.id;
    ids.adminA = a.account.id;
    ids.adminB = b.account.id;
    ids.inspector1 = await addMember(emails.inspector1, ids.tenantA, "INSPECTOR");
    ids.inspector2 = await addMember(emails.inspector2, ids.tenantA, "INSPECTOR");
    app = await buildApp({ config, logDestination: sink, photoStorage: storage });
    for (const key of Object.keys(emails) as (keyof typeof emails)[]) cookies[key] = await login(emails[key]);
  }, 300_000);

  afterAll(async () => {
    try {
      await app?.close();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  }, 120_000);

  it("pré-condições: banco temporário; papel sem superusuário/BYPASSRLS; RLS ligada e forçada; gatilhos e privilégios", async () => {
    expect(temp.name).toMatch(/^torres_insptest_[0-9a-f]{12}$/);
    const role = await admin.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const table = await admin.query(
      `SELECT c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'vistoria' AND c.relname = 'inspection_photos'`,
    );
    expect(table.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    const triggers = await admin.query(`SELECT tgname FROM pg_trigger WHERE tgrelid = '${TABLE}'::regclass AND NOT tgisinternal ORDER BY 1`);
    expect(triggers.rows.map((row) => row.tgname)).toEqual(["inspection_photos_before_delete", "inspection_photos_before_truncate", "inspection_photos_before_write"]);
    const policies = await admin.query(`SELECT polname, polcmd FROM pg_policy WHERE polrelid = '${TABLE}'::regclass ORDER BY 1`);
    expect(policies.rows.map((row) => `${row.polname}:${row.polcmd}`)).toEqual(["inspection_photos_tenant_insert:a", "inspection_photos_tenant_select:r", "inspection_photos_tenant_update:w"]);
    const grants = await admin.query(
      `SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'torres_runtime' AND table_schema = 'vistoria' AND table_name = 'inspection_photos' ORDER BY 1`,
    );
    expect(grants.rows.map((row) => row.privilege_type)).toEqual(["INSERT", "SELECT", "UPDATE"]);
  });

  it("API: enviar, listar, ler e excluir com o registro e o arquivo consistentes em cada passo", async () => {
    const { id } = await create(cookies.inspector1);
    const data = await webp();
    const created = await upload(cookies.inspector1, id, "EXT_FRENTE_COMPLETA", data);
    expect(created.statusCode).toBe(201);
    const photo = created.json();
    const [row] = await rows(ids.tenantA, id);
    expect(row).toMatchObject({
      id: photo.id,
      tenant_id: ids.tenantA,
      category: "EXT_FRENTE_COMPLETA",
      object_key: `tenants/${ids.tenantA}/inspections/${id}/photos/${photo.id}`,
      size_bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      created_by_account_id: ids.inspector1,
      deleted_at: null,
      purged_at: null,
    });
    expect(row.stored_at).not.toBeNull();
    expect(storage.objects.get(row.object_key)!.body.equals(data)).toBe(true);

    const content = await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/photos/${photo.id}/content`, headers: { cookie: cookies.inspector1 } });
    expect(content.statusCode).toBe(200);
    expect(content.rawPayload.equals(data)).toBe(true);

    expect((await remove(cookies.inspector1, id, photo.id)).statusCode).toBe(204);
    const [after] = await rows(ids.tenantA, id);
    expect(after).toMatchObject({ deleted_by_account_id: ids.inspector1 });
    expect(after.deleted_at).not.toBeNull();
    expect(after.purged_at).not.toBeNull();
    expect(storage.objects.has(row.object_key)).toBe(false);
  });

  it("escopo e isolamento pela API: outra empresa e outro responsável → 404; nada lido nem alterado", async () => {
    const { id } = await create(cookies.inspector1);
    const photo = (await upload(cookies.inspector1, id)).json();
    for (const cookie of [cookies.adminB, cookies.inspector2]) {
      expect((await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/photos`, headers: { cookie } })).statusCode).toBe(404);
      expect((await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/photos/${photo.id}/content`, headers: { cookie } })).statusCode).toBe(404);
      expect((await remove(cookie, id, photo.id)).statusCode).toBe(404);
      expect((await upload(cookie, id, "EXT_LATERAL_ESQ")).statusCode).toBe(404);
    }
    expect((await rows(ids.tenantA, id)).map((row) => row.deleted_at)).toEqual([null]);
    expect(await rows(ids.tenantB, id)).toEqual([]);
    // SUPER_ADMIN da empresa responde pela do vistoriador.
    expect((await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/photos/${photo.id}/content`, headers: { cookie: cookies.adminA } })).statusCode).toBe(200);
  });

  it("concorrência: dois envios para a mesma categoria única → um 201 e um 409; um registro e um arquivo", async () => {
    const { id } = await create(cookies.inspector1);
    const [first, second] = await Promise.all([upload(cookies.inspector1, id, "EXT_FRENTE_COMPLETA", await webp("#111111")), upload(cookies.inspector1, id, "EXT_FRENTE_COMPLETA", await webp("#222222"))]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([201, 409]);
    const live = (await rows(ids.tenantA, id)).filter((row) => row.deleted_at === null);
    expect(live).toHaveLength(1);
    expect(storage.objects.has(live[0].object_key)).toBe(true);
  });

  it("banco: chave fora do formato, foto já armazenada, tamanho, tipo e vistoria de outra empresa recusados", async () => {
    const { id } = await create(cookies.adminA);
    const { id: ofB } = await create(cookies.adminB);
    expect((await insertPending(ids.tenantA, id, ids.adminA)).state).toBe("ok");
    expect((await insertPending(ids.tenantA, id, ids.adminA, { object_key: `tenants/${ids.tenantB}/inspections/${id}/photos/x` })).state).toBe("23514");
    expect((await insertPending(ids.tenantA, id, ids.adminA, { stored_at: new Date() })).state).toBe("23514");
    expect((await insertPending(ids.tenantA, id, ids.adminA, { size_bytes: 2_097_153 })).state).toBe("23514");
    expect((await insertPending(ids.tenantA, id, ids.adminA, { mime_type: "image/gif" })).state).toBe("23514");
    expect((await insertPending(ids.tenantA, id, ids.adminA, { category: "foto livre" })).state).toBe("23514");
    expect((await insertPending(ids.tenantA, id, ids.adminA, { sha256: "xyz" })).state).toBe("23514");
    // Vistoria de outra empresa com o contexto desta: a FK composta não encontra (nem a RLS deixa ver).
    expect((await insertPending(ids.tenantA, ofB, ids.adminA)).state).toBeOneOf(["23503", "23514"]);
    // Linha "de outra empresa" no contexto desta: o gatilho (que roda antes do WITH CHECK da RLS) não acha a vistoria
    // no contexto (23514); se passasse, a RLS recusaria (42501).
    expect((await insertPending(ids.tenantA, id, ids.adminA, { tenant_id: ids.tenantB })).state).toBeOneOf(["23514", "42501"]);
    // Conta sem vínculo na empresa.
    expect((await insertPending(ids.tenantA, id, ids.adminB)).state).toBe("23503");
  });

  it("banco: ciclo de vida só para frente; identidade imutável; sem exclusão física nem TRUNCATE", async () => {
    const { id } = await create(cookies.adminA);
    const { id: photoId } = await insertPending(ids.tenantA, id, ids.adminA);
    const update = (set: string, values: unknown[] = []) => sqlState(ids.tenantA, `UPDATE ${TABLE} SET ${set} WHERE id = $1`, [photoId, ...values]);
    expect(await update("category = 'EXT_FRENTE_COMPLETA'")).toBe("23514");
    expect(await update("object_key = object_key || 'x'")).toBe("23514");
    expect(await update("purged_at = now()")).toBe("23514"); // remoção sem exclusão
    expect(await update("stored_at = now()")).toBe("ok");
    expect(await update("stored_at = NULL")).toBe("23514");
    expect(await update("stored_at = now() + interval '1 day'")).toBe("23514");
    expect(await update("deleted_at = now()")).toBe("23514"); // sem autor
    expect(await update("deleted_at = now(), deleted_by_account_id = $2", [ids.adminA])).toBe("ok");
    expect(await update("deleted_at = NULL, deleted_by_account_id = NULL")).toBe("23514");
    expect(await update("purged_at = now()")).toBe("ok");
    expect(await update("purged_at = now() + interval '1 day'")).toBe("23514");
    // Sem política de DELETE, a RLS esconde as linhas (0 afetadas); se chegasse a uma, o gatilho recusaria (23001).
    expect(["ok", "23001"]).toContain(await sqlState(ids.tenantA, `DELETE FROM ${TABLE} WHERE id = $1`, [photoId]));
    expect(await sqlState(ids.tenantA, `TRUNCATE ${TABLE}`)).toBe("23001");
    expect((await rows(ids.tenantA, id))[0]).toMatchObject({ id: photoId });
  });

  it("banco: só rascunho recebe, confirma ou exclui foto armazenada; descartar envio pendente vale sempre", async () => {
    const { id, rowVersion } = await create(cookies.adminA);
    const { id: pending } = await insertPending(ids.tenantA, id, ids.adminA);
    const { id: stored } = await insertPending(ids.tenantA, id, ids.adminA, { category: "EXT_LATERAL_DIR" });
    expect(await sqlState(ids.tenantA, `UPDATE ${TABLE} SET stored_at = now() WHERE id = $1`, [stored])).toBe("ok");
    const archived = await app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${id}/archive`, headers: writeAs(cookies.adminA), payload: { rowVersion } });
    expect(archived.statusCode).toBe(200);
    expect((await insertPending(ids.tenantA, id, ids.adminA, { category: "EXT_TRASEIRA" })).state).toBe("23514");
    expect(await sqlState(ids.tenantA, `UPDATE ${TABLE} SET stored_at = now() WHERE id = $1`, [pending])).toBe("23514");
    expect(await sqlState(ids.tenantA, `UPDATE ${TABLE} SET deleted_at = now(), deleted_by_account_id = $2 WHERE id = $1`, [stored, ids.adminA])).toBe("23514");
    expect(await sqlState(ids.tenantA, `UPDATE ${TABLE} SET deleted_at = now(), deleted_by_account_id = $2 WHERE id = $1`, [pending, ids.adminA])).toBe("ok");
    expect(await sqlState(ids.tenantA, `UPDATE ${TABLE} SET purged_at = now() WHERE id = $1`, [pending])).toBe("ok");
  });

  it("banco (RLS): sem contexto nada aparece; contexto de uma empresa não vê nem altera a outra", async () => {
    const { id } = await create(cookies.adminA);
    const { id: ofB } = await create(cookies.adminB);
    const photoA = (await upload(cookies.adminA, id)).json();
    expect((await upload(cookies.adminB, ofB)).statusCode).toBe(201);
    expect((await admin.query(`SELECT count(*)::int AS n FROM ${TABLE}`)).rows[0].n).toBe(0);
    const seen = await asTenant(ids.tenantB, async () => {
      const visible = await admin.query(`SELECT tenant_id FROM ${TABLE}`);
      const touched = await admin.query(`UPDATE ${TABLE} SET purged_at = now() WHERE id = $1`, [photoA.id]);
      return { tenants: new Set(visible.rows.map((row) => row.tenant_id)), touched: touched.rowCount };
    });
    expect(seen).toEqual({ tenants: new Set([ids.tenantB]), touched: 0 });
  });

  it("falhas do armazenamento: nenhum arquivo sem registro; sobras registradas para a limpeza", async () => {
    const { id } = await create(cookies.inspector1);
    storage.failNext("put", "unavailable");
    expect((await upload(cookies.inspector1, id)).statusCode).toBe(503);
    const photo = (await upload(cookies.inspector1, id)).json();
    storage.failNext("delete", "unavailable");
    expect((await remove(cookies.inspector1, id, photo.id)).statusCode).toBe(204);
    const all = await rows(ids.tenantA, id);
    expect(all.map((row) => [row.stored_at !== null, row.deleted_at !== null, row.purged_at !== null])).toEqual([
      [false, true, true], // envio que falhou: descartado e (arquivo inexistente) removido
      [true, true, false], // excluída com o armazenamento fora: arquivo ainda lá, registrado
    ]);
    const cleanup = await asTenant(ids.tenantA, () =>
      admin.query(`SELECT id FROM ${TABLE} WHERE inspection_id = $1 AND purged_at IS NULL AND (stored_at IS NULL OR deleted_at IS NOT NULL)`, [id]),
    );
    expect(cleanup.rows.map((row) => row.id)).toEqual([photo.id]);
    // Consistência geral: todo arquivo do armazenamento tem registro não removido.
    // Uma empresa por vez: a conexão administrativa é única e o contexto da empresa vale para a transação inteira.
    const keys: string[] = [];
    for (const tenant of [ids.tenantA, ids.tenantB]) {
      const result = await asTenant(tenant, () => admin.query(`SELECT object_key FROM ${TABLE} WHERE purged_at IS NULL`));
      keys.push(...result.rows.map((row) => row.object_key as string));
    }
    const registered = new Set(keys);
    for (const key of storage.objects.keys()) expect(registered.has(key), key).toBe(true);
  });
});
