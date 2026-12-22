import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { DatabaseQueryError, type Database, type DatabaseTransaction } from "../../server/src/infra/database/postgres.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import type { PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import {
  escapeLikePattern,
  filledColumns,
  parseCreateInspection,
  parseListInspections,
} from "../../server/src/modules/vistoria/inspections/inspection-input.ts";
import {
  ACTIVE_TYPE_EXISTS_SQL,
  COUNT_INSPECTIONS_SQL,
  GET_INSPECTION_SQL,
  INSERT_CREATED_EVENT_SQL,
  INSERT_INSPECTION_SQL,
  INSPECTION_REPOSITORY_SQL,
  NEXT_NUMBER_SQL,
} from "../../server/src/modules/vistoria/inspections/inspection-repository.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.4.4.3 — vistorias SEM banco real: aplicação real (`buildApp` + `inject`),
 * sessão do mecanismo existente (banco falso em memória), identidade controlada
 * pelo teste e um `Database` falso que responde por instrução e registra tudo.
 * Isolamento, RLS, FKs compostas, concorrência e rollback no PostgreSQL real:
 * inspections.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const TENANT_A = "00000000-0000-4000-8000-00000000000a";
const TYPE_ID = "00000000-0000-4000-8000-000000000101";
const INSPECTION_ID = "00000000-0000-4000-8000-000000000201";
const OTHER_ACCOUNT = "00000000-0000-4000-8000-0000000000c9";
const writeHeaders = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
/** Id público da sessão de cada cookie: toda escrita precisa declará-lo. */
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...writeHeaders, cookie, "x-torres-session": sessionIds.get(cookie)! });

interface Logged {
  text: string;
  values: unknown[] | undefined;
}

function row(overrides: Record<string, unknown> = {}) {
  return {
    id: INSPECTION_ID,
    number: 7,
    status: "DRAFT",
    inspection_type_id: null,
    responsible_account_id: OTHER_ACCOUNT,
    created_by_account_id: OTHER_ACCOUNT,
    inspection_date: null,
    inspection_time: null,
    location: null,
    client_name: null,
    client_document: null,
    client_phone: null,
    client_email: null,
    plate: null,
    chassis: null,
    renavam: null,
    brand: null,
    model: null,
    version: null,
    color: null,
    fuel: null,
    manufacture_year: null,
    model_year: null,
    mileage: null,
    situation: null,
    row_version: 1,
    created_at: new Date("2026-12-08T12:00:00.000Z"),
    updated_at: new Date("2026-12-08T12:00:00.000Z"),
    ...overrides,
  };
}

/** Banco falso: só `transaction`; responde por instrução. */
function fakeDatabase(options: { typeActive?: boolean; found?: boolean; failOn?: string; total?: number } = {}) {
  const transactions: Logged[][] = [];
  const db: Database = {
    query: vi.fn(async () => {
      throw new Error("db.query não deve ser usado pelas rotas de empresa");
    }),
    transaction: vi.fn(async <T>(work: (tx: DatabaseTransaction) => Promise<T>) => {
      const log: Logged[] = [];
      transactions.push(log);
      const tx: DatabaseTransaction = {
        query: async (text: string, values?: unknown[]) => {
          log.push({ text, values });
          if (text === options.failOn) throw new DatabaseQueryError("23505");
          const result = (rows: unknown[]) => ({ rows, rowCount: rows.length }) as never;
          if (text === SET_TENANT_CONTEXT_SQL) return result([{ set_config: values?.[0] }]);
          if (text === ACTIVE_TYPE_EXISTS_SQL) return result(options.typeActive === false ? [] : [{ "?column?": 1 }]);
          if (text === NEXT_NUMBER_SQL) return result([{ last_number: 7 }]);
          if (text === INSERT_INSPECTION_SQL) {
            const v = values!;
            return result([
              row({
                responsible_account_id: v[2],
                created_by_account_id: v[2],
                inspection_type_id: v[3],
                inspection_date: v[4],
                inspection_time: v[5] === null ? null : `${v[5]}${String(v[5]).length === 5 ? ":00" : ""}`,
                location: v[6],
                client_name: v[7],
                plate: v[11],
                chassis: v[12],
                manufacture_year: v[19],
                situation: v[22],
              }),
            ]);
          }
          if (text === INSERT_CREATED_EVENT_SQL) return result([]);
          if (text === GET_INSPECTION_SQL) return result(options.found === false ? [] : [row()]);
          if (text === COUNT_INSPECTIONS_SQL) return result([{ total: options.total ?? 1 }]);
          return result([row()]);
        },
      };
      return work(tx);
    }) as Database["transaction"],
    ping: async () => undefined,
    close: async () => undefined,
  };
  return { db, transactions };
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(database: Database | null = fakeDatabase().db) {
  const config = loadConfig(ENV);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const answers: PrincipalResolution[] = [];
  const principals: PrincipalLoader = {
    loadPrincipal: vi.fn(async (): Promise<PrincipalResolution> => answers.shift() ?? { ok: false, reason: "membership_not_found" }),
  };
  const app = await buildApp({ config, sessions, principals, database, logDestination: { write: () => undefined } });
  apps.push(app);
  const login = async (principalType: "TENANT_MEMBER" | "PLATFORM_ADMIN" = "TENANT_MEMBER") =>
    (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType })) as IssuedSession;
  const cookieOf = (issued: IssuedSession) => {
    const cookie = `${COOKIE}=${issued.token.reveal()}`;
    sessionIds.set(cookie, issued.principal.sessionId);
    return cookie;
  };
  /** Sessão autenticada com o papel indicado; devolve o cookie e a conta. */
  const as = async (role: "SUPER_ADMIN" | "INSPECTOR") => {
    const issued = await login();
    answers.push(member(issued.principal, role));
    return { cookie: cookieOf(issued), accountId: issued.principal.accountId };
  };
  return { app, answers, login, cookieOf, as };
}

