import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import type { TDocumentDefinitions } from "pdfmake/interfaces.js";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { renderReportPdf } from "../../server/src/modules/vistoria/reports/report-renderer.ts";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs } from "../../server/scripts/seed-dev-account-core.ts";
import { createMemoryPhotoStorage } from "../helpers/memory-photo-storage.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.6.9 — relatório em PDF no PostgreSQL real (banco TEMPORÁRIO criado e removido por esta suíte; nunca torres_dev).
 *
 * A API roda com o papel de EXECUÇÃO (`options=-c role=torres_runtime`): o relatório funciona só com os privilégios
 * já concedidos à API, com a RLS ENABLE + FORCE valendo. A conexão administrativa só prepara dados que a API não
 * grava (tipo de vistoria, nome da empresa) e confere o banco. Armazenamento: o adaptador em memória (sem R2).
 *
 * A definição do documento é capturada (a impressão continua real) para conferir os DADOS do banco no relatório.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtcmVsYXRvcmlvLXAxNjktMTIzNDU2";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Relatorio-Ficticia-123";
const RUNTIME_OPTION = "-c role=torres_runtime";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const webp = (shade: string) => sharp({ create: { width: 80, height: 60, channels: 3, background: shade } }).webp().toBuffer();
const imagesIn = (pdf: Buffer) => pdf.toString("latin1").match(/\/Subtype \/Image/g)?.length ?? 0;

/** Todo texto da definição capturada (conteúdo, cabeçalho e rodapé). */
function textsOf(definition: TDocumentDefinitions): string {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") out.push(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) if (["text", "stack", "columns", "table", "body"].includes(key)) walk(value);
    }
  };
  walk(definition.content);
  walk((definition.header as (page: number, count: number) => unknown)(1, 1));
  walk((definition.footer as (page: number, count: number) => unknown)(1, 1));
  return out.join("\n");
}

