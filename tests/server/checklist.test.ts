import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { DatabaseQueryError, type Database, type DatabaseTransaction } from "../../server/src/infra/database/postgres.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import type { PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { CHECKLIST_CATALOG, CHECKLIST_ITEM_COUNT } from "../../server/src/modules/vistoria/checklist/checklist-catalog.ts";
import { parseSaveChecklistItem, summarizeChecklist } from "../../server/src/modules/vistoria/checklist/checklist-input.ts";
import {
  CHECKLIST_REPOSITORY_SQL,
  INSERT_CHECKLIST_ITEM_SQL,
  LIST_CHECKLIST_ITEMS_SQL,
  UPDATE_CHECKLIST_ITEM_SQL,
} from "../../server/src/modules/vistoria/checklist/checklist-repository.ts";
import { INSPECTION_CHECKLIST_ITEMS_URL, INSPECTION_CHECKLIST_URL } from "../../server/src/modules/vistoria/checklist/checklist.routes.ts";
import { GET_INSPECTION_SQL, LOCK_INSPECTION_SQL } from "../../server/src/modules/vistoria/inspections/inspection-repository.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.6.5 — checklist da vistoria SEM banco real: aplicação real (`buildApp` + `inject`), sessão do mecanismo
 * existente e um `Database` falso que guarda as respostas em memória e respeita escopo e versão. RLS, gatilhos,
 * FKs e concorrência no PostgreSQL real: checklist.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const TENANT_A = "00000000-0000-4000-8000-00000000000a";
const INSPECTION_ID = "00000000-0000-4000-8000-000000000201";
const OWNER = "00000000-0000-4000-8000-0000000000c9";
const URL_GET = INSPECTION_CHECKLIST_URL.replace(":id", INSPECTION_ID);
const URL_PUT = INSPECTION_CHECKLIST_ITEMS_URL.replace(":id", INSPECTION_ID);
const writeHeaders = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...writeHeaders, cookie, "x-torres-session": sessionIds.get(cookie)! });
const FIRST = { category: "ESTRUTURA", itemName: "Longarina dianteira" };

interface StoredRow {
  category: string;
  item_name: string;
  status: string;
  notes: string | null;
  row_version: number;
  updated_at: Date;
  updated_by: string;
}

function inspectionRow(overrides: Record<string, unknown> = {}) {
  return {
    id: INSPECTION_ID, number: 7, status: "DRAFT", inspection_type_id: null, responsible_account_id: OWNER, created_by_account_id: OWNER,
    inspection_date: null, inspection_time: null, location: null, client_name: null, client_document: null, client_phone: null,
    client_email: null, plate: null, chassis: null, renavam: null, brand: null, model: null, version: null, color: null, fuel: null,
    manufacture_year: null, model_year: null, mileage: null, situation: null, row_version: 3, status_before_archive: null,
    created_at: new Date("2026-12-08T12:00:00.000Z"), updated_at: new Date("2026-12-08T12:00:00.000Z"), ...overrides,
  };
}

