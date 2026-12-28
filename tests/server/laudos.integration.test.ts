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
import { CHECKLIST_CATALOG } from "../../server/src/modules/vistoria/checklist/checklist-catalog.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { buildVerificationCode } from "../../server/src/modules/vistoria/laudos/laudo-requirements.ts";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs } from "../../server/scripts/seed-dev-account-core.ts";
import { createMemoryPhotoStorage } from "../helpers/memory-photo-storage.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.6.10 — laudo e conclusão no PostgreSQL real (banco TEMPORÁRIO criado e removido por esta suíte; nunca torres_dev).
 *
 * A API roda com o papel de EXECUÇÃO (`options=-c role=torres_runtime`): a conclusão funciona só com os privilégios
 * concedidos à API, com a RLS ENABLE + FORCE e os gatilhos valendo. A conexão administrativa (dono do banco
 * temporário) prepara dados que a API não grava (tipo, respostas em massa do checklist) e confere o banco.
 * Armazenamento: o adaptador em memória (sem R2).
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtbGF1ZG8tcDE2MTAtMTIzNDU2Nzg5";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Laudo-Ficticia-123";
const RUNTIME_OPTION = "-c role=torres_runtime";
const NOTES = "Veículo sem avarias estruturais; pintura original.";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const webp = (shade: string) => sharp({ create: { width: 80, height: 60, channels: 3, background: shade } }).webp().toBuffer();

