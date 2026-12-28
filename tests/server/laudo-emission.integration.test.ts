import { randomUUID } from "node:crypto";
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
import { CHECKLIST_CATALOG } from "../../server/src/modules/vistoria/checklist/checklist-catalog.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs } from "../../server/scripts/seed-dev-account-core.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { createSessionAdvisoryLock } from "../../server/src/infra/database/session-advisory-lock.ts";
import { LAUDO_RECONCILIATION_LOCK_KEY, laudoReconciliationExitCode, runLaudoReconciliation, type LaudoReconciliationSummary } from "../../server/src/modules/vistoria/laudos/laudo-reconciliation.ts";
import { buildVerificationCode } from "../../server/src/modules/vistoria/laudos/laudo-requirements.ts";
import { createR2PhotoStorage } from "../../server/src/infra/storage/r2-photo-storage.ts";
import type { PhotoStorage } from "../../server/src/infra/storage/photo-storage.ts";
import { createMemoryPhotoStorage } from "../helpers/memory-photo-storage.ts";
import { startPostgresFaultProxy } from "../helpers/postgres-fault-proxy.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * Bloco 4A — emissão interrompida e conciliação de laudos no PostgreSQL real (banco TEMPORÁRIO desta suíte).
 *
 * A API passa por um proxy TCP que derruba a conexão no COMMIT de verdade, antes ou depois de ele ser executado. A
 * conciliação roda com torres_maintenance (`options=-c role=torres_maintenance`), com a RLS e os gatilhos valendo.
 * O tempo das pendências é adiantado pelo dono, sem alterar gatilhos (sessão com session_replication_role não é usada).
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtbGF1ZG8tcDE2MTAtMTIzNDU2Nzg5";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Laudo-Ficticia-123";
const MAINTENANCE_OPTION = "-c role=torres_maintenance";
const RUNTIME_OPTION = "-c role=torres_runtime";
const NOTES = "Veículo sem avarias estruturais; pintura original.";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const webp = (shade: string) => sharp({ create: { width: 80, height: 60, channels: 3, background: shade } }).webp().toBuffer();