const member = (session: SessionPrincipal, role: "SUPER_ADMIN" | "INSPECTOR"): PrincipalResolution => ({
  ok: true,
  principal: {
    type: "TENANT_MEMBER",
    accountId: session.accountId,
    sessionId: session.sessionId,
    tenantId: TENANT_A,
    membershipId: "00000000-0000-4000-8000-0000000000d1",
    role,
  },
});

describe("entrada: validação e normalização (Zod)", () => {
  it("rascunho vazio: todos os campos NULL (nada de placeholder)", () => {
    const input = parseCreateInspection({});
    expect(Object.values(input).every((value) => value === null)).toBe(true);
    expect(Object.keys(input)).toHaveLength(20);
    expect(filledColumns(input)).toEqual([]);
  });

  it("normaliza: textos aparados, vazio → NULL, placa/chassi/RENAVAM compactos e em maiúsculas, e-mail minúsculo", () => {
    const input = parseCreateInspection({
      clientName: "  Maria da Silva  ",
      location: "   ",
      plate: " abc-1d23 ",
      chassis: "9bw zzz 377 vt004251",
      renavam: "0012.345.678-9",
      clientEmail: " Maria@Exemplo.TEST ",
      brand: "",
    });
    expect(input).toMatchObject({
      clientName: "Maria da Silva",
      location: null,
      plate: "ABC1D23",
      chassis: "9BWZZZ377VT004251",
      renavam: "00123456789",
      clientEmail: "maria@exemplo.test",
      brand: null,
    });
    expect(filledColumns(input)).toEqual(["chassis", "client_email", "client_name", "plate", "renavam"]);
  });

  it("placa antiga, Mercosul e formatos legados curtos são aceitos; chassi sem exigir VIN de 17", () => {
    for (const plate of ["ABC1234", "ABC1D23", "AB123", "X1"]) expect(parseCreateInspection({ plate }).plate, plate).toBe(plate);
    expect(parseCreateInspection({ chassis: "ABC123" }).chassis).toBe("ABC123");
  });

  it.each([
    [{ plate: "ABCD1234567" }, "/plate"],
    [{ plate: "ÁBC1234" }, "/plate"],
    [{ chassis: "A".repeat(18) }, "/chassis"],
    [{ renavam: "12A" }, "/renavam"],
    [{ inspectionDate: "2026-02-30" }, "/inspectionDate"],
    [{ inspectionDate: "1989-12-31" }, "/inspectionDate"],
    [{ inspectionDate: "08/12/2026" }, "/inspectionDate"],
    [{ inspectionTime: "24:00" }, "/inspectionTime"],
    [{ manufactureYear: 1899 }, "/manufactureYear"],
    [{ modelYear: 2101 }, "/modelYear"],
    [{ mileage: -1 }, "/mileage"],
    [{ mileage: 1.5 }, "/mileage"],
    [{ situation: "NOVO" }, "/situation"],
    [{ clientEmail: "sem-arroba" }, "/clientEmail"],
    [{ clientName: "x".repeat(201) }, "/clientName"],
    [{ clientName: "a\u0007b" }, "/clientName"],
    [{ inspectionTypeId: "nao-e-uuid" }, "/inspectionTypeId"],
    [{ tenantId: TENANT_A }, "/"],
    [{ status: "COMPLETED" }, "/"],
    [{ responsibleAccountId: OTHER_ACCOUNT }, "/"],
  ])("%j → 400 VALIDATION_ERROR (%s), sem repetir o valor", (body, path) => {
    let error: unknown;
    try {
      parseCreateInspection(body);
    } catch (caught) {
      error = caught;
    }
    expect(error).toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
    const details = (error as { details: { path: string; message: string }[] }).details;
    expect(details.map((detail) => detail.path)).toContain(path);
    for (const value of Object.values(body)) expect(JSON.stringify(details)).not.toContain(String(value));
  });

  it("listagem: padrões, limites e normalização da placa do filtro", () => {
    expect(parseListInspections({})).toEqual({
      limit: 25,
      offset: 0,
      sort: "createdAt",
      status: null,
      plate: null,
      plateMatch: "prefix",
      clientName: null,
      inspectionTypeId: null,
      // P1.6.6.1: período e pesquisa geral, ausentes por padrão.
      dateFrom: null,
      dateTo: null,
      q: null,
    });
    expect(parseListInspections({ plate: "abc-1", plateMatch: "exact", clientName: "  ana ", status: "DRAFT" })).toMatchObject({
      plate: "ABC1",
      plateMatch: "exact",
      clientName: "ana",
      status: "DRAFT",
    });
    for (const query of [{ limit: 0 }, { limit: 101 }, { offset: 10_001 }, { sort: "plate" }, { status: "CANCELED" }, { tenantId: TENANT_A }]) {
      expect(() => parseListInspections(query), JSON.stringify(query)).toThrow(/Requisição inválida/);
    }
  });

  it("curingas % e _ (e a própria barra) são escapados para ILIKE/LIKE", () => {
    expect(escapeLikePattern("50%_off\\x")).toBe("50\\%\\_off\\\\x");
    expect(escapeLikePattern("ana")).toBe("ana");
  });

  it("SQL do repositório: parametrizado e aceito pela guarda de transação", () => {
    for (const sql of INSPECTION_REPOSITORY_SQL) {
      expect(inspectStatement(sql, "transaction"), sql).toBeNull();
      expect(sql, sql).not.toMatch(/\$\{/);
      expect(sql, sql).not.toMatch(/\bMAX\s*\(/i);
    }
  });
});

describe("POST /api/v1/vistoria/inspections", () => {
  it.each(["SUPER_ADMIN", "INSPECTOR"] as const)("%s: rascunho com empresa, responsável e criador da SESSÃO; número do contador; evento na mesma transação", async (role) => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const { cookie, accountId } = await as(role);

    const response = await app.inject({
      method: "POST",
      url: INSPECTIONS_URL,
      headers: writeAs(cookie),
      payload: { clientName: " Cliente ", plate: "abc-1d23", inspectionTypeId: TYPE_ID, manufactureYear: 2020, situation: "PARTICULAR" },
    });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body).toMatchObject({
      number: 7,
      status: "DRAFT",
      responsibleAccountId: accountId,
      createdByAccountId: accountId,
      inspectionTypeId: TYPE_ID,
      clientName: "Cliente",
      plate: "ABC1D23",
      location: null,
      chassis: null,
      rowVersion: 1,
    });
    expect(Object.keys(body)).not.toContain("tenantId");

    // UMA transação: contexto → tipo → contador → vistoria → evento.
    expect(fake.transactions).toHaveLength(1);
    const [context, typeCheck, counter, insert, event] = fake.transactions[0]!;
    expect(context).toEqual({ text: SET_TENANT_CONTEXT_SQL, values: [TENANT_A] });
    expect(typeCheck).toEqual({ text: ACTIVE_TYPE_EXISTS_SQL, values: [TENANT_A, TYPE_ID] });
    expect(counter).toEqual({ text: NEXT_NUMBER_SQL, values: [TENANT_A] });
    expect(insert!.text).toBe(INSERT_INSPECTION_SQL);
    expect(insert!.values!.slice(0, 4)).toEqual([TENANT_A, 7, accountId, TYPE_ID]);
    expect(event).toEqual({
      text: INSERT_CREATED_EVENT_SQL,
      values: [TENANT_A, INSPECTION_ID, accountId, ["client_name", "inspection_type_id", "manufacture_year", "plate", "situation"]],
    });
    expect(JSON.stringify(event!.values)).not.toMatch(/Cliente|ABC1D23|2020/);
  });

  it.each([
    { tenantId: TENANT_A },
    { tenant_id: TENANT_A },
    { responsibleAccountId: OTHER_ACCOUNT },
    { createdByAccountId: OTHER_ACCOUNT },
    { status: "COMPLETED" },
    { status: "ARCHIVED" },
    { number: 1 },
    { plate: "ABCD-12345678" },
    { inspectionDate: "2026-13-01" },
  ])("%j → 400 sem abrir transação", async (payload) => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("INSPECTOR");
    const response = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(fake.transactions).toEqual([]);
  });

  it("tipo inexistente, inativo ou de outra empresa → 422, sem número nem vistoria", async () => {
    const fake = fakeDatabase({ typeActive: false });
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("SUPER_ADMIN");
    const response = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload: { inspectionTypeId: TYPE_ID } });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: "INSPECTION_TYPE_UNAVAILABLE" } });
    expect(fake.transactions[0]!.map((entry) => entry.text)).toEqual([SET_TENANT_CONTEXT_SQL, ACTIVE_TYPE_EXISTS_SQL]);
  });

  it("falha ao gravar o evento → 500 genérico (a transação é desfeita); nada de SQL ou dado na resposta", async () => {
    const fake = fakeDatabase({ failOn: INSERT_CREATED_EVENT_SQL });
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("INSPECTOR");
    const response = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload: { clientName: "Pessoa Sigilosa" } });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toMatch(/Pessoa Sigilosa|INSERT|inspection_events/);
  });

  it("sem tipo informado: nenhuma consulta de tipo; sem sessão → 401; PLATFORM_ADMIN → 403; sem CSRF → 403", async () => {
    const fake = fakeDatabase();
    const { app, as, login, cookieOf, answers } = await setup(fake.db);
    const { cookie } = await as("INSPECTOR");
    expect((await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload: {} })).statusCode).toBe(201);
    expect(fake.transactions[0]!.map((entry) => entry.text)).not.toContain(ACTIVE_TYPE_EXISTS_SQL);

    expect((await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeHeaders, payload: {} })).statusCode).toBe(401);
    const admin = await login("PLATFORM_ADMIN");
    answers.push({ ok: true, principal: { type: "PLATFORM_ADMIN", accountId: admin.principal.accountId, sessionId: admin.principal.sessionId } });
    expect((await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookieOf(admin)), payload: {} })).statusCode).toBe(403);
    const other = await as("INSPECTOR");
    expect(
      (await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: { "content-type": "application/json", cookie: other.cookie }, payload: {} })).statusCode,
    ).toBe(403);
  });

  it("sem a sessão declarada, com a de outra tela ou malformada: nenhuma transação é aberta", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("SUPER_ADMIN");
    const other = await as("INSPECTOR");
    const { "x-torres-session": mine, ...without } = writeAs(cookie);
    const post = (headers: Record<string, string>) => app.inject({ method: "POST", url: INSPECTIONS_URL, headers, payload: { clientName: "Não deve ficar" } });
    expect((await post(without)).statusCode).toBe(400);
    expect((await post({ ...without, "x-torres-session": sessionIds.get(other.cookie)! })).statusCode).toBe(409);
    expect((await post({ ...without, "x-torres-session": `${mine}x` })).statusCode).toBe(400);
    expect(fake.transactions).toEqual([]);
  });

  it("sem banco → 503", async () => {
    const { app, as } = await setup(null);
    const { cookie } = await as("INSPECTOR");
    expect((await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload: {} })).statusCode).toBe(503);
  });
});

