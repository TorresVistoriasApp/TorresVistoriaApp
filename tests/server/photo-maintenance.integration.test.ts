import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import sharp from "sharp";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { verifyMaintenanceDatabaseRole } from "../../server/src/infra/database/maintenance-role-guard.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { createSessionAdvisoryLock } from "../../server/src/infra/database/session-advisory-lock.ts";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import {
  PHOTO_MAINTENANCE_LOCK_KEY,
  runPhotoMaintenance,
  type PhotoMaintenanceSettings,
} from "../../server/src/modules/vistoria/photos/photo-maintenance.ts";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs } from "../../server/scripts/seed-dev-account-core.ts";
import { createMemoryPhotoStorage } from "../helpers/memory-photo-storage.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.6.8 — manutenção do armazenamento de fotos no PostgreSQL real (banco TEMPORÁRIO criado e removido por esta
 * suíte; nunca torres_dev). Armazenamento: o adaptador em memória (sem R2, sem credenciais).
 *
 * A rotina roda com o papel técnico `torres_maintenance` (conexão com `options=-c role=torres_maintenance`, o mesmo
 * padrão das suítes que assumem `torres_runtime`), com a RLS ENABLE + FORCE valendo e a trava consultiva real.
 * Fotos são criadas e excluídas pela API real (dono do banco temporário); a conexão administrativa só prepara
 * cenários (ex.: envio antigo) e confere o banco.
 *
 * Pré-requisito (docs/backend-database-roles.md): torres_maintenance (NOLOGIN) e SET do papel de teste para ele.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtbWFudXRlbmNhby1wMTY4LTEyMzQ";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Manutencao-Ficticia-123";
const TABLE = "vistoria.inspection_photos";
const MAINTENANCE_GROUP = "torres_maintenance";
const MAINTENANCE_OPTION = `-c role=${MAINTENANCE_GROUP}`;
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const sink = { write: () => undefined };
const webp = (shade = "#336699") => sharp({ create: { width: 40, height: 30, channels: 3, background: shade } }).webp().toBuffer();
const SETTINGS: PhotoMaintenanceSettings = { batchSize: 100, maxAttempts: 3, pendingMinAgeSeconds: 3600, retryBaseSeconds: 300, retryMaxSeconds: 3600 };