describe.skipIf(resolution.status === "absent")("laudo e conclusão no PostgreSQL (integração, banco temporário, papel da API)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;
  let passwordHash: string;
  const storage = createMemoryPhotoStorage();
  const logs: string[] = [];
  /** Próximo código de verificação forçado (para provocar falha no banco depois de gravar o PDF). */
  let forcedCode: string | null = null;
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
  /** SQLSTATE de uma instrução do dono, no contexto da empresa, SEMPRE desfeita (nada fica). */
  async function ownerState(tenantId: string, text: string, values: unknown[] = []): Promise<string> {
    await admin.query("BEGIN");
    try {
      await admin.query(SET_TENANT_CONTEXT_SQL, [tenantId]);
      const result = await admin.query(text, values);
      return `ok:${result.rowCount}`;
    } catch (error) {
      return (error as { code?: string }).code ?? "?";
    } finally {
      await admin.query("ROLLBACK");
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
  const overview = (cookie: string, id: string) => app.inject({ method: "GET", url: route(id, "/laudo"), headers: { cookie } });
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
  const laudoRows = (tenantId: string, inspectionId: string) => asTenant(tenantId, () => admin.query("SELECT * FROM vistoria.inspection_laudos WHERE inspection_id = $1", [inspectionId])).then((result) => result.rows);
  const inspectionRow = (tenantId: string, id: string) => asTenant(tenantId, () => admin.query("SELECT status, row_version, status_before_archive FROM vistoria.inspections WHERE id = $1", [id])).then((result) => result.rows[0]);
  const laudoObjects = () => [...storage.objects.keys()].filter((key) => key.includes("/laudos/"));

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "insp");
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    const runtime = await admin.query<{ can_set: boolean }>("SELECT pg_has_role(current_user, r.oid, 'SET') AS can_set FROM pg_roles r WHERE r.rolname = 'torres_runtime'");
    if (!runtime.rows[0]?.can_set) throw new Error("Pré-condição P1.5.1: SET do papel de teste para torres_runtime (docs/backend-database-roles.md).");
    await runMigrations({ config: loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!, direction: "up", logger: silent });
    config = loadConfig({
      NODE_ENV: "test",
      API_LOG_LEVEL: "info",
      DATABASE_URL: `${temp.url}?options=${encodeURIComponent(RUNTIME_OPTION)}`,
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
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  }, 120_000);

  it("pré-condições: banco temporário; torres_runtime só com o mínimo nas tabelas novas; RLS ligada e forçada", async () => {
    expect(temp.name).toMatch(/^torres_insptest_[0-9a-f]{12}$/);
    const privilege = async (check: string) => (await admin.query(`SELECT ${check} AS ok`)).rows[0].ok as boolean;
    for (const [table, granted, denied] of [
      ["vistoria.inspection_assessments", ["SELECT", "INSERT", "UPDATE"], ["DELETE", "TRUNCATE"]],
      ["vistoria.inspection_laudos", ["SELECT", "INSERT"], ["UPDATE", "DELETE", "TRUNCATE"]],
    ] as const) {
      for (const privilegeName of granted) expect(await privilege(`has_table_privilege('torres_runtime', '${table}', '${privilegeName}')`), `${table} ${privilegeName}`).toBe(true);
      for (const privilegeName of denied) expect(await privilege(`has_table_privilege('torres_runtime', '${table}', '${privilegeName}')`), `${table} ${privilegeName}`).toBe(false);
    }
    const rls = await admin.query(
      "SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'vistoria' AND c.relname IN ('inspection_assessments', 'inspection_laudos') ORDER BY 1",
    );
    expect(rls.rows).toEqual([
      { relname: "inspection_assessments", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "inspection_laudos", relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });

  it("conclusão completa: laudo registrado com o PDF guardado e conferido, vistoria COMPLETED, evento `completed`; relatório continua", async () => {
    const inspection = await ready(cookies.inspector1, ids.tenantA, ids.inspector1);
    const before = await overview(cookies.inspector1, inspection.id);
    expect(before.json().requirements).toEqual({ ready: true, missing: [] });

    const response = await complete(cookies.inspector1, inspection.id, inspection.rowVersion);
    expect(response.statusCode).toBe(200);
    const { laudo, inspection: completed } = response.json();
    expect(completed).toMatchObject({ id: inspection.id, status: "COMPLETED", rowVersion: inspection.rowVersion + 1 });

    const [row] = await laudoRows(ids.tenantA, inspection.id);
    expect(row).toMatchObject({
      id: laudo.id,
      tenant_id: ids.tenantA,
      laudo_number: laudo.laudoNumber,
      verification_code: laudo.verificationCode,
      content_digest: laudo.contentDigest,
      object_key: `tenants/${ids.tenantA}/inspections/${inspection.id}/laudos/${laudo.id}.pdf`,
      sha256: laudo.sha256,
      issued_by_account_id: ids.inspector1,
    });
    const stored = storage.objects.get(row.object_key)!;
    expect(createHash("sha256").update(stored.body).digest("hex")).toBe(row.sha256);
    const events = await asTenant(ids.tenantA, () => admin.query("SELECT event, from_status, to_status, changed_fields, row_version FROM vistoria.inspection_events WHERE inspection_id = $1 AND event = 'completed'", [inspection.id]));
    expect(events.rows).toEqual([{ event: "completed", from_status: "DRAFT", to_status: "COMPLETED", changed_fields: [], row_version: inspection.rowVersion + 1 }]);

    const downloaded = await content(cookies.inspector1, inspection.id);
    expect(downloaded.statusCode).toBe(200);
    expect(downloaded.rawPayload.equals(stored.body)).toBe(true);
    expect((await app.inject({ method: "GET", url: route(inspection.id, "/report"), headers: { cookie: cookies.inspector1 } })).statusCode).toBe(200);
    expect(logs.join("\n")).not.toContain("tenants/");
  });

  it("depois de concluída: API recusa tudo (409); o banco recusa alterar o laudo, a avaliação, emitir outro e excluir", async () => {
    const inspection = await ready(cookies.inspector1, ids.tenantA, ids.inspector1);
    expect((await complete(cookies.inspector1, inspection.id, inspection.rowVersion)).statusCode).toBe(200);
    const version = inspection.rowVersion + 1;
    for (const response of [
      await app.inject({ method: "PATCH", url: route(inspection.id, ""), headers: writeAs(cookies.inspector1), payload: { rowVersion: version, clientName: "Outro" } }),
      await assess(cookies.inspector1, inspection.id, { opinion: "REPROVADO", technicalNotes: NOTES, rowVersion: 1 }),
      await app.inject({ method: "PUT", url: route(inspection.id, "/checklist/items"), headers: writeAs(cookies.inspector1), payload: { category: "ESTRUTURA", itemName: "Longarina dianteira", status: "NA", notes: null, rowVersion: 1 } }),
      await complete(cookies.inspector1, inspection.id, version),
    ]) {
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("INSPECTION_INVALID_STATE");
    }
    // Sem política de UPDATE/DELETE, a RLS esconde as linhas (0 afetadas); se chegasse a uma, o gatilho recusaria (23001).
    const [laudoBefore] = await laudoRows(ids.tenantA, inspection.id);
    expect(["ok:0", "23001"]).toContain(await ownerState(ids.tenantA, "UPDATE vistoria.inspection_laudos SET sha256 = $2 WHERE inspection_id = $1", [inspection.id, "c".repeat(64)]));
    expect(["ok:0", "23001"]).toContain(await ownerState(ids.tenantA, "DELETE FROM vistoria.inspection_laudos WHERE inspection_id = $1", [inspection.id]));
    expect(await laudoRows(ids.tenantA, inspection.id)).toEqual([laudoBefore]);
    expect(await ownerState(ids.tenantA, "UPDATE vistoria.inspection_assessments SET opinion = 'REPROVADO' WHERE inspection_id = $1", [inspection.id])).toBe("23514");
    expect(await ownerState(ids.tenantA, "TRUNCATE vistoria.inspection_laudos")).toBe("23001");
    expect(await ownerState(ids.tenantA, "UPDATE vistoria.inspections SET status = 'DRAFT' WHERE id = $1", [inspection.id])).toBe("23514");
  });

  it("gatilho: DRAFT → COMPLETED direto no banco só com laudo, avaliação completa e foto (o resto é recusado)", async () => {
    const draft = await ready(cookies.inspector1, ids.tenantA, ids.inspector1);
    // Sem laudo emitido.
    expect(await ownerState(ids.tenantA, "UPDATE vistoria.inspections SET status = 'COMPLETED' WHERE id = $1", [draft.id])).toBe("23514");
    // Com laudo inserido na mesma transação, mas a avaliação apagada (observações curtas): recusado também.
    const laudoId = randomUUID();
    const insertLaudo = `INSERT INTO vistoria.inspection_laudos (tenant_id, id, inspection_id, laudo_number, verification_code, content_digest, object_key, size_bytes, sha256, issued_by_account_id)
      VALUES ($1, $2, $3, 'TV-2026-000999', $4, $5, $6, 10, $5, $7)`;
    const laudoValues = [ids.tenantA, laudoId, draft.id, buildVerificationCode(), "d".repeat(64), `tenants/${ids.tenantA}/inspections/${draft.id}/laudos/${laudoId}.pdf`, ids.inspector1];
    await admin.query("BEGIN");
    try {
      await admin.query(SET_TENANT_CONTEXT_SQL, [ids.tenantA]);
      const refusedWithoutEmission = await admin.query("SAVEPOINT s").then(() => admin.query(insertLaudo, laudoValues)).then(() => "ok", (error: { message?: string }) => error.message);
      expect(refusedWithoutEmission).toBe("Laudo exige a emissão registrada e pendente.");
      await admin.query("ROLLBACK TO SAVEPOINT s");
      await admin.query("INSERT INTO vistoria.inspection_laudo_emissions (tenant_id, id, inspection_id, object_key, requested_by_account_id) VALUES ($1, $2, $3, $4, $5)", [ids.tenantA, laudoId, draft.id, laudoValues[5], ids.inspector1]);
      await admin.query(insertLaudo, laudoValues);
      await admin.query("UPDATE vistoria.inspection_assessments SET technical_notes = 'curta' WHERE inspection_id = $1", [draft.id]);
      const refused = await admin.query("UPDATE vistoria.inspections SET status = 'COMPLETED' WHERE id = $1", [draft.id]).then(
        () => "ok",
        (error: { code?: string }) => error.code,
      );
      expect(refused).toBe("23514");
    } finally {
      await admin.query("ROLLBACK");
    }
    // Chave do laudo fora do formato: recusada (gatilho da emissão ou CHECK, o mesmo código).
    expect(await ownerState(ids.tenantA, insertLaudo, [...laudoValues.slice(0, 5), `tenants/${ids.tenantB}/inspections/${draft.id}/laudos/${laudoId}.pdf`, ids.inspector1])).toBe("23514");
  });

  it("concorrência: duas conclusões da mesma versão → uma 200 e uma 409, um laudo e um PDF; edição durante a conclusão espera e é recusada", async () => {
    const inspection = await ready(cookies.inspector1, ids.tenantA, ids.inspector1);
    const objectsBefore = laudoObjects().length;
    const [first, second] = await Promise.all([complete(cookies.inspector1, inspection.id, inspection.rowVersion), complete(cookies.adminA, inspection.id, inspection.rowVersion)]);
    expect([first.statusCode, second.statusCode].sort()).toEqual([200, 409]);
    expect(await laudoRows(ids.tenantA, inspection.id)).toHaveLength(1);
    expect(laudoObjects().length).toBe(objectsBefore + 1);

    const other = await ready(cookies.inspector1, ids.tenantA, ids.inspector1);
    const hold = storage.holdNext("put");
    const completing = complete(cookies.inspector1, other.id, other.rowVersion);
    await hold.reached;
    const editing = app.inject({ method: "PATCH", url: route(other.id, ""), headers: writeAs(cookies.inspector1), payload: { rowVersion: other.rowVersion, clientName: "Mudou durante" } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    hold.release();
    const [done, edited] = await Promise.all([completing, editing]);
    expect(done.statusCode).toBe(200);
    expect(edited.statusCode).toBe(409);
    expect((await inspectionRow(ids.tenantA, other.id)).status).toBe("COMPLETED");
  });

  it("escopo: outro vistoriador e outra empresa → 404 em tudo; SUPER_ADMIN conclui a do vistoriador; RLS esconde os laudos de outra empresa", async () => {
    const inspection = await ready(cookies.inspector1, ids.tenantA, ids.inspector1);
    for (const cookie of [cookies.inspector2, cookies.adminB]) {
      for (const response of [
        await overview(cookie, inspection.id),
        await assess(cookie, inspection.id, { opinion: "REPROVADO", technicalNotes: NOTES, rowVersion: 1 }),
        await complete(cookie, inspection.id, inspection.rowVersion),
        await content(cookie, inspection.id),
      ]) {
        expect(response.statusCode).toBe(404);
        expect(response.json().error.code).toBe("INSPECTION_NOT_FOUND");
      }
    }
    const done = await complete(cookies.adminA, inspection.id, inspection.rowVersion);
    expect(done.statusCode).toBe(200);
    expect((await laudoRows(ids.tenantA, inspection.id))[0].issued_by_account_id).toBe(ids.adminA);
    expect(await laudoRows(ids.tenantB, inspection.id)).toEqual([]);
    const probe = new pg.Client({ ...temp.clientConfig, options: RUNTIME_OPTION });
    await probe.connect();
    try {
      expect((await probe.query("SELECT count(*)::int AS n FROM vistoria.inspection_laudos")).rows[0].n).toBe(0);
      expect((await probe.query("SELECT count(*)::int AS n FROM vistoria.inspection_assessments")).rows[0].n).toBe(0);
    } finally {
      await probe.end();
    }
  });

  it("falhas: armazenamento fora → nada concluído; banco falha DEPOIS de gravar o PDF → transação desfeita e arquivo removido", async () => {
    const inspection = await ready(cookies.inspector1, ids.tenantA, ids.inspector1);
    const objectsBefore = laudoObjects();
    storage.failNext("put", "unavailable");
    const refused = await complete(cookies.inspector1, inspection.id, inspection.rowVersion);
    expect(refused.statusCode).toBe(503);
    expect(refused.json().error.code).toBe("LAUDO_STORAGE_UNAVAILABLE");
    expect((await inspectionRow(ids.tenantA, inspection.id)).status).toBe("DRAFT");
    expect(await laudoRows(ids.tenantA, inspection.id)).toEqual([]);
    expect(laudoObjects()).toEqual(objectsBefore);

    // Código de verificação já usado: o INSERT do laudo falha (UNIQUE) depois de o PDF ter sido gravado.
    const [existing] = (await asTenant(ids.tenantA, () => admin.query("SELECT verification_code FROM vistoria.inspection_laudos LIMIT 1"))).rows;
    forcedCode = existing.verification_code;
    const collided = await complete(cookies.inspector1, inspection.id, inspection.rowVersion);
    expect(collided.statusCode).toBe(500);
    expect((await inspectionRow(ids.tenantA, inspection.id)).status).toBe("DRAFT");
    expect(await laudoRows(ids.tenantA, inspection.id)).toEqual([]);
    expect(laudoObjects()).toEqual(objectsBefore);
    const puts = storage.calls.filter((call) => call.op === "put" && call.key.includes(`/inspections/${inspection.id}/laudos/`));
    expect(puts.length).toBeGreaterThanOrEqual(1);
    for (const put of puts) expect(storage.objects.has(put.key)).toBe(false);

    expect((await complete(cookies.inspector1, inspection.id, inspection.rowVersion)).statusCode).toBe(200);
  });

  it("concluída com laudo arquiva e desarquiva (volta a COMPLETED); o laudo continua disponível", async () => {
    const inspection = await ready(cookies.inspector1, ids.tenantA, ids.inspector1);
    expect((await complete(cookies.inspector1, inspection.id, inspection.rowVersion)).statusCode).toBe(200);
    const version = inspection.rowVersion + 1;
    const archived = await app.inject({ method: "POST", url: route(inspection.id, "/archive"), headers: writeAs(cookies.inspector1), payload: { rowVersion: version } });
    expect(archived.statusCode).toBe(200);
    expect(await inspectionRow(ids.tenantA, inspection.id)).toMatchObject({ status: "ARCHIVED", status_before_archive: "COMPLETED" });
    expect((await content(cookies.inspector1, inspection.id)).statusCode).toBe(200);
    const restored = await app.inject({ method: "POST", url: route(inspection.id, "/unarchive"), headers: writeAs(cookies.inspector1), payload: { rowVersion: version + 1 } });
    expect(restored.statusCode).toBe(200);
    expect((await inspectionRow(ids.tenantA, inspection.id)).status).toBe("COMPLETED");
  });
});