/** Banco falso com as respostas em memória. Conta como o PostgreSQL: escopo do responsável, chave única do item e UPDATE pela versão. */
function fakeDatabase(options: { inspection?: ReturnType<typeof inspectionRow> | null } = {}) {
  const inspection = options.inspection === undefined ? inspectionRow() : options.inspection;
  const rows = new Map<string, StoredRow>();
  const statements: Array<{ text: string; values: unknown[] | undefined }> = [];
  const key = (category: unknown, name: unknown) => `${String(category)}::${String(name)}`;
  const db: Database = {
    query: vi.fn(async () => {
      throw new Error("db.query não deve ser usado pelas rotas de empresa");
    }),
    transaction: vi.fn(async <T>(work: (tx: DatabaseTransaction) => Promise<T>) => {
      const tx: DatabaseTransaction = {
        query: async (text: string, values?: unknown[]) => {
          statements.push({ text, values });
          const result = (found: unknown[]) => ({ rows: found, rowCount: found.length }) as never;
          if (text === SET_TENANT_CONTEXT_SQL) return result([{ set_config: values?.[0] }]);
          if (text === GET_INSPECTION_SQL || text === LOCK_INSPECTION_SQL) {
            const [tenant, id, responsible] = values as [string, string, string | null];
            const visible = inspection && tenant === TENANT_A && id === inspection.id && (responsible === null || responsible === inspection.responsible_account_id);
            return result(visible ? [inspection] : []);
          }
          if (text === LIST_CHECKLIST_ITEMS_SQL) return result([...rows.values()]);
          if (text === INSERT_CHECKLIST_ITEM_SQL) {
            const [, , category, name, status, notes, account] = values!;
            if (rows.has(key(category, name))) throw new DatabaseQueryError("23505"); // chave única
            const row: StoredRow = { category: String(category), item_name: String(name), status: String(status), notes: notes as string | null, row_version: 1, updated_at: new Date(), updated_by: String(account) };
            rows.set(key(category, name), row);
            return result([row]);
          }
          if (text === UPDATE_CHECKLIST_ITEM_SQL) {
            const [, , category, name, status, notes, account, version] = values!;
            const row = rows.get(key(category, name));
            if (!row || row.row_version !== version) return result([]);
            Object.assign(row, { status, notes, row_version: row.row_version + 1, updated_at: new Date(), updated_by: account });
            return result([row]);
          }
          throw new Error(`SQL inesperado no teste: ${text.slice(0, 60)}`);
        },
      };
      return work(tx);
    }) as Database["transaction"],
    ping: async () => undefined,
    close: async () => undefined,
  };
  return { db, rows, statements, inspection };
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const member = (session: SessionPrincipal, role: "SUPER_ADMIN" | "INSPECTOR"): PrincipalResolution => ({
  ok: true,
  principal: { type: "TENANT_MEMBER", accountId: session.accountId, sessionId: session.sessionId, tenantId: TENANT_A, membershipId: "00000000-0000-4000-8000-0000000000d1", role },
});

async function setup(database: Database | null) {
  const config = loadConfig(ENV);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const answers: PrincipalResolution[] = [];
  const principals: PrincipalLoader = { loadPrincipal: vi.fn(async (): Promise<PrincipalResolution> => answers.shift() ?? { ok: false, reason: "membership_not_found" }) };
  const app = await buildApp({ config, sessions, principals, database, logDestination: { write: () => undefined } });
  apps.push(app);
  const login = async (principalType: "TENANT_MEMBER" | "PLATFORM_ADMIN" = "TENANT_MEMBER") =>
    (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType })) as IssuedSession;
  const cookieOf = (issued: IssuedSession) => {
    const cookie = `${COOKIE}=${issued.token.reveal()}`;
    sessionIds.set(cookie, issued.principal.sessionId);
    return cookie;
  };
  /** Cada chamada é UMA requisição autenticada (o principal é consumido por requisição). */
  const as = async (role: "SUPER_ADMIN" | "INSPECTOR", requests = 1) => {
    const issued = await login();
    for (let i = 0; i < requests; i += 1) answers.push(member(issued.principal, role));
    return { cookie: cookieOf(issued), accountId: issued.principal.accountId };
  };
  return { app, answers, login, cookieOf, as };
}

const save = (overrides: Record<string, unknown> = {}) => ({ ...FIRST, status: "CONFORME", notes: null, rowVersion: 0, ...overrides });