describe.skipIf(resolution.status === "absent")("emissão interrompida e conciliação de laudos (integração, banco temporário)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;
  let proxy: Awaited<ReturnType<typeof startPostgresFaultProxy>>;
  let maintenanceDb: Database;
  let passwordHash: string;
  const storage = createMemoryPhotoStorage();
  const logs: string[] = [];
  /** Código já usado: o INSERT do laudo falha DEPOIS de o PDF ser gravado, com o banco no ar. */
  let forcedCode: string | null = null;
  const reconciliationLogs: Record<string, unknown>[] = [];
  const recorder = (object: Record<string, unknown>) => void reconciliationLogs.push(object);
  const tag = Date.now();
  const ids = { tenantA: "", tenantB: "", adminA: "", inspector1: "", inspector2: "", adminB: "", type: "" };
  const emails = {
    adminA: `ld-admin-a-${tag}@exemplo.test`,
    inspector1: `ld-1-${tag}@exemplo.test`,
    inspector2: `ld-2-${tag}@exemplo.test`,
    adminB: `ld-admin-b-${tag}@exemplo.test`,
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
  async function addMember(email: string, tenantId: string, role: "SUPER_ADMIN" | "INSPECTOR"): Promise<string> {
    const id = randomUUID();
    await admin.query("INSERT INTO iam.accounts (id, email, password_hash, password_algo, status, password_changed_at) VALUES ($1, $2, $3, 'argon2id', 'active', now())", [id, email, passwordHash]);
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

  const route = (id: string, suffix: string) => `${INSPECTIONS_URL}/${id}${suffix}`;
  const assess = (cookie: string, id: string, payload: object) => app.inject({ method: "PUT", url: route(id, "/assessment"), headers: writeAs(cookie), payload });
  const complete = (cookie: string, id: string, rowVersion: number) => app.inject({ method: "POST", url: route(id, "/complete"), headers: writeAs(cookie), payload: { rowVersion } });
  const content = (cookie: string, id: string) => app.inject({ method: "GET", url: route(id, "/laudo/content"), headers: { cookie } });

  /** Rascunho pronto para concluir, criado pela API (com respostas do checklist inseridas pelo dono). */
  async function ready(cookie: string, tenantId: string, accountId: string, typeId: string | null = ids.type) {
    const created = await app.inject({
      method: "POST",
      url: INSPECTIONS_URL,
      headers: writeAs(cookie),
      payload: { inspectionTypeId: typeId, inspectionDate: "2026-12-20", clientName: "Cliente do Laudo", plate: "LDO1A23", chassis: "9BWZZZ377VT004251", brand: "Fiat", model: "Uno", situation: "PARTICULAR" },
    });
    expect(created.statusCode).toBe(201);
    const inspection = created.json() as { id: string; number: number; rowVersion: number };
    await asTenant(tenantId, async () => {
      for (const category of CHECKLIST_CATALOG) {
        for (const item of category.items) {
          await admin.query(
            "INSERT INTO vistoria.inspection_checklist_items (tenant_id, inspection_id, category, item_name, status, created_by_account_id, updated_by_account_id) VALUES ($1, $2, $3, $4, 'CONFORME', $5, $5)",
            [tenantId, inspection.id, category.key, item.name, accountId],
          );
        }
      }
    });
    const photo = await app.inject({ method: "POST", url: route(inspection.id, "/photos"), headers: writeAs(cookie), payload: { category: "DOC_VEICULO", mimeType: "image/webp", data: (await webp("#225577")).toString("base64") } });
    expect(photo.statusCode).toBe(201);
    expect((await assess(cookie, inspection.id, { opinion: "APROVADO", technicalNotes: NOTES, rowVersion: 0 })).statusCode).toBe(200);
    return inspection;
  }
  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "insp");
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    const runtime = await admin.query<{ can_set: boolean }>("SELECT pg_has_role(current_user, r.oid, 'SET') AS can_set FROM pg_roles r WHERE r.rolname = 'torres_runtime'");
    if (!runtime.rows[0]?.can_set) throw new Error("Pré-condição P1.5.1: SET do papel de teste para torres_runtime (docs/backend-database-roles.md).");
    await runMigrations({ config: loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!, direction: "up", logger: silent });
    proxy = await startPostgresFaultProxy({ host: String(temp.clientConfig.host), port: Number(temp.clientConfig.port) });
    maintenanceDb = createPostgresDatabase(
      loadConfig({ NODE_ENV: "test", DATABASE_URL: `${temp.url}?options=${encodeURIComponent(MAINTENANCE_OPTION)}`, DATABASE_TLS: "disable" }).database!,
      { logger: silent },
    );
    config = loadConfig({
      NODE_ENV: "test",
      API_LOG_LEVEL: "info",
      DATABASE_URL: `${temp.url.replace(/:\d+\//, `:${proxy.port}/`)}?options=${encodeURIComponent(RUNTIME_OPTION)}`,
      DATABASE_TLS: "disable",
      AUTH_VISTORIA_ORIGINS: ORIGIN,
      AUTH_RATE_LIMIT_HMAC_KEY: TEST_HMAC_KEY,
      AUTH_LOGIN_EMAIL_MAX: "1000",
      AUTH_LOGIN_IP_MAX: "100000",
      API_RATE_LIMIT_MAX: "100000",
    });
    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    const seed = async (args: string[]) => {
      const plan = buildSeedPlan(parseSeedArgs(args), passwordHash, () => randomUUID());
      await executeSeedPlan(admin, plan);
      return plan;
    };
    const a = await seed(["--email", emails.adminA, "--tenant", "Empresa LD A:SUPER_ADMIN"]);
    const b = await seed(["--email", emails.adminB, "--tenant", "Empresa LD B:SUPER_ADMIN"]);
    ids.tenantA = a.tenants[0]!.id;
    ids.tenantB = b.tenants[0]!.id;
    ids.adminA = a.account.id;
    ids.adminB = b.account.id;
    ids.inspector1 = await addMember(emails.inspector1, ids.tenantA, "INSPECTOR");
    ids.inspector2 = await addMember(emails.inspector2, ids.tenantA, "INSPECTOR");
    ids.type = await asTenant(ids.tenantA, async () => (await admin.query<{ id: string }>("INSERT INTO vistoria.inspection_types (tenant_id, name, price) VALUES ($1, 'Vistoria Cautelar', 350) RETURNING id", [ids.tenantA])).rows[0]!.id);
    app = await buildApp({
      config,
      logDestination: { write: (chunk: string) => void logs.push(chunk) },
      photoStorage: storage,
      laudoOptions: {
        outcomeCheckDelaysMs: [50, 100, 200],
        verificationCode: () => {
          const code = forcedCode ?? buildVerificationCode();
          forcedCode = null;
          return code;
        },
      },
    });
    for (const key of Object.keys(emails) as (keyof typeof emails)[]) cookies[key] = await login(emails[key]);
  }, 300_000);

  afterAll(async () => {
    try {
      await app?.close();
      await maintenanceDb?.close();
      await proxy?.close();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  }, 120_000);

  interface Emission { id: string; state: string; file_status: string | null; object_key: string; check_attempts: number; last_failure: string | null }
  const emissions = (inspectionId: string, tenantId = ids.tenantA) =>
    asTenant(tenantId, () => admin.query<Emission>("SELECT * FROM vistoria.inspection_laudo_emissions WHERE inspection_id = $1 ORDER BY created_at", [inspectionId])).then((result) => result.rows);
  const laudos = (inspectionId: string) =>
    asTenant(ids.tenantA, () => admin.query<{ id: string; object_key: string; sha256: string }>("SELECT id, object_key, sha256 FROM vistoria.inspection_laudos WHERE inspection_id = $1", [inspectionId])).then((result) => result.rows);
  const status = (inspectionId: string) =>
    asTenant(ids.tenantA, () => admin.query<{ status: string }>("SELECT status FROM vistoria.inspections WHERE id = $1", [inspectionId])).then((result) => result.rows[0]!.status);
  const draft = () => ready(cookies.inspector1, ids.tenantA, ids.inspector1);
  const files = (inspectionId: string) => [...storage.objects.keys()].filter((key) => key.includes(`/inspections/${inspectionId}/laudos/`));

  /** Envelhece as emissões e libera novas conferências. O gatilho protege created_at: só o dono o desliga, aqui. */
  async function age(): Promise<void> {
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions DISABLE TRIGGER inspection_laudo_emissions_before_write");
    for (const tenant of [ids.tenantA, ids.tenantB]) {
      await asTenant(tenant, () => admin.query("UPDATE vistoria.inspection_laudo_emissions SET created_at = now() - interval '2 hours', next_check_at = NULL"));
    }
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions ENABLE TRIGGER inspection_laudo_emissions_before_write");
  }
  const lock = () => createSessionAdvisoryLock({ key: LAUDO_RECONCILIATION_LOCK_KEY, clientConfig: { ...temp.clientConfig, options: MAINTENANCE_OPTION } });
  const reconcile = (stopRequested?: () => boolean, source: Pick<PhotoStorage, "get"> = storage): Promise<LaudoReconciliationSummary> =>
    runLaudoReconciliation(
      { db: maintenanceDb, storage: source, lock: lock(), logger: { info: recorder, warn: recorder, error: recorder }, ...(stopRequested ? { stopRequested } : {}) },
      { batchSize: 500, recheckSeconds: 86_400 },
    );
  /** Cliente R2 real, com o serviço simulado: `answer` decide a resposta; `undefined` = o objeto guardado, ou NoSuchKey. */
  const s3Error = (code: string, status: number) => new Response(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`, { status });
  const r2 = (answer: (key: string) => Response | undefined) =>
    createR2PhotoStorage({
      config: loadConfig({ NODE_ENV: "test", R2_ENDPOINT: "https://conta-exemplo.r2.cloudflarestorage.com", R2_BUCKET: "bucket-de-teste", R2_ACCESS_KEY_ID: "0123456789abcdef0123456789abcdef", R2_SECRET_ACCESS_KEY: "segredo-ficticio-de-teste-0123456789" }).photoStorage!,
      fetch: async (url) => {
        const key = decodeURIComponent(new URL(url).pathname.split("/").slice(2).join("/"));
        const stored = storage.objects.get(key);
        return answer(key) ?? (stored ? new Response(new Uint8Array(stored.body), { headers: { "content-type": stored.contentType } }) : s3Error("NoSuchKey", 404));
      },
    });
  /** Emissão que falha depois de gravar o PDF, com o banco no ar. */
  async function failAfterStore(inspection: { id: string; rowVersion: number }) {
    const [used] = await asTenant(ids.tenantA, () => admin.query<{ verification_code: string }>("SELECT verification_code FROM vistoria.inspection_laudos LIMIT 1")).then((result) => result.rows);
    forcedCode = used!.verification_code;
    return complete(cookies.inspector1, inspection.id, inspection.rowVersion);
  }
  const interrupted = async (inspectionId: string) => {
    const id = randomUUID();
    const key = `tenants/${ids.tenantA}/inspections/${inspectionId}/laudos/${id}.pdf`;
    await asTenant(ids.tenantA, () => admin.query("INSERT INTO vistoria.inspection_laudo_emissions (tenant_id, id, inspection_id, object_key, requested_by_account_id) VALUES ($1, $2, $3, $4, $5)", [ids.tenantA, id, inspectionId, key, ids.inspector1]));
    return { id, key };
  };

  /** COMMITs de uma emissão: sessão (se houver), registro da emissão e laudo. O do laudo é o que falha. */
  async function completeWithFault(kind: "loseCommit" | "loseCommitReply", inspection: { id: string; rowVersion: number }, alsoDown = false) {
    const hold = storage.holdNext("put");
    const completing = complete(cookies.inspector1, inspection.id, inspection.rowVersion);
    // Só depois de o PDF começar a ser gravado: o próximo COMMIT é o do laudo.
    await hold.reached;
    proxy.failCommit(kind, { alsoDown });
    hold.release();
    return completing;
  }

  it("COMMIT confirmado com resposta: laudo, arquivo e emissão confirmada", async () => {
    const inspection = await draft();
    expect((await complete(cookies.inspector1, inspection.id, inspection.rowVersion)).statusCode).toBe(200);
    const [laudo] = await laudos(inspection.id);
    expect(await emissions(inspection.id)).toMatchObject([{ id: laudo!.id, state: "confirmed", object_key: laudo!.object_key, file_status: null }]);
    expect(files(inspection.id)).toEqual([laudo!.object_key]);
  });

  it("COMMIT confirmado com a resposta PERDIDA: responde 200 com o laudo emitido; o PDF fica; repetir não duplica", async () => {
    const inspection = await draft();
    const response = await completeWithFault("loseCommitReply", inspection);
    expect(response.statusCode).toBe(200);
    const [laudo, ...others] = await laudos(inspection.id);
    expect(others).toEqual([]);
    expect(response.json().laudo.id).toBe(laudo!.id);
    expect(await status(inspection.id)).toBe("COMPLETED");
    expect(files(inspection.id)).toEqual([laudo!.object_key]);
    expect((await content(cookies.inspector1, inspection.id)).statusCode).toBe(200);
    expect((await complete(cookies.inspector1, inspection.id, inspection.rowVersion)).statusCode).toBe(409);
    expect(await laudos(inspection.id)).toHaveLength(1);
    expect(logs.join("")).toContain("LAUDO_COMMIT_UNCERTAIN");
  });

  it("COMMIT que não chegou ao servidor: não emitido, arquivo PRESERVADO e pendente; nova tentativa emite um só laudo", async () => {
    const inspection = await draft();
    const response = await completeWithFault("loseCommit", inspection);
    // O servidor pode levar um instante para notar a queda: "não emitido" ou "não sei", nunca sucesso.
    expect([500, 503]).toContain(response.statusCode);
    expect(["LAUDO_GENERATION_FAILED", "LAUDO_OUTCOME_UNKNOWN"]).toContain(response.json().error.code);
    expect([await status(inspection.id), await laudos(inspection.id)]).toEqual(["DRAFT", []]);
    expect(files(inspection.id)).toHaveLength(1);
    expect((await emissions(inspection.id)).map((row) => row.state)).toEqual(["pending"]);

    expect((await complete(cookies.inspector1, inspection.id, inspection.rowVersion)).statusCode).toBe(200);
    expect(await laudos(inspection.id)).toHaveLength(1);
    await age();
    expect(await reconcile()).toMatchObject({ status: "completed", orphaned: 1 });
    expect((await emissions(inspection.id)).map((row) => row.state).sort()).toEqual(["confirmed", "orphaned"]);
    expect(files(inspection.id)).toHaveLength(2);
  });

  it("COMMIT confirmado, resposta perdida e banco FORA na conferência: 503 sem afirmar nada; o PDF fica e o laudo existe", async () => {
    const inspection = await draft();
    const response = await completeWithFault("loseCommitReply", inspection, true);
    proxy.setDown(false);
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("LAUDO_OUTCOME_UNKNOWN");
    const [laudo] = await laudos(inspection.id);
    expect(files(inspection.id)).toEqual([laudo!.object_key]);
    expect(await status(inspection.id)).toBe("COMPLETED");
    const download = await content(cookies.inspector1, inspection.id);
    expect(download.statusCode).toBe(200);
  });

  it("processo morto entre gravar o PDF e confirmar: pendente enquanto a emissão está viva; depois, órfão preservado", async () => {
    const inspection = await draft();
    const id = randomUUID();
    const key = `tenants/${ids.tenantA}/inspections/${inspection.id}/laudos/${id}.pdf`;
    const insert = "INSERT INTO vistoria.inspection_laudo_emissions (tenant_id, id, inspection_id, object_key, requested_by_account_id) VALUES ($1, $2, $3, $4, $5)";
    await asTenant(ids.tenantA, () => admin.query(insert, [ids.tenantA, id, inspection.id, key, ids.inspector1]));
    await age();
    const issuer = new pg.Client(temp.clientConfig);
    await issuer.connect();
    await issuer.query("BEGIN");
    await issuer.query(SET_TENANT_CONTEXT_SQL, [ids.tenantA]);
    await issuer.query("SELECT 1 FROM vistoria.inspection_laudo_emissions WHERE id = $1 FOR UPDATE", [id]);
    storage.objects.set(key, { body: Buffer.from("%PDF-1.3 gravado antes da queda"), contentType: "application/pdf" });
    // Emissão ainda bloqueada por quem emite: a conciliação não toca nela.
    expect(await reconcile()).toMatchObject({ status: "completed", orphaned: 0, discarded: 0 });
    expect((await emissions(inspection.id))[0]!.state).toBe("pending");
    await issuer.end(); // processo morto: o servidor desfaz a transação
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(await reconcile()).toMatchObject({ orphaned: 1 });
    expect((await emissions(inspection.id))[0]!.state).toBe("orphaned");
    expect(storage.objects.has(key)).toBe(true);
    // Repetir não muda nada; a emissão apurada não pode mais virar laudo.
    expect(await reconcile()).toMatchObject({ orphaned: 0, discarded: 0, confirmed: 0 });
  });

  it("processo morto antes de gravar o PDF: descartada, sem arquivo; armazenamento fora não decide nada", async () => {
    const inspection = await draft();
    const id = randomUUID();
    const key = `tenants/${ids.tenantA}/inspections/${inspection.id}/laudos/${id}.pdf`;
    await asTenant(ids.tenantA, () =>
      admin.query("INSERT INTO vistoria.inspection_laudo_emissions (tenant_id, id, inspection_id, object_key, requested_by_account_id) VALUES ($1, $2, $3, $4, $5)", [ids.tenantA, id, inspection.id, key, ids.inspector1]),
    );
    await reconcile();
    expect((await emissions(inspection.id))[0]!.state).toBe("pending"); // recente: não é apurada
    await age();
    storage.failNext("get", "unavailable");
    expect(await reconcile()).toMatchObject({ failures: 1, discarded: 0, orphaned: 0 });
    expect((await emissions(inspection.id))[0]).toMatchObject({ state: "pending", last_failure: "unavailable" });
    await reconcile();
    expect((await emissions(inspection.id))[0]!.state).toBe("pending"); // espera o intervalo
    await age();
    expect(await reconcile()).toMatchObject({ discarded: 1 });
  });

  it("laudo sem arquivo ou adulterado: sinalizado, laudo intacto; restaurado o original, volta a ok", async () => {
    const inspection = await draft();
    expect((await complete(cookies.inspector1, inspection.id, inspection.rowVersion)).statusCode).toBe(200);
    const [laudo] = await laudos(inspection.id);
    const original = storage.objects.get(laudo!.object_key)!;
    const fileStatus = async () => (await emissions(inspection.id))[0]!.file_status;

    await reconcile();
    expect(await fileStatus()).toBe("ok");
    await asTenant(ids.tenantA, () => admin.query("UPDATE vistoria.inspection_laudo_emissions SET file_checked_at = now() - interval '2 days' WHERE id = $1", [laudo!.id]));
    storage.objects.delete(laudo!.object_key);
    expect((await reconcile()).totals).toMatchObject({ missing: 1, corrupt: 0 });
    expect(await fileStatus()).toBe("missing");
    storage.objects.set(laudo!.object_key, { body: Buffer.from("%PDF-1.3 outro"), contentType: "application/pdf" });
    expect((await reconcile()).totals).toMatchObject({ missing: 0, corrupt: 1 });
    expect(await laudos(inspection.id)).toEqual([laudo]);
    storage.objects.set(laudo!.object_key, original);
    expect((await reconcile()).totals).toMatchObject({ missing: 0, corrupt: 0 });
    expect(await fileStatus()).toBe("ok");
  });

  it("duas conciliações ao mesmo tempo: uma trabalha, a outra é ignorada; parada pedida interrompe sem apurar", async () => {
    const held = lock();
    expect(await held.tryAcquire()).toBe(true);
    expect((await reconcile()).status).toBe("skipped");
    await held.release();
    expect(await reconcile(() => true)).toMatchObject({ status: "aborted", abortReason: "interrupted" });
    expect((await reconcile()).status).toBe("completed");
  });

  it("R2 mal configurado ou instável: nada vira discarded nem missing; corrigido, a mesma pendência é apurada", async () => {
    const issued = await draft();
    expect((await complete(cookies.inspector1, issued.id, issued.rowVersion)).statusCode).toBe(200);
    const inspection = await draft();
    await interrupted(inspection.id);
    const states = async () => [(await emissions(inspection.id))[0]!.state, (await emissions(issued.id))[0]!.file_status];
    const cases: Array<[string, (key: string) => Response | undefined, Record<string, unknown>]> = [
      ["bucket inexistente", () => s3Error("NoSuchBucket", 404), { status: "aborted", abortReason: "storage_rejected" }],
      ["bucket errado, mas existente", () => s3Error("NoSuchKey", 404), { status: "aborted", abortReason: "storage_unverified" }],
      ["endpoint errado: 404 de outro serviço", () => new Response("<html>not found</html>", { status: 404 }), { status: "aborted", abortReason: "storage_rejected" }],
      ["endpoint errado: página com 200", () => new Response("<html>ok</html>", { headers: { "content-type": "text/html" } }), { status: "aborted", abortReason: "storage_rejected" }],
      ["credencial recusada", () => s3Error("SignatureDoesNotMatch", 403), { status: "aborted", abortReason: "storage_rejected" }],
      ["erro temporário", () => s3Error("InternalError", 500), { discarded: 0, orphaned: 0 }],
      ["falha ao comprovar o bucket", (key) => (key.includes("/photos/") ? s3Error("SlowDown", 503) : undefined), { discarded: 0, orphaned: 0 }],
    ];
    for (const [label, answer, expected] of cases) {
      await age();
      const summary = await reconcile(undefined, r2(answer));
      expect(summary, label).toMatchObject({ ...expected, discarded: 0, orphaned: 0 });
      expect(summary.failures, label).toBeGreaterThan(0);
      const [pending, fileStatus] = await states();
      expect(pending, label).toBe("pending");
      expect(fileStatus, label).not.toBe("missing");
      expect(fileStatus, label).not.toBe("corrupt");
    }
    await age();
    expect(await reconcile(undefined, r2(() => undefined)), "corrigido").toMatchObject({ status: "completed", discarded: 1, failures: 0 });
    expect(await states()).toEqual(["discarded", "ok"]);
  });

  it("falha depois de gravar o PDF: o banco confirma que não há laudo e só então o arquivo sai; a conciliação simultânea não interfere", async () => {
    const inspection = await draft();
    const hold = storage.holdNext("delete");
    const failing = failAfterStore(inspection);
    await hold.reached;
    // A remoção está em andamento, com a emissão bloqueada: outra conexão não a reserva, e a conciliação passa adiante.
    const [locked] = await asTenant(ids.tenantA, () => admin.query("SELECT id FROM vistoria.inspection_laudo_emissions WHERE inspection_id = $1 FOR UPDATE SKIP LOCKED", [inspection.id])).then((result) => [result.rows]);
    expect(locked).toEqual([]);
    expect(await reconcile()).toMatchObject({ status: "completed", orphaned: 0, discarded: 0 });
    hold.release();
    expect((await failing).statusCode).toBe(500);
    expect((await emissions(inspection.id)).map((row) => row.state)).toEqual(["discarded"]);
    expect(files(inspection.id)).toEqual([]);
    // Idempotente: repetir emite um só laudo.
    expect((await complete(cookies.inspector1, inspection.id, inspection.rowVersion)).statusCode).toBe(200);
    expect([await laudos(inspection.id), files(inspection.id)].map((list) => list.length)).toEqual([1, 1]);
  });

  it("banco fora do ar depois de gravar o PDF: nada é removido; a pendência fica e depois é apurada", async () => {
    const inspection = await draft();
    const hold = storage.holdNext("put");
    const completing = complete(cookies.inspector1, inspection.id, inspection.rowVersion);
    await hold.reached;
    proxy.setDown(true);
    hold.release();
    const response = await completing;
    proxy.setDown(false);
    expect(response.statusCode).toBeGreaterThanOrEqual(500);
    expect(files(inspection.id)).toHaveLength(1);
    expect((await emissions(inspection.id)).map((row) => row.state)).toEqual(["pending"]);
    expect(storage.calls.filter((call) => call.op === "delete" && call.key.includes(`/inspections/${inspection.id}/laudos/`))).toEqual([]);
    await age();
    expect(await reconcile()).toMatchObject({ status: "completed", orphaned: 1 });
    expect(files(inspection.id)).toHaveLength(1);
  });

  it("corrida: outra transação confirma o laudo entre a falha e a remoção → o PDF é preservado", async () => {
    const inspection = await draft();
    const hold = storage.holdNext("put");
    const failing = failAfterStore(inspection);
    await hold.reached;
    const [emission] = await emissions(inspection.id);
    const rival = new pg.Client(temp.clientConfig);
    await rival.connect();
    try {
      await rival.query("BEGIN");
      await rival.query(SET_TENANT_CONTEXT_SQL, [ids.tenantA]);
      // Na fila da mesma linha ANTES do descarte: recebe o bloqueio assim que a emissão que falhou é desfeita.
      const queued = rival.query("SELECT 1 FROM vistoria.inspection_laudo_emissions WHERE id = $1 FOR UPDATE", [emission!.id]);
      await new Promise((resolve) => setTimeout(resolve, 150));
      hold.release();
      await queued;
      await rival.query(
        `INSERT INTO vistoria.inspection_laudos (tenant_id, id, inspection_id, laudo_number, verification_code, content_digest, object_key, size_bytes, sha256, issued_by_account_id)
         VALUES ($1, $2, $3, 'TV-2026-000998', $4, $5, $6, 10, $5, $7)`,
        [ids.tenantA, emission!.id, inspection.id, buildVerificationCode(), "d".repeat(64), emission!.object_key, ids.inspector1],
      );
      await rival.query("UPDATE vistoria.inspection_laudo_emissions SET state = 'confirmed' WHERE id = $1", [emission!.id]);
      await rival.query("COMMIT");
    } finally {
      await rival.end();
    }
    expect((await failing).statusCode).toBe(500);
    expect(files(inspection.id)).toEqual([emission!.object_key]);
    expect((await emissions(inspection.id)).map((row) => row.state)).toEqual(["confirmed"]);
    expect(logs.join("")).toContain("LAUDO_FILE_PRESERVED");
    storage.objects.delete(emission!.object_key);
    await reconcile();
    expect((await emissions(inspection.id))[0]!.file_status).toBe("missing");
    // Deixa o laudo fictício desta corrida fora da contagem dos testes seguintes.
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions DISABLE TRIGGER USER");
    await asTenant(ids.tenantA, () => admin.query("UPDATE vistoria.inspection_laudo_emissions SET file_status = 'ok', file_checked_at = now(), next_check_at = NULL WHERE id = $1", [emission!.id]));
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions ENABLE TRIGGER USER");
  });

  it("armazenamento recusa a remoção: o descarte é desfeito e a emissão continua pendente", async () => {
    const inspection = await draft();
    storage.failNext("delete", "unavailable");
    expect((await failAfterStore(inspection)).statusCode).toBe(500);
    expect((await emissions(inspection.id)).map((row) => row.state)).toEqual(["pending"]);
    expect(files(inspection.id)).toHaveLength(1);
    await age();
    expect(await reconcile()).toMatchObject({ orphaned: 1 });
  });

  it("laudo histórico sem emissão: apontado em toda execução, código 2; laudo e PDF intactos, nenhuma emissão criada", async () => {
    const inspection = await draft();
    expect((await complete(cookies.inspector1, inspection.id, inspection.rowVersion)).statusCode).toBe(200);
    const [laudo] = await laudos(inspection.id);
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions NO FORCE ROW LEVEL SECURITY");
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions DISABLE TRIGGER USER");
    const [removed] = (await admin.query<Record<string, unknown>>("DELETE FROM vistoria.inspection_laudo_emissions WHERE id = $1 RETURNING *", [laudo!.id])).rows;
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions ENABLE TRIGGER USER");
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions FORCE ROW LEVEL SECURITY");
    for (let run = 0; run < 2; run += 1) {
      reconciliationLogs.length = 0;
      const summary = await reconcile();
      expect(summary).toMatchObject({ status: "completed", totals: { untracked: 1 } });
      expect(laudoReconciliationExitCode(summary)).toBe(2);
      expect(reconciliationLogs).toContainEqual({ code: "LAUDO_WITHOUT_EMISSION", laudoId: laudo!.id });
    }
    expect(await laudos(inspection.id)).toEqual([laudo]);
    expect(files(inspection.id)).toEqual([laudo!.object_key]);
    expect(await emissions(inspection.id)).toEqual([]);
    expect((await content(cookies.inspector1, inspection.id)).statusCode).toBe(200);
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions DISABLE TRIGGER USER");
    const columns = Object.keys(removed!);
    await asTenant(ids.tenantA, () => admin.query(`INSERT INTO vistoria.inspection_laudo_emissions (${columns.join(", ")}) VALUES (${columns.map((_, index) => `$${index + 1}`).join(", ")})`, Object.values(removed!)));
    await admin.query("ALTER TABLE vistoria.inspection_laudo_emissions ENABLE TRIGGER USER");
    expect((await reconcile()).totals).toMatchObject({ untracked: 0 });
  });

  it("banco recusa contradição, volta de estado e exclusão; a conciliação nunca apagou arquivo; papéis só com o mínimo", async () => {
    const attempt = (text: string, values: unknown[]) =>
      maintenanceDb
        .transaction(async (tx) => {
          await tx.query(SET_TENANT_CONTEXT_SQL, [ids.tenantA]);
          return (await tx.query(text, values)).rowCount;
        })
        .catch((error: { code?: string }) => error.code);
    const one = (state: string) => asTenant(ids.tenantA, () => admin.query<{ id: string }>("SELECT id FROM vistoria.inspection_laudo_emissions WHERE state = $1 LIMIT 1", [state])).then((result) => result.rows[0]!.id);
    const set = "UPDATE vistoria.inspection_laudo_emissions SET state = $2 WHERE id = $1";
    expect(await attempt(set, [await one("confirmed"), "orphaned"])).toBe("PG_23514");
    expect(await attempt(set, [await one("orphaned"), "confirmed"])).toBe("PG_23514");
    expect(await attempt("DELETE FROM vistoria.inspection_laudo_emissions WHERE id = $1", [await one("orphaned")])).toBe("PG_42501");
    expect(await attempt("SELECT verification_code FROM vistoria.inspection_laudos WHERE id = $1", [await one("confirmed")])).toBe("PG_42501");
    // As únicas remoções de PDF foram as da própria emissão, de laudos que não existem.
    const deleted = storage.calls.filter((call) => call.op === "delete" && call.key.includes("/laudos/")).map((call) => call.key);
    expect(await asTenant(ids.tenantA, () => admin.query("SELECT id FROM vistoria.inspection_laudos WHERE object_key = ANY ($1::text[])", [deleted])).then((result) => result.rows)).toEqual([]);
    const probe = new pg.Client({ ...temp.clientConfig, options: RUNTIME_OPTION });
    await probe.connect();
    try {
      expect((await probe.query("SELECT count(*)::int AS n FROM vistoria.inspection_laudo_emissions")).rows[0].n).toBe(0);
      expect(await probe.query("UPDATE vistoria.inspection_laudo_emissions SET file_status = 'ok'").catch((error: { code?: string }) => error.code)).toBe("42501");
    } finally {
      await probe.end();
    }
    expect(logs.join("\n")).not.toContain("tenants/");
  });
});