describe.skipIf(resolution.status === "absent")("manutenção das fotos no PostgreSQL (integração, banco temporário, papel torres_maintenance)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;
  let maintenanceDb: Database;
  let ownerDb: Database;
  let passwordHash: string;
  const storage = createMemoryPhotoStorage();
  const logs: Array<{ level: string; object: Record<string, unknown> }> = [];
  const tag = Date.now();
  const ids = { tenantA: "", tenantB: "", adminA: "", adminB: "" };
  const emails = { adminA: `mt-admin-a-${tag}@exemplo.test`, adminB: `mt-admin-b-${tag}@exemplo.test` };
  const cookies: Record<keyof typeof emails, string> = { adminA: "", adminB: "" };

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
  const sqlState = (tenantId: string | null, text: string, values: unknown[] = [], db?: Database) => {
    const target = db ?? maintenanceDb;
    const attempt =
      tenantId === null
        ? target.query(text, values)
        : target.transaction(async (tx) => {
            await tx.query(SET_TENANT_CONTEXT_SQL, [tenantId]);
            return tx.query(text, values);
          });
    return attempt.then(
      (result) => `ok:${result.rowCount ?? result.rows.length}`,
      (error: { code?: string }) => String(error.code ?? "?").replace(/^PG_/, ""),
    );
  };

  async function login(email: string): Promise<string> {
    const response = await app.inject({ method: "POST", url: LOGIN_URL, headers: write, payload: { email, password: PASSWORD } });
    expect(response.statusCode, email).toBe(200);
    const cookie = `${COOKIE}=${response.cookies.find((entry) => entry.name === COOKIE)!.value}`;
    const identity = await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } });
    sessionIds.set(cookie, identity.json().session.id);
    return cookie;
  }

  const create = async (cookie: string) => (await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload: {} })).json() as { id: string; rowVersion: number };
  const upload = async (cookie: string, id: string, shade?: string) => {
    const response = await app.inject({
      method: "POST",
      url: `${INSPECTIONS_URL}/${id}/photos`,
      headers: writeAs(cookie),
      payload: { category: "COMPLEMENTAR", mimeType: "image/webp", data: (await webp(shade)).toString("base64") },
    });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string };
  };
  /** Exclusão pela API com o armazenamento fora do ar: registro excluído, arquivo ainda lá (sobra a limpar). */
  const removeLeavingObject = async (cookie: string, id: string, photoId: string) => {
    storage.failNext("delete", "unavailable");
    const response = await app.inject({ method: "DELETE", url: `${INSPECTIONS_URL}/${id}/photos/${photoId}`, headers: writeAs(cookie), payload: {} });
    expect(response.statusCode).toBe(204);
  };
  const row = async (tenantId: string, photoId: string) =>
    (await asTenant(tenantId, () => admin.query(`SELECT *, extract(epoch FROM purge_next_at - now())::float AS next_in FROM ${TABLE} WHERE id = $1`, [photoId]))).rows[0];
  const allRows = async () =>
    [
      ...(await asTenant(ids.tenantA, () => admin.query(`SELECT * FROM ${TABLE} ORDER BY id`))).rows,
      ...(await asTenant(ids.tenantB, () => admin.query(`SELECT * FROM ${TABLE} ORDER BY id`))).rows,
    ];
  /** "O tempo passou": a próxima tentativa já venceu (ajuste do dono; o gatilho aceita só controle de limpeza). */
  const makeDue = (tenantId: string, photoId: string) =>
    asTenant(tenantId, () => admin.query(`UPDATE ${TABLE} SET purge_next_at = now() - interval '1 second' WHERE id = $1`, [photoId]));
  /**
   * Envio que ficou pendente (o arquivo chegou ao armazenamento, a confirmação não), registrado há `minutes`.
   * O gatilho fixa created_at no relógio do banco; só para montar o cenário, o dono desliga o gatilho DENTRO da
   * transação e o religa antes do COMMIT (nada sai da transação com o gatilho desligado).
   */
  async function pendingUpload(tenantId: string, inspectionId: string, accountId: string, minutes: number, withObject = true) {
    const id = randomUUID();
    const key = `tenants/${tenantId}/inspections/${inspectionId}/photos/${id}`;
    await asTenant(tenantId, async () => {
      await admin.query(
        `INSERT INTO ${TABLE} (tenant_id, id, inspection_id, category, object_key, mime_type, size_bytes, width, height, sha256, created_by_account_id)
         VALUES ($1, $2, $3, 'COMPLEMENTAR', $4, 'image/webp', 4, 4, 3, $5, $6)`,
        [tenantId, id, inspectionId, key, "b".repeat(64), accountId],
      );
      if (minutes > 0) {
        await admin.query(`ALTER TABLE ${TABLE} DISABLE TRIGGER inspection_photos_before_write`);
        await admin.query(`UPDATE ${TABLE} SET created_at = now() - $2::integer * interval '1 minute' WHERE id = $1`, [id, minutes]);
        await admin.query(`ALTER TABLE ${TABLE} ENABLE TRIGGER inspection_photos_before_write`);
      }
    });
    if (withObject) storage.objects.set(key, { body: Buffer.from("foto"), contentType: "image/webp" });
    return { id, key };
  }

  const lockClientConfig = () => ({ ...temp.clientConfig, options: MAINTENANCE_OPTION });
  const run = (settings: Partial<PhotoMaintenanceSettings> = {}) =>
    runPhotoMaintenance(
      {
        db: maintenanceDb,
        storage,
        lock: createSessionAdvisoryLock({ key: PHOTO_MAINTENANCE_LOCK_KEY, clientConfig: lockClientConfig() }),
        logger: {
          info: (object) => void logs.push({ level: "info", object }),
          warn: (object) => void logs.push({ level: "warn", object }),
          error: (object) => void logs.push({ level: "error", object }),
        },
      },
      { ...SETTINGS, ...settings },
    );
  /** Todo arquivo do armazenamento tem registro não removido; toda foto vigente tem arquivo. */
  async function assertConsistent() {
    const rows = await allRows();
    const registered = new Set(rows.filter((entry) => entry.purged_at === null).map((entry) => entry.object_key as string));
    for (const key of storage.objects.keys()) expect(registered.has(key), "arquivo sem registro").toBe(true);
    for (const entry of rows.filter((item) => item.stored_at !== null && item.deleted_at === null)) {
      expect(storage.objects.has(entry.object_key as string), "foto vigente sem arquivo").toBe(true);
    }
  }

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "insp");
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    const group = await admin.query<{ rolcanlogin: boolean; can_set: boolean }>(
      "SELECT r.rolcanlogin, pg_has_role(current_user, r.oid, 'SET') AS can_set FROM pg_roles r WHERE r.rolname = $1",
      [MAINTENANCE_GROUP],
    );
    if (group.rows.length === 0 || group.rows[0]!.rolcanlogin || !group.rows[0]!.can_set) {
      throw new Error("Pré-condição P1.6.8: torres_maintenance (NOLOGIN) e SET do papel de teste para ele (docs/backend-database-roles.md).");
    }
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
    await runMigrations({ config: config.database!, direction: "up", logger: silent });
    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    const seed = async (args: string[]) => {
      const plan = buildSeedPlan(parseSeedArgs(args), passwordHash, () => randomUUID());
      await executeSeedPlan(admin, plan);
      return plan;
    };
    const a = await seed(["--email", emails.adminA, "--tenant", "Empresa MT A:SUPER_ADMIN"]);
    const b = await seed(["--email", emails.adminB, "--tenant", "Empresa MT B:SUPER_ADMIN"]);
    ids.tenantA = a.tenants[0]!.id;
    ids.tenantB = b.tenants[0]!.id;
    ids.adminA = a.account.id;
    ids.adminB = b.account.id;
    app = await buildApp({ config, logDestination: sink, photoStorage: storage });
    for (const key of Object.keys(emails) as (keyof typeof emails)[]) cookies[key] = await login(emails[key]);
    const maintenanceConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: `${temp.url}?options=${encodeURIComponent(MAINTENANCE_OPTION)}`, DATABASE_TLS: "disable" }).database!;
    maintenanceDb = createPostgresDatabase(maintenanceConfig, { logger: silent });
    ownerDb = createPostgresDatabase(config.database!, { logger: silent });
  }, 300_000);

  afterAll(async () => {
    try {
      await app?.close();
      await maintenanceDb?.close();
      await ownerDb?.close();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  }, 120_000);

  it("pré-condições: banco temporário; a rotina É torres_maintenance; privilégios mínimos; RLS forçada; a verificação do papel recusa troca de papel e o dono", async () => {
    expect(temp.name).toMatch(/^torres_insptest_[0-9a-f]{12}$/);
    expect((await maintenanceDb.query("SELECT current_user AS who")).rows[0]!.who).toBe(MAINTENANCE_GROUP);
    const privilege = async (check: string) => (await admin.query(`SELECT ${check} AS ok`)).rows[0].ok as boolean;
    const role = (text: string) => text.replace(/\$ROLE/g, `'${MAINTENANCE_GROUP}'`);
    for (const denied of [
      "has_table_privilege($ROLE, 'vistoria.inspection_photos', 'INSERT')",
      "has_table_privilege($ROLE, 'vistoria.inspection_photos', 'DELETE')",
      "has_table_privilege($ROLE, 'vistoria.inspection_photos', 'TRUNCATE')",
      "has_column_privilege($ROLE, 'vistoria.inspection_photos', 'sha256', 'SELECT')",
      "has_column_privilege($ROLE, 'vistoria.inspection_photos', 'category', 'SELECT')",
      "has_column_privilege($ROLE, 'vistoria.inspection_photos', 'deleted_by_account_id', 'UPDATE')",
      "has_column_privilege($ROLE, 'vistoria.inspection_photos', 'object_key', 'UPDATE')",
      "has_column_privilege($ROLE, 'vistoria.inspection_photos', 'stored_at', 'UPDATE')",
      "has_column_privilege($ROLE, 'tenancy.tenants', 'status', 'SELECT')",
      "has_table_privilege($ROLE, 'vistoria.inspections', 'SELECT')",
      "has_table_privilege($ROLE, 'iam.accounts', 'SELECT')",
      "has_table_privilege($ROLE, 'iam.sessions', 'SELECT')",
      "has_database_privilege($ROLE, current_database(), 'CREATE')",
    ]) {
      expect(await privilege(role(denied)), denied).toBe(false);
    }
    for (const granted of [
      "has_column_privilege($ROLE, 'vistoria.inspection_photos', 'purged_at', 'UPDATE')",
      "has_column_privilege($ROLE, 'vistoria.inspection_photos', 'object_key', 'SELECT')",
      "has_column_privilege($ROLE, 'tenancy.tenants', 'id', 'SELECT')",
    ]) {
      expect(await privilege(role(granted)), granted).toBe(true);
    }
    // Conexão com troca de papel: recusada pela verificação do processo real (o login precisa SER membro).
    const switched = await verifyMaintenanceDatabaseRole(maintenanceDb);
    expect(switched.ok).toBe(false);
    expect(!switched.ok && switched.reasons).toContain("role_switched");
    expect(!switched.ok && switched.reasons).not.toContain("runtime_member");
    // O dono do banco também é recusado.
    const owner = await verifyMaintenanceDatabaseRole(ownerDb);
    expect(!owner.ok && owner.reasons).toContain("object_owner");
  });

  it("exclusão física: a sobra de cada empresa é removida no armazenamento e só então registrada; fotos válidas ficam", async () => {
    const { id: inA } = await create(cookies.adminA);
    const { id: inB } = await create(cookies.adminB);
    const goneA = await upload(cookies.adminA, inA, "#111111");
    const keepA = await upload(cookies.adminA, inA, "#222222");
    const goneB = await upload(cookies.adminB, inB, "#333333");
    const keepB = await upload(cookies.adminB, inB, "#444444");
    await removeLeavingObject(cookies.adminA, inA, goneA.id);
    await removeLeavingObject(cookies.adminB, inB, goneB.id);
    const before = { a: await row(ids.tenantA, goneA.id), b: await row(ids.tenantB, goneB.id) };
    expect([before.a.purged_at, before.b.purged_at]).toEqual([null, null]);
    expect(storage.objects.has(before.a.object_key) && storage.objects.has(before.b.object_key)).toBe(true);

    const summary = await run();
    expect(summary).toMatchObject({ status: "completed", abortReason: null, tenants: 2, claimed: 2, purged: 2, abandonedDiscarded: 0, retryScheduled: 0, exhaustedTotal: 0 });
    for (const [tenant, photo] of [
      [ids.tenantA, goneA],
      [ids.tenantB, goneB],
    ] as const) {
      const after = await row(tenant, photo.id);
      expect(after.purged_at).not.toBeNull();
      expect(after.purge_next_at).toBeNull();
      expect(after.purge_attempts).toBe(0);
      expect(storage.objects.has(after.object_key)).toBe(false);
    }
    for (const [tenant, photo] of [
      [ids.tenantA, keepA],
      [ids.tenantB, keepB],
    ] as const) {
      const kept = await row(tenant, photo.id);
      expect([kept.deleted_at, kept.purged_at, kept.purge_attempts]).toEqual([null, null, 0]);
      expect(storage.objects.has(kept.object_key)).toBe(true);
      expect((await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${tenant === ids.tenantA ? inA : inB}/photos/${photo.id}/content`, headers: { cookie: tenant === ids.tenantA ? cookies.adminA : cookies.adminB } })).statusCode).toBe(200);
    }
    await assertConsistent();
  });

  it("falha temporária: tentativa registrada com intervalo progressivo; antes do prazo não insiste; depois, remove", async () => {
    const { id } = await create(cookies.adminA);
    const photo = await upload(cookies.adminA, id);
    await removeLeavingObject(cookies.adminA, id, photo.id);

    storage.failNext("delete", "unavailable");
    expect(await run()).toMatchObject({ status: "completed", claimed: 1, retryScheduled: 1, purged: 0 });
    const first = await row(ids.tenantA, photo.id);
    expect(first).toMatchObject({ purge_attempts: 1, purge_failure: "unavailable", purged_at: null });
    expect(first.next_in).toBeGreaterThan(290);
    expect(first.next_in).toBeLessThanOrEqual(300);
    expect(storage.objects.has(first.object_key)).toBe(true);

    const deletesBefore = storage.calls.filter((call) => call.op === "delete" && call.key === first.object_key).length;
    expect(await run()).toMatchObject({ claimed: 0 });
    expect(storage.calls.filter((call) => call.op === "delete" && call.key === first.object_key)).toHaveLength(deletesBefore);

    await makeDue(ids.tenantA, photo.id);
    storage.failNext("delete", "unavailable");
    expect(await run()).toMatchObject({ retryScheduled: 1 });
    const second = await row(ids.tenantA, photo.id);
    expect(second.purge_attempts).toBe(2);
    expect(second.next_in).toBeGreaterThan(590); // base × 2
    expect(second.next_in).toBeLessThanOrEqual(600);

    await makeDue(ids.tenantA, photo.id);
    expect(await run()).toMatchObject({ claimed: 1, purged: 1 });
    const done = await row(ids.tenantA, photo.id);
    expect(done.purged_at).not.toBeNull();
    expect(storage.objects.has(done.object_key)).toBe(false);
    await assertConsistent();
  });

  it("envio pendente abandonado: descartado sem autor (mesmo em vistoria arquivada) e arquivo removido; o recente fica; descartado não é confirmado", async () => {
    const { id } = await create(cookies.adminA);
    const archivedInspection = await create(cookies.adminA);
    const old = await pendingUpload(ids.tenantA, id, ids.adminA, 120);
    const oldInArchived = await pendingUpload(ids.tenantA, archivedInspection.id, ids.adminA, 120);
    const recent = await pendingUpload(ids.tenantA, id, ids.adminA, 10);
    const archived = await app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${archivedInspection.id}/archive`, headers: writeAs(cookies.adminA), payload: { rowVersion: archivedInspection.rowVersion } });
    expect(archived.statusCode).toBe(200);

    expect(await run()).toMatchObject({ status: "completed", claimed: 2, abandonedDiscarded: 2, purged: 2 });
    for (const discarded of [old, oldInArchived]) {
      const after = await row(ids.tenantA, discarded.id);
      expect(after).toMatchObject({ stored_at: null, deleted_by_account_id: null });
      expect(after.deleted_at).not.toBeNull();
      expect(after.purged_at).not.toBeNull();
      expect(storage.objects.has(discarded.key)).toBe(false);
    }
    const young = await row(ids.tenantA, recent.id);
    expect([young.deleted_at, young.purged_at]).toEqual([null, null]);
    expect(storage.objects.has(recent.key)).toBe(true);
    // A confirmação atrasada da API (stored_at) já não vale para o envio descartado.
    expect(await sqlState(ids.tenantA, `UPDATE ${TABLE} SET stored_at = now() WHERE tenant_id = $1 AND id = $2`, [ids.tenantA, old.id], ownerDb)).toBe("23514");
    // Exclusão sem autor continua proibida para foto armazenada.
    const stored = await upload(cookies.adminA, id);
    expect(await sqlState(ids.tenantA, `UPDATE ${TABLE} SET deleted_at = now() WHERE tenant_id = $1 AND id = $2`, [ids.tenantA, stored.id], ownerDb)).toBe("23514");
    // Limpeza do cenário: o recente também envelhece e sai na próxima execução (sem sobrar arquivo).
    await asTenant(ids.tenantA, async () => {
      await admin.query(`ALTER TABLE ${TABLE} DISABLE TRIGGER inspection_photos_before_write`);
      await admin.query(`UPDATE ${TABLE} SET created_at = now() - interval '2 hours' WHERE id = $1`, [recent.id]);
      await admin.query(`ALTER TABLE ${TABLE} ENABLE TRIGGER inspection_photos_before_write`);
    });
    expect(await run()).toMatchObject({ claimed: 1, abandonedDiscarded: 1, purged: 1 });
    await assertConsistent();
  });

  it("objeto inexistente conta como removido; registro já removido nunca é reprocessado", async () => {
    const { id } = await create(cookies.adminB);
    const missing = await pendingUpload(ids.tenantB, id, ids.adminB, 120, false);
    const photo = await upload(cookies.adminB, id);
    // Removida pela API com sucesso (já purged_at): não é sobra.
    expect((await app.inject({ method: "DELETE", url: `${INSPECTIONS_URL}/${id}/photos/${photo.id}`, headers: writeAs(cookies.adminB), payload: {} })).statusCode).toBe(204);
    const purgedKey = (await row(ids.tenantB, photo.id)).object_key;
    const callsBefore = storage.calls.filter((call) => call.key === purgedKey).length;

    expect(await run()).toMatchObject({ claimed: 1, purged: 1, retryScheduled: 0 });
    expect((await row(ids.tenantB, missing.id)).purged_at).not.toBeNull();
    expect(storage.calls.filter((call) => call.key === purgedKey)).toHaveLength(callsBefore);
  });

  it("idempotente: execuções repetidas sem sobra não mudam banco nem armazenamento", async () => {
    const snapshot = JSON.stringify(await allRows());
    const objects = [...storage.objects.keys()].sort().join();
    const deletes = storage.calls.filter((call) => call.op === "delete").length;
    for (let index = 0; index < 3; index += 1) {
      expect(await run()).toMatchObject({ status: "completed", claimed: 0, purged: 0, alreadyPurged: 0 });
    }
    expect(JSON.stringify(await allRows())).toBe(snapshot);
    expect([...storage.objects.keys()].sort().join()).toBe(objects);
    expect(storage.calls.filter((call) => call.op === "delete")).toHaveLength(deletes);
  });

  it("concorrência: duas execuções ao mesmo tempo → uma trabalha (trava consultiva real) e a outra é ignorada", async () => {
    const { id } = await create(cookies.adminA);
    const photo = await upload(cookies.adminA, id);
    await removeLeavingObject(cookies.adminA, id, photo.id);
    const hold = storage.holdNext("delete");
    const first = run();
    await hold.reached;
    const locks = await admin.query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND granted AND database = (SELECT oid FROM pg_database WHERE datname = current_database())");
    expect(locks.rows[0].n).toBeGreaterThanOrEqual(1);
    const second = await run();
    expect(second).toMatchObject({ status: "skipped", claimed: 0 });
    hold.release();
    expect(await first).toMatchObject({ status: "completed", claimed: 1, purged: 1 });
    // A trava foi liberada: a próxima execução obtém.
    expect((await run()).status).toBe("completed");
  });

  it("concorrência com a API: linha travada por outra transação é pulada (SKIP LOCKED) e tratada na execução seguinte", async () => {
    const { id } = await create(cookies.adminB);
    const photo = await upload(cookies.adminB, id);
    await removeLeavingObject(cookies.adminB, id, photo.id);
    const blocker = new pg.Client(temp.clientConfig);
    await blocker.connect();
    try {
      await blocker.query("BEGIN");
      await blocker.query(SET_TENANT_CONTEXT_SQL, [ids.tenantB]);
      await blocker.query(`SELECT id FROM ${TABLE} WHERE id = $1 FOR UPDATE`, [photo.id]);
      expect(await run()).toMatchObject({ status: "completed", claimed: 0 });
      await blocker.query("COMMIT");
    } finally {
      await blocker.end();
    }
    expect(await run()).toMatchObject({ claimed: 1, purged: 1 });
  });

  it("isolamento: o papel da manutenção sem contexto não vê nada; com o contexto de uma empresa não vê nem altera a outra; nada além das colunas de controle", async () => {
    const { id } = await create(cookies.adminB);
    const photo = await upload(cookies.adminB, id);
    expect(await sqlState(null, `SELECT count(*)::int AS n FROM ${TABLE}`)).toBe("ok:1");
    expect((await maintenanceDb.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${TABLE}`)).rows[0]!.n).toBe(0);
    // Contexto da empresa A, foto da empresa B: invisível e intocável.
    expect(await sqlState(ids.tenantA, `SELECT id FROM ${TABLE} WHERE id = $1`, [photo.id])).toBe("ok:0");
    expect(await sqlState(ids.tenantA, `UPDATE ${TABLE} SET purge_next_at = now() WHERE id = $1`, [photo.id])).toBe("ok:0");
    // Mesmo no contexto certo: autor, chave, conteúdo, inserção e exclusão física fora do alcance.
    expect(await sqlState(ids.tenantB, `UPDATE ${TABLE} SET deleted_by_account_id = $2 WHERE id = $1`, [photo.id, ids.adminB])).toBe("42501");
    expect(await sqlState(ids.tenantB, `UPDATE ${TABLE} SET object_key = object_key WHERE id = $1`, [photo.id])).toBe("42501");
    expect(await sqlState(ids.tenantB, `SELECT sha256 FROM ${TABLE} WHERE id = $1`, [photo.id])).toBe("42501");
    expect(await sqlState(ids.tenantB, `DELETE FROM ${TABLE} WHERE id = $1`, [photo.id])).toBe("42501");
    expect(await sqlState(ids.tenantB, `SELECT id FROM vistoria.inspections WHERE id = $1`, [id])).toBe("42501");
    // Foto armazenada e vigente: nem descartar (o gatilho exige rascunho e precisa ler a vistoria, que este papel não
    // lê: 42501; se lesse, a exclusão sem autor seria 23514) nem marcar controle de limpeza (CHECK).
    expect(await sqlState(ids.tenantB, `UPDATE ${TABLE} SET deleted_at = now() WHERE tenant_id = $1 AND id = $2`, [ids.tenantB, photo.id])).toBeOneOf(["42501", "23514"]);
    expect(await sqlState(ids.tenantB, `UPDATE ${TABLE} SET purge_next_at = now() WHERE tenant_id = $1 AND id = $2`, [ids.tenantB, photo.id])).toBe("23514");
    expect(await sqlState(ids.tenantB, `UPDATE ${TABLE} SET purged_at = now() WHERE tenant_id = $1 AND id = $2`, [ids.tenantB, photo.id])).toBe("23514");
    const kept = await row(ids.tenantB, photo.id);
    expect([kept.deleted_at, kept.purged_at, kept.purge_next_at]).toEqual([null, null, null]);
  });

  it("chave do objeto: o banco só aceita a chave da própria linha, e a manutenção não pode alterá-la", async () => {
    const { id } = await create(cookies.adminA);
    const foreign = randomUUID();
    const state = await asTenant(ids.tenantA, () =>
      admin.query(
        `INSERT INTO ${TABLE} (tenant_id, id, inspection_id, category, object_key, mime_type, size_bytes, width, height, sha256, created_by_account_id)
         VALUES ($1, $2, $3, 'COMPLEMENTAR', $4, 'image/webp', 4, 4, 3, $5, $6)`,
        [ids.tenantA, foreign, id, `tenants/${ids.tenantB}/inspections/${id}/photos/${foreign}`, "c".repeat(64), ids.adminA],
      ),
    ).then(
      () => "ok",
      (error: { code?: string }) => error.code,
    );
    expect(state).toBe("23514");
    expect(await sqlState(ids.tenantA, `UPDATE ${TABLE} SET object_key = 'tenants/x' WHERE tenant_id = $1`, [ids.tenantA])).toBe("42501");
  });

  it("limite de lote e de tentativas: no máximo batchSize por execução; ao atingir o limite a foto sai da fila e conta no total; aumentar o limite reabre", async () => {
    const { id } = await create(cookies.adminB);
    const leftovers = [];
    for (let index = 0; index < 5; index += 1) leftovers.push(await pendingUpload(ids.tenantB, id, ids.adminB, 120 + index));
    expect(await run({ batchSize: 2 })).toMatchObject({ claimed: 2, purged: 2 });
    expect(await run({ batchSize: 2 })).toMatchObject({ claimed: 2, purged: 2 });
    expect(await run({ batchSize: 2 })).toMatchObject({ claimed: 1, purged: 1 });
    for (const leftover of leftovers) expect(storage.objects.has(leftover.key)).toBe(false);

    const photo = await upload(cookies.adminB, id);
    await removeLeavingObject(cookies.adminB, id, photo.id);
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      storage.failNext("delete", "unavailable");
      const summary = await run({ maxAttempts: 2 });
      expect(summary).toMatchObject(attempt === 1 ? { retryScheduled: 1, exhausted: 0 } : { retryScheduled: 0, exhausted: 1, exhaustedTotal: 1 });
      await makeDue(ids.tenantB, photo.id);
    }
    expect(await run({ maxAttempts: 2 })).toMatchObject({ claimed: 0, exhaustedTotal: 1 });
    expect(logs.some((entry) => entry.object.code === "PHOTO_CLEANUP_EXHAUSTED")).toBe(true);
    expect(await run({ maxAttempts: 3 })).toMatchObject({ claimed: 1, purged: 1, exhaustedTotal: 0 });
    const done = await row(ids.tenantB, photo.id);
    expect(done).toMatchObject({ purge_attempts: 2, purge_failure: "unavailable" });
    expect(done.purged_at).not.toBeNull();
    // Depois de removida, o controle de limpeza não muda mais.
    expect(await sqlState(ids.tenantB, `UPDATE ${TABLE} SET purge_next_at = now() WHERE tenant_id = $1 AND id = $2`, [ids.tenantB, photo.id])).toBe("23514");
    await assertConsistent();
  });

  it("logs: só códigos, contagens e id da foto; nunca chave do objeto ou empresa", async () => {
    const text = JSON.stringify(logs);
    expect(logs.length).toBeGreaterThan(0);
    expect(text).not.toMatch(/tenants\//);
    expect(text).not.toContain(ids.tenantA);
    expect(text).not.toContain(ids.tenantB);
  });
});