describe("catálogo e regras", () => {
  it("8 categorias e 45 itens, sem repetição", () => {
    expect(CHECKLIST_CATALOG.map((category) => category.key)).toEqual(["ESTRUTURA", "PINTURA", "VIDROS", "IDENTIFICACAO", "MECANICA", "ELETRICA", "LATARIA", "DOCUMENTACAO"]);
    expect(CHECKLIST_ITEM_COUNT).toBe(45);
    const keys = CHECKLIST_CATALOG.flatMap((category) => category.items.map((item) => `${category.key}::${item.name}`));
    expect(new Set(keys).size).toBe(45);
    expect(Object.isFrozen(CHECKLIST_CATALOG) && Object.isFrozen(CHECKLIST_CATALOG[0]!.items)).toBe(true);
  });

  it("observação: aparada, CRLF vira LF, vazio vira NULL; quebra de linha aceita", () => {
    expect(parseSaveChecklistItem(save({ notes: "  linha 1\r\nlinha 2  " })).notes).toBe("linha 1\nlinha 2");
    expect(parseSaveChecklistItem(save({ notes: "   " })).notes).toBeNull();
    expect(parseSaveChecklistItem(save({ notes: "x".repeat(1000) })).notes).toHaveLength(1000);
  });

  it.each([
    [save({ category: "OUTRA" }), "/itemName"],
    [save({ itemName: "Item inventado" }), "/itemName"],
    [save({ category: "PINTURA" }), "/itemName"], // item de outra categoria
    [save({ status: "APROVADO" }), "/status"],
    [save({ notes: "x".repeat(1001) }), "/notes"],
    [save({ notes: "a\u0007b" }), "/notes"],
    [save({ rowVersion: -1 }), "/rowVersion"],
    [save({ rowVersion: 1.5 }), "/rowVersion"],
    [{ ...save(), tenantId: TENANT_A }, "/"],
    [{ ...save(), inspectionId: INSPECTION_ID }, "/"],
  ])("%j → 400 (%s), sem repetir o valor", (body, path) => {
    let error: unknown;
    try {
      parseSaveChecklistItem(body);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
    const details = (error as { details: Array<{ path: string }> }).details;
    expect(details.map((detail) => detail.path)).toContain(path);
    expect(JSON.stringify(details)).not.toMatch(/Item inventado|APROVADO|xxxx/);
    expect(JSON.stringify(details)).not.toContain("\\u0007");
  });

  it("completo: nenhum pendente e todo apontamento com observação (igual ao legado)", () => {
    expect(summarizeChecklist([])).toMatchObject({ total: 0, complete: false });
    expect(summarizeChecklist([{ status: "CONFORME", notes: null }, { status: "NA", notes: null }])).toMatchObject({ pending: 0, missingNotes: 0, complete: true });
    expect(summarizeChecklist([{ status: "PENDENTE", notes: null }, { status: "CONFORME", notes: null }])).toMatchObject({ pending: 1, complete: false });
    expect(summarizeChecklist([{ status: "NAO_CONFORME", notes: " " }, { status: "NAO_CONFORME", notes: "Amassada" }])).toMatchObject({
      naoConforme: 2,
      missingNotes: 1,
      complete: false,
    });
  });

  it("SQL do repositório: parametrizado, aceito pela guarda, empresa sempre filtrada, sem DELETE nem MAX", () => {
    for (const sql of CHECKLIST_REPOSITORY_SQL) {
      expect(inspectStatement(sql, "transaction"), sql).toBeNull();
      expect(sql, sql).toMatch(/tenant_id = \$1|VALUES \(\$1,/);
      expect(sql, sql).not.toMatch(/\$\{|\bMAX\s*\(|\bDELETE\b|\bTRUNCATE\b/i);
    }
    expect(UPDATE_CHECKLIST_ITEM_SQL).toMatch(/AND row_version = \$8/);
    // Sem ON CONFLICT: a vistoria fica bloqueada (FOR UPDATE) antes de ler e gravar.
    expect(INSERT_CHECKLIST_ITEM_SQL).not.toMatch(/ON CONFLICT/);
  });
});

describe("GET /inspections/:id/checklist", () => {
  it.each(["SUPER_ADMIN", "INSPECTOR"] as const)("%s: catálogo inteiro, sem resposta = PENDENTE versão 0, resumo; empresa da sessão", async (role) => {
    const fake = fakeDatabase();
    const { app, login, cookieOf, answers } = await setup(fake.db);
    const issued = await login();
    // INSPECTOR só vê as dele: a vistoria passa a ser desta conta.
    if (role === "INSPECTOR") fake.inspection!.responsible_account_id = issued.principal.accountId;
    answers.push(member(issued.principal, role));
    const response = await app.inject({ method: "GET", url: URL_GET, headers: { cookie: cookieOf(issued) } });
    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body).toMatchObject({ inspectionId: INSPECTION_ID, editable: true, summary: { total: 45, pending: 45, complete: false } });
    expect(body.categories).toHaveLength(8);
    expect(body.categories[0].items[0]).toEqual({ name: "Longarina dianteira", criteria: expect.any(String), status: "PENDENTE", notes: null, rowVersion: 0, updatedAt: null });
    expect(fake.statements[0]).toEqual({ text: SET_TENANT_CONTEXT_SQL, values: [TENANT_A] });
    expect(fake.statements.find((s) => s.text === LIST_CHECKLIST_ITEMS_SQL)!.values).toEqual([TENANT_A, INSPECTION_ID]);
  });

  it("INSPECTOR de outra vistoria, inexistente ou id inválido: 404/400 sem dados", async () => {
    const { app, as } = await setup(fakeDatabase().db);
    const inspector = await as("INSPECTOR");
    const other = await app.inject({ method: "GET", url: URL_GET, headers: { cookie: inspector.cookie } });
    expect(other.statusCode).toBe(404);
    expect(other.json()).toMatchObject({ error: { code: "INSPECTION_NOT_FOUND" } });
    const admin = await as("SUPER_ADMIN");
    expect((await app.inject({ method: "GET", url: INSPECTION_CHECKLIST_URL.replace(":id", "x"), headers: { cookie: admin.cookie } })).statusCode).toBe(400);
  });

  it("vistoria arquivada: leitura sim, edição não (editable false)", async () => {
    const { app, as } = await setup(fakeDatabase({ inspection: inspectionRow({ status: "ARCHIVED", status_before_archive: "DRAFT" }) }).db);
    const { cookie } = await as("SUPER_ADMIN");
    expect((await app.inject({ method: "GET", url: URL_GET, headers: { cookie } })).json()).toMatchObject({ editable: false });
  });

  it("sem sessão: 401; PLATFORM_ADMIN: 403; sem banco: 503", async () => {
    const { app, login, cookieOf, answers } = await setup(fakeDatabase().db);
    expect((await app.inject({ method: "GET", url: URL_GET })).statusCode).toBe(401);
    const platform = await login("PLATFORM_ADMIN");
    answers.push({ ok: true, principal: { type: "PLATFORM_ADMIN", accountId: platform.principal.accountId, sessionId: platform.principal.sessionId } });
    expect((await app.inject({ method: "GET", url: URL_GET, headers: { cookie: cookieOf(platform) } })).statusCode).toBe(403);
    const offline = await setup(null);
    const { cookie } = await offline.as("SUPER_ADMIN");
    expect((await offline.app.inject({ method: "GET", url: URL_GET, headers: { cookie } })).statusCode).toBe(503);
  });
});

describe("PUT /inspections/:id/checklist/items", () => {
  it("primeira resposta (versão 0) insere com empresa e conta da sessão; depois atualiza pela versão do item", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const { cookie, accountId } = await as("SUPER_ADMIN", 3);
    const first = await app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(cookie), payload: save({ status: "NAO_CONFORME", notes: " Amassada " }) });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ category: "ESTRUTURA", item: { name: "Longarina dianteira", status: "NAO_CONFORME", notes: "Amassada", rowVersion: 1 }, summary: { pending: 44, naoConforme: 1, missingNotes: 0 } });
    const insert = fake.statements.find((s) => s.text === INSERT_CHECKLIST_ITEM_SQL)!;
    expect(insert.values).toEqual([TENANT_A, INSPECTION_ID, "ESTRUTURA", "Longarina dianteira", "NAO_CONFORME", "Amassada", accountId]);

    const second = await app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(cookie), payload: save({ status: "CONFORME", notes: null, rowVersion: 1 }) });
    expect(second.json()).toMatchObject({ item: { status: "CONFORME", notes: null, rowVersion: 2 }, summary: { conforme: 1, naoConforme: 0 } });

    // A leitura devolve o gravado.
    const read = await app.inject({ method: "GET", url: URL_GET, headers: { cookie } });
    expect(read.json().categories[0].items[0]).toMatchObject({ status: "CONFORME", rowVersion: 2, updatedAt: expect.any(String) });
  });

  it("versão desatualizada (do item): 409 CHECKLIST_ITEM_VERSION_CONFLICT, nada sobrescrito", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("SUPER_ADMIN", 3);
    await app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(cookie), payload: save({ status: "CONFORME" }) });
    for (const rowVersion of [0, 7]) {
      const stale = await app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(cookie), payload: save({ status: "NA", rowVersion }) });
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ error: { code: "CHECKLIST_ITEM_VERSION_CONFLICT" } });
    }
    expect([...fake.rows.values()][0]).toMatchObject({ status: "CONFORME", row_version: 1 });
  });

  it("sem mudança efetiva: nenhuma escrita, mesma versão", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("SUPER_ADMIN", 2);
    // PENDENTE sem observação, versão 0: é o padrão, nada a gravar.
    const untouched = await app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(cookie), payload: save({ status: "PENDENTE" }) });
    expect(untouched.json()).toMatchObject({ item: { status: "PENDENTE", rowVersion: 0, updatedAt: null } });
    await app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(cookie), payload: save({ status: "PENDENTE", notes: "  " }) });
    expect(fake.statements.filter((s) => s.text === INSERT_CHECKLIST_ITEM_SQL || s.text === UPDATE_CHECKLIST_ITEM_SQL)).toEqual([]);
  });

  it.each([
    ["ARCHIVED", { status: "ARCHIVED", status_before_archive: "DRAFT" }],
    ["COMPLETED", { status: "COMPLETED" }],
  ])("vistoria %s: 409 INSPECTION_INVALID_STATE, sem escrita", async (_label, overrides) => {
    const fake = fakeDatabase({ inspection: inspectionRow(overrides) });
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("SUPER_ADMIN");
    const response = await app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(cookie), payload: save() });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: "INSPECTION_INVALID_STATE" } });
    expect(fake.rows.size).toBe(0);
  });

  it("INSPECTOR fora do escopo e vistoria inexistente: 404, sem escrita", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const inspector = await as("INSPECTOR");
    expect((await app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(inspector.cookie), payload: save() })).statusCode).toBe(404);
    const missing = await setup(fakeDatabase({ inspection: null }).db);
    const admin = await missing.as("SUPER_ADMIN");
    expect((await missing.app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(admin.cookie), payload: save() })).statusCode).toBe(404);
    expect(fake.rows.size).toBe(0);
  });

  it.each([
    [{ ...save(), tenantId: TENANT_A }],
    [{ ...save(), updatedByAccountId: OWNER }],
    [{ ...save(), rowVersion: "1" }],
    [{ ...save(), status: ["CONFORME"] }],
    [{ ...save(), notes: 12 }],
    [{ category: "ESTRUTURA", itemName: "Longarina dianteira", status: "CONFORME" }],
  ])("corpo fora do contrato %j: 400, sem consultar o banco", async (payload) => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("SUPER_ADMIN");
    const response = await app.inject({ method: "PUT", url: URL_PUT, headers: writeAs(cookie), payload });
    expect(response.statusCode).toBe(400);
    expect(fake.statements).toEqual([]);
  });

  it("sem CSRF ou sem a sessão declarada: recusado antes do banco", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("SUPER_ADMIN", 2);
    expect((await app.inject({ method: "PUT", url: URL_PUT, headers: { ...writeHeaders, cookie }, payload: save() })).statusCode).not.toBe(200);
    const { "x-torres-request": _csrf, ...noCsrf } = writeAs(cookie);
    expect((await app.inject({ method: "PUT", url: URL_PUT, headers: noCsrf, payload: save() })).statusCode).toBe(403);
    expect(fake.rows.size).toBe(0);
  });
});