describe("GET /api/v1/vistoria/inspections/:id", () => {
  it("INSPECTOR: filtro pela própria conta como responsável; SUPER_ADMIN: escopo da empresa (NULL)", async () => {
    for (const role of ["INSPECTOR", "SUPER_ADMIN"] as const) {
      const fake = fakeDatabase();
      const { app, as } = await setup(fake.db);
      const { cookie, accountId } = await as(role);
      const response = await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${INSPECTION_ID}`, headers: { cookie } });
      expect(response.statusCode, role).toBe(200);
      const [, get] = fake.transactions[0]!;
      expect(get, role).toEqual({ text: GET_INSPECTION_SQL, values: [TENANT_A, INSPECTION_ID, role === "INSPECTOR" ? accountId : null] });
    }
  });

  it("fora do escopo ou inexistente → 404 (mesma resposta); id inválido → 400; nada de tenant na rota", async () => {
    const fake = fakeDatabase({ found: false });
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("INSPECTOR");
    const missing = await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${INSPECTION_ID}`, headers: { cookie } });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: { code: "INSPECTION_NOT_FOUND" } });
    const other = await as("INSPECTOR");
    expect((await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/nao-e-uuid`, headers: { cookie: other.cookie } })).statusCode).toBe(400);
  });

  it("resposta só com os campos do contrato", async () => {
    const { app, as } = await setup();
    const { cookie } = await as("SUPER_ADMIN");
    const body = (await app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${INSPECTION_ID}`, headers: { cookie } })).json();
    expect(Object.keys(body)).toHaveLength(28);
    expect(Object.keys(body)).not.toEqual(expect.arrayContaining(["tenantId", "tenant_id", "deletedAt", "deletedByAccountId"]));
  });
});