describe.skipIf(resolution.status === "absent")("relatório em PDF no PostgreSQL (integração, banco temporário, papel da API)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;
  let passwordHash: string;
  const storage = createMemoryPhotoStorage();
  const definitions: TDocumentDefinitions[] = [];
  const logs: string[] = [];
  const tag = Date.now();
  const ids = { tenantA: "", tenantB: "", adminA: "", inspector1: "", inspector2: "", adminB: "", type: "" };
  const emails = {
    adminA: `rl-admin-a-${tag}@exemplo.test`,
    inspector1: `rl-1-${tag}@exemplo.test`,
    inspector2: `rl-2-${tag}@exemplo.test`,
    adminB: `rl-admin-b-${tag}@exemplo.test`,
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
  const create = async (cookie: string, payload: Record<string, unknown> = {}) => {
    const response = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string; number: number; rowVersion: number };
  };
  const upload = async (cookie: string, id: string, category: string, shade: string) => {
    const response = await app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${id}/photos`, headers: writeAs(cookie), payload: { category, mimeType: "image/webp", data: (await webp(shade)).toString("base64") } });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string };
  };
  const answer = async (cookie: string, id: string, itemName: string, status: string, notes: string | null = null) => {
    const response = await app.inject({ method: "PUT", url: `${INSPECTIONS_URL}/${id}/checklist/items`, headers: writeAs(cookie), payload: { category: "ESTRUTURA", itemName, status, notes, rowVersion: 0 } });
    expect(response.statusCode).toBe(200);
  };
  const report = (cookie: string, id: string) => app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/report`, headers: { cookie } });

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "insp");
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    const runtime = await admin.query<{ can_set: boolean }>("SELECT pg_has_role(current_user, r.oid, 'SET') AS can_set FROM pg_roles r WHERE r.rolname = 'torres_runtime'");
    if (!runtime.rows[0]?.can_set) throw new Error("Pré-condição P1.5.1: SET do papel de teste para torres_runtime (docs/backend-database-roles.md).");
    const ownerConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" });
    await runMigrations({ config: ownerConfig.database!, direction: "up", logger });
    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: `${temp.url}?options=${encodeURIComponent(RUNTIME_OPTION)}`,
      DATABASE_TLS: "disable",
      // Em NODE_ENV=test o padrão é "silent": sem isto, nenhum log da API chega à coleção conferida abaixo.
      API_LOG_LEVEL: "info",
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
    const a = await seed(["--email", emails.adminA, "--tenant", "Empresa RL A:SUPER_ADMIN"]);
    const b = await seed(["--email", emails.adminB, "--tenant", "Empresa RL B:SUPER_ADMIN"]);
    ids.tenantA = a.tenants[0]!.id;
    ids.tenantB = b.tenants[0]!.id;
    ids.adminA = a.account.id;
    ids.adminB = b.account.id;
    ids.inspector1 = await addMember(emails.inspector1, ids.tenantA, "INSPECTOR");
    ids.inspector2 = await addMember(emails.inspector2, ids.tenantA, "INSPECTOR");
    await admin.query("UPDATE tenancy.tenants SET display_name = 'Vistorias Relatório Ltda' WHERE id = $1", [ids.tenantA]);
    ids.type = await asTenant(ids.tenantA, async () =>
      (await admin.query<{ id: string }>("INSERT INTO vistoria.inspection_types (tenant_id, name, price) VALUES ($1, 'Vistoria Cautelar Completa', 350) RETURNING id", [ids.tenantA])).rows[0]!.id,
    );
    app = await buildApp({
      config,
      logDestination: { write: (chunk: string) => void logs.push(chunk) },
      photoStorage: storage,
      reportOptions: {
        render: async (definition) => {
          definitions.push(definition);
          return renderReportPdf(definition);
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

  it("pré-condições: banco temporário; a API usa torres_runtime (sem superusuário, BYPASSRLS nem dono); RLS forçada nas tabelas lidas", async () => {
    expect(temp.name).toMatch(/^torres_insptest_[0-9a-f]{12}$/);
    const probe = new pg.Client({ ...temp.clientConfig, options: RUNTIME_OPTION });
    await probe.connect();
    try {
      const role = await probe.query("SELECT current_user AS who, r.rolsuper, r.rolbypassrls FROM pg_roles r WHERE r.rolname = current_user");
      expect(role.rows[0]).toEqual({ who: "torres_runtime", rolsuper: false, rolbypassrls: false });
      // Sem contexto de empresa, o papel da API não vê fotos, vistorias nem tipos.
      for (const table of ["vistoria.inspection_photos", "vistoria.inspections", "vistoria.inspection_types", "vistoria.inspection_checklist_items"]) {
        expect((await probe.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n, table).toBe(0);
      }
    } finally {
      await probe.end();
    }
  });

  it("dados do banco no relatório: vistoria, veículo, cliente, tipo, empresa, checklist e fotos; PDF válido", async () => {
    const created = await create(cookies.inspector1, {
      inspectionTypeId: ids.type,
      inspectionDate: "2026-12-20",
      inspectionTime: "09:15",
      location: "Pátio Central",
      clientName: "Cliente Relatório PG",
      clientDocument: "123.456.789-09",
      plate: "PGR1A23",
      chassis: "9BWZZZ377VT004251",
      brand: "Fiat",
      model: "Uno",
      manufactureYear: 2018,
      modelYear: 2019,
      mileage: 120345,
      situation: "LEILAO",
    });
    await answer(cookies.inspector1, created.id, "Longarina dianteira", "CONFORME");
    await answer(cookies.inspector1, created.id, "Longarina traseira", "NAO_CONFORME", "Reparo com solda aparente");
    await upload(cookies.inspector1, created.id, "DOC_VEICULO", "#102030");
    await upload(cookies.inspector1, created.id, "AVARIA", "#405060");
    await upload(cookies.inspector1, created.id, "AVARIA", "#708090");
    // Tipo desativado depois: o relatório continua mostrando o nome.
    await asTenant(ids.tenantA, () => admin.query("UPDATE vistoria.inspection_types SET is_active = false WHERE id = $1", [ids.type]));

    const response = await report(cookies.inspector1, created.id);
    expect(response.statusCode).toBe(200);
    expect(response.headers).toMatchObject({ "content-type": "application/pdf", "cache-control": "private, no-store", "content-disposition": `attachment; filename="relatorio-vistoria-${created.number}.pdf"` });
    const pdf = response.rawPayload;
    expect((await PDFDocument.load(pdf)).getTitle()).toBe(`Relatório de vistoria nº ${created.number}`);
    expect(imagesIn(pdf)).toBe(3);

    const text = textsOf(definitions.at(-1)!);
    for (const expected of [
      `Relatório de vistoria nº ${created.number}`,
      "Vistorias Relatório Ltda",
      "Vistoria Cautelar Completa",
      "Rascunho",
      "Leilão",
      "20/12/2026",
      "09:15",
      "Pátio Central",
      "Cliente Relatório PG",
      "123.456.789-09",
      "PGR1A23",
      "9BWZZZ377VT004251",
      "Fiat",
      "Uno",
      "120.345 km",
      "Conforme",
      "Não conforme",
      "Reparo com solda aparente",
      "Documento do veículo",
      "Registro de avaria (1 de 2)",
      "Registro de avaria (2 de 2)",
      "3 fotografias registradas.",
    ]) {
      expect(text, expected).toContain(expected);
    }
    for (const internal of [ids.tenantA, ids.inspector1, ids.type, created.id, "tenants/"]) expect(text).not.toContain(internal);
  });

  it("escopo: SUPER_ADMIN da empresa gera; outro vistoriador e outra empresa recebem 404 sem leitura de fotos; vistoria sem fotos sai sem imagens", async () => {
    const created = await create(cookies.inspector1, { clientName: "Só do vistoriador 1" });
    await upload(cookies.inspector1, created.id, "DOC_VEICULO", "#112233");
    expect((await report(cookies.adminA, created.id)).statusCode).toBe(200);
    const reads = storage.calls.filter((call) => call.op === "get").length;
    for (const cookie of [cookies.inspector2, cookies.adminB]) {
      const denied = await report(cookie, created.id);
      expect(denied.statusCode).toBe(404);
      expect(denied.json().error.code).toBe("INSPECTION_NOT_FOUND");
    }
    expect(storage.calls.filter((call) => call.op === "get")).toHaveLength(reads);

    const ofB = await create(cookies.adminB, { clientName: "Da empresa B" });
    expect((await report(cookies.adminA, ofB.id)).statusCode).toBe(404);
    const own = await report(cookies.adminB, ofB.id);
    expect(own.statusCode).toBe(200);
    expect(imagesIn(own.rawPayload)).toBe(0);
    const text = textsOf(definitions.at(-1)!);
    expect(text).toContain("Nenhuma fotografia registrada nesta vistoria.");
    expect(text).toContain("Nenhum item do checklist foi respondido.");
    expect(text).not.toContain("Vistorias Relatório Ltda");
  });

  it("foto ausente no armazenamento e foto excluída: a ausente vira aviso; a excluída não entra; logs sem chave", async () => {
    const created = await create(cookies.inspector1);
    const kept = await upload(cookies.inspector1, created.id, "DOC_VEICULO", "#aa0000");
    const gone = await upload(cookies.inspector1, created.id, "EXT_FRENTE_COMPLETA", "#00aa00");
    const removed = await upload(cookies.inspector1, created.id, "AVARIA", "#0000aa");
    expect((await app.inject({ method: "DELETE", url: `${INSPECTIONS_URL}/${created.id}/photos/${removed.id}`, headers: writeAs(cookies.inspector1), payload: {} })).statusCode).toBe(204);
    const goneKey = (await asTenant(ids.tenantA, () => admin.query("SELECT object_key FROM vistoria.inspection_photos WHERE id = $1", [gone.id]))).rows[0].object_key as string;
    storage.objects.delete(goneKey);

    const logsBefore = logs.length;
    const response = await report(cookies.inspector1, created.id);
    expect(response.statusCode).toBe(200);
    expect(imagesIn(response.rawPayload)).toBe(1);
    const text = textsOf(definitions.at(-1)!);
    expect(text).toContain("2 fotografias registradas; 1 indisponível no momento da geração deste relatório.");
    expect(text).not.toContain("Registro de avaria");
    expect(kept.id).toBeTruthy();
    // Exatamente UM aviso neste relatório: o da foto ausente (a excluída não entra nem gera aviso).
    const generated = logs.slice(logsBefore).join("\n");
    const warnings = logs.slice(logsBefore).filter((line) => line.includes("REPORT_PHOTO_UNAVAILABLE"));
    expect(warnings).toHaveLength(1);
    // O evento leva o campo photoId, mascarado pela higienização dos logs da API (UUID = sequência longa).
    expect(warnings[0]).toContain('"photoId":"[REDACTED]"');
    expect(warnings[0]).toMatch(/"reason":"not_found"/);
    for (const id of [gone.id, removed.id]) expect(generated).not.toContain(id);
    // Sem chave do objeto, empresa, e-mail ou conta nos logs.
    for (const key of ["tenants/", goneKey]) expect(logs.join("\n")).not.toContain(key);
    for (const sensitive of [ids.tenantA, ids.inspector1, emails.inspector1]) expect(generated).not.toContain(sensitive);
  });
});