describe("GET /api/v1/vistoria/inspections", () => {
  async function list(query: string, role: "SUPER_ADMIN" | "INSPECTOR" = "INSPECTOR") {
    const fake = fakeDatabase({ total: 3 });
    const { app, as } = await setup(fake.db);
    const { cookie, accountId } = await as(role);
    const response = await app.inject({ method: "GET", url: `${INSPECTIONS_URL}${query}`, headers: { cookie } });
    return { response, transactions: fake.transactions, accountId };
  }

  it("filtros viram parâmetros (escapados), escopo do papel e paginação consistente", async () => {
    const { response, transactions, accountId } = await list("?limit=10&offset=20&status=DRAFT&plate=abc&clientName=50%25_x&inspectionTypeId=" + TYPE_ID);
    expect(response.statusCode).toBe(200);
    expect(response.json().page).toEqual({ limit: 10, offset: 20, total: 3 });
    const [, select, count] = transactions[0]!;
    // P1.6.6.1: sem período nem pesquisa, $8..$12 vão NULL; limite e deslocamento passam a $13 e $14.
    expect(select!.values).toEqual([TENANT_A, accountId, "DRAFT", null, "ABC", "50\\%\\_x", TYPE_ID, null, null, null, null, null, 10, 20]);
    expect(select!.text).toMatch(/ORDER BY created_at DESC, id DESC LIMIT \$13 OFFSET \$14$/);
    expect(count).toEqual({ text: COUNT_INSPECTIONS_SQL, values: [TENANT_A, accountId, "DRAFT", null, "ABC", "50\\%\\_x", TYPE_ID, null, null, null, null, null] });
  });

  it("placa exata; ordenação por número e por data; SUPER_ADMIN sem filtro de responsável", async () => {
    const exact = await list("?plate=abc-1d23&plateMatch=exact&sort=number", "SUPER_ADMIN");
    const [, select] = exact.transactions[0]!;
    expect(select!.values!.slice(0, 5)).toEqual([TENANT_A, null, null, "ABC1D23", null]);
    expect(select!.text).toMatch(/ORDER BY number DESC LIMIT/);
    const byDate = await list("?sort=inspectionDate");
    expect(byDate.transactions[0]![1]!.text).toMatch(/ORDER BY inspection_date DESC NULLS LAST, created_at DESC, id DESC LIMIT/);
  });

  it("sem status: listagem e contagem excluem ARCHIVED com o MESMO filtro; status=ARCHIVED passa como parâmetro (P1.4.4.4)", async () => {
    const statusFilter = "AND (($3::text IS NULL AND status <> 'ARCHIVED') OR status = $3)";
    const byDefault = await list("");
    const [, select, count] = byDefault.transactions[0]!;
    expect(select!.values!.slice(0, 3)).toEqual([TENANT_A, byDefault.accountId, null]);
    expect(count!.values!.slice(0, 3)).toEqual([TENANT_A, byDefault.accountId, null]);
    for (const sql of [select!.text, count!.text]) {
      expect(sql).toContain(statusFilter);
      expect(sql).toMatch(/WHERE tenant_id = \$1 AND deleted_at IS NULL\s+AND \(\$2::uuid IS NULL OR responsible_account_id = \$2\)/);
    }
    for (const sort of ["number", "inspectionDate"]) {
      const sorted = await list(`?sort=${sort}`);
      expect(sorted.transactions[0]![1]!.text).toContain(statusFilter);
    }
    const archived = await list("?status=ARCHIVED");
    expect(archived.response.statusCode).toBe(200);
    expect(archived.transactions[0]![1]!.values!.slice(0, 3)).toEqual([TENANT_A, archived.accountId, "ARCHIVED"]);
    expect(archived.transactions[0]![2]!.values!.slice(0, 3)).toEqual([TENANT_A, archived.accountId, "ARCHIVED"]);
  });

  it.each(["?limit=0", "?limit=101", "?offset=-1", "?sort=plate", "?status=CANCELED", `?tenantId=${TENANT_A}`, `?tenant_id=${TENANT_A}`, "?responsibleAccountId=x", "?inspectionTypeId=1"])(
    "%s → 400 sem abrir transação",
    async (query) => {
      const { response, transactions } = await list(query);
      expect(response.statusCode).toBe(400);
      expect(transactions).toEqual([]);
    },
  );

  it("política registrada em todas as rotas: requirePrincipal, TENANT_MEMBER; exclusão só SUPER_ADMIN (P1.4.4.4)", async () => {
    const { app } = await setup();
    await app.ready();
    const routes = app.routeAuthInventory.filter((route) => route.url.startsWith(INSPECTIONS_URL));
    // O Fastify expõe HEAD para cada GET: a mesma política vale para eles.
    expect(routes.map((route) => `${route.method} ${route.url}`).sort()).toEqual(
      [
        `GET ${INSPECTIONS_URL}`,
        `HEAD ${INSPECTIONS_URL}`,
        `GET ${INSPECTIONS_URL}/:id`,
        `HEAD ${INSPECTIONS_URL}/:id`,
        `POST ${INSPECTIONS_URL}`,
        `PATCH ${INSPECTIONS_URL}/:id`,
        `POST ${INSPECTIONS_URL}/:id/archive`,
        `POST ${INSPECTIONS_URL}/:id/unarchive`,
        `DELETE ${INSPECTIONS_URL}/:id`,
        // P1.6.5: checklist da vistoria, com a mesma política das vistorias.
        `GET ${INSPECTIONS_URL}/:id/checklist`,
        `HEAD ${INSPECTIONS_URL}/:id/checklist`,
        `PUT ${INSPECTIONS_URL}/:id/checklist/items`,
        // P1.6.7: fotos da vistoria, com a mesma política das vistorias.
        `GET ${INSPECTIONS_URL}/:id/photos`,
        `HEAD ${INSPECTIONS_URL}/:id/photos`,
        `POST ${INSPECTIONS_URL}/:id/photos`,
        `GET ${INSPECTIONS_URL}/:id/photos/:photoId/content`,
        `HEAD ${INSPECTIONS_URL}/:id/photos/:photoId/content`,
        `DELETE ${INSPECTIONS_URL}/:id/photos/:photoId`,
        // P1.6.9: relatório em PDF, mesma política; sem HEAD (geraria o PDF inteiro para descartar).
        `GET ${INSPECTIONS_URL}/:id/report`,
        // P1.6.10: laudo e conclusão, mesma política (o PDF do laudo sem HEAD).
        `GET ${INSPECTIONS_URL}/:id/laudo`,
        `HEAD ${INSPECTIONS_URL}/:id/laudo`,
        `GET ${INSPECTIONS_URL}/:id/laudo/content`,
        `PUT ${INSPECTIONS_URL}/:id/assessment`,
        `POST ${INSPECTIONS_URL}/:id/complete`,
      ].sort(),
    );
    for (const route of routes) {
      // Excluir a VISTORIA é só do SUPER_ADMIN. Remover uma FOTO de um rascunho faz parte do preenchimento (refazer a
      // foto), como trocar uma resposta do checklist: o INSPECTOR responsável também pode (P1.6.7).
      const roles = route.method === "DELETE" && route.url === `${INSPECTIONS_URL}/:id` ? ["SUPER_ADMIN"] : ["SUPER_ADMIN", "INSPECTOR"];
      expect(route, `${route.method} ${route.url}`).toMatchObject({ access: "principal", allow: ["TENANT_MEMBER"], roles });
    }
  });
});
