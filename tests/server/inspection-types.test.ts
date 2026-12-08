import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import type { Database, DatabaseTransaction, QueryResult } from "../../server/src/infra/database/postgres.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import type { PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { tenantScopeOf, type TenantScope } from "../../server/src/modules/auth/tenant-scope.ts";
import {
  assertTenantTransaction,
  isTenantTransaction,
  SET_TENANT_CONTEXT_SQL,
  withTenantTransaction,
  type TenantTransaction,
} from "../../server/src/modules/auth/tenant-transaction.ts";
import {
  assertInspectionTypePage,
  COUNT_ACTIVE_INSPECTION_TYPES_SQL,
  INSPECTION_TYPE_REPOSITORY_SQL,
  listActiveInspectionTypes,
} from "../../server/src/modules/vistoria/inspection-types/inspection-type-repository.ts";
import { INSPECTION_TYPES_URL } from "../../server/src/modules/vistoria/inspection-types/inspection-types.routes.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.4.4.2 — catálogo de tipos de vistoria e fundação multi-tenant, SEM banco
 * real: aplicação real (`buildApp` + `inject`), sessão do mecanismo existente
 * (banco falso em memória), identidade controlada pelo teste e um `Database`
 * falso que registra cada instrução. O isolamento no PostgreSQL real (RLS,
 * contexto por transação) está em inspection-types.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const TENANT_A = "00000000-0000-4000-8000-00000000000a";
const TENANT_B = "00000000-0000-4000-8000-00000000000b";
const TYPE_1 = "00000000-0000-4000-8000-000000000101";
const TYPE_2 = "00000000-0000-4000-8000-000000000102";

interface Logged {
  text: string;
  values: unknown[] | undefined;
}

/** Banco falso: só `transaction` é permitido; registra as instruções da transação. */
function fakeDatabase(options: { rows?: Record<string, unknown>[]; total?: number } = {}) {
  const transactions: Logged[][] = [];
  const rows = options.rows ?? [
    { id: TYPE_1, name: "Vistoria Cautelar", price: "350.00", sort_order: 1 },
    { id: TYPE_2, name: "Vistoria Leilão", price: "280.50", sort_order: 2 },
  ];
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
          if (text === SET_TENANT_CONTEXT_SQL) return { rows: [{ set_config: values?.[0] }], rowCount: 1 } as QueryResult as never;
          if (text === COUNT_ACTIVE_INSPECTION_TYPES_SQL) return { rows: [{ total: options.total ?? rows.length }], rowCount: 1 } as never;
          return { rows, rowCount: rows.length } as never;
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

async function setup(options: { database?: Database | null } = {}) {
  const config = loadConfig(ENV);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const answers: PrincipalResolution[] = [];
  const principals: PrincipalLoader = {
    loadPrincipal: vi.fn(async (): Promise<PrincipalResolution> => answers.shift() ?? { ok: false, reason: "membership_not_found" }),
  };
  const database = options.database === undefined ? fakeDatabase().db : options.database;
  const app = await buildApp({ config, sessions, principals, database, logDestination: { write: () => undefined } });
  apps.push(app);
  const login = async (principalType: "TENANT_MEMBER" | "PLATFORM_ADMIN" = "TENANT_MEMBER") =>
    (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType })) as IssuedSession;
  const cookieOf = (issued: IssuedSession) => `${COOKIE}=${issued.token.reveal()}`;
  return { app, answers, login, cookieOf };
}

const member = (session: SessionPrincipal, role: "SUPER_ADMIN" | "INSPECTOR" = "INSPECTOR", tenantId = TENANT_A): PrincipalResolution => ({
  ok: true,
  principal: {
    type: "TENANT_MEMBER",
    accountId: session.accountId,
    sessionId: session.sessionId,
    tenantId,
    membershipId: "00000000-0000-4000-8000-0000000000d1",
    role,
  },
});
const platformAdmin = (session: SessionPrincipal): PrincipalResolution => ({
  ok: true,
  principal: { type: "PLATFORM_ADMIN", accountId: session.accountId, sessionId: session.sessionId },
});

describe("GET /api/v1/vistoria/inspection-types: autorização", () => {
  it.each(["SUPER_ADMIN", "INSPECTOR"] as const)("%s da empresa → 200, empresa vinda SÓ do principal", async (role) => {
    const fake = fakeDatabase();
    const { app, answers, login, cookieOf } = await setup({ database: fake.db });
    const issued = await login();
    answers.push(member(issued.principal, role, TENANT_B));

    const response = await app.inject({ method: "GET", url: INSPECTION_TYPES_URL, headers: { cookie: cookieOf(issued) } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      items: [
        { id: TYPE_1, name: "Vistoria Cautelar", price: "350.00", sortOrder: 1 },
        { id: TYPE_2, name: "Vistoria Leilão", price: "280.50", sortOrder: 2 },
      ],
      page: { limit: 50, offset: 0, total: 2 },
    });
    // Uma transação: contexto da empresa PRIMEIRO, depois as consultas filtradas pela MESMA empresa.
    expect(fake.transactions).toHaveLength(1);
    const [context, list, count] = fake.transactions[0]!;
    expect(context).toEqual({ text: SET_TENANT_CONTEXT_SQL, values: [TENANT_B] });
    expect(list!.values).toEqual([TENANT_B, 50, 0]);
    expect(count).toEqual({ text: COUNT_ACTIVE_INSPECTION_TYPES_SQL, values: [TENANT_B] });
    expect(fake.db.query).not.toHaveBeenCalled();
  });

  it("sem sessão → 401; PLATFORM_ADMIN → 403; identidade não confirmada → 401; nenhuma transação", async () => {
    const fake = fakeDatabase();
    const { app, answers, login, cookieOf } = await setup({ database: fake.db });
    expect((await app.inject({ method: "GET", url: INSPECTION_TYPES_URL })).statusCode).toBe(401);

    const admin = await login("PLATFORM_ADMIN");
    answers.push(platformAdmin(admin.principal));
    const forbidden = await app.inject({ method: "GET", url: INSPECTION_TYPES_URL, headers: { cookie: cookieOf(admin) } });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toMatchObject({ error: { code: "FORBIDDEN" } });

    const unresolved = await login();
    answers.push({ ok: false, reason: "tenant_not_selected" });
    expect((await app.inject({ method: "GET", url: INSPECTION_TYPES_URL, headers: { cookie: cookieOf(unresolved) } })).statusCode).toBe(401);
    expect(fake.transactions).toEqual([]);
  });

  it("política registrada: requirePrincipal, só TENANT_MEMBER, papéis SUPER_ADMIN e INSPECTOR", async () => {
    const { app } = await setup();
    await app.ready();
    const route = app.routeAuthInventory.find((entry) => entry.method === "GET" && entry.url === INSPECTION_TYPES_URL);
    expect(route).toMatchObject({ product: "vistoria", access: "principal", allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] });
  });

  it("sem banco → 503 (depois da autenticação)", async () => {
    const { app, answers, login, cookieOf } = await setup({ database: null });
    const issued = await login();
    answers.push(member(issued.principal));
    const response = await app.inject({ method: "GET", url: INSPECTION_TYPES_URL, headers: { cookie: cookieOf(issued) } });
    expect(response.statusCode).toBe(503);
  });
});

describe("GET /api/v1/vistoria/inspection-types: query (paginação, ordenação, nada de empresa)", () => {
  async function get(query: string, database = fakeDatabase()) {
    const { app, answers, login, cookieOf } = await setup({ database: database.db });
    const issued = await login();
    answers.push(member(issued.principal));
    const response = await app.inject({ method: "GET", url: `${INSPECTION_TYPES_URL}${query}`, headers: { cookie: cookieOf(issued) } });
    return { response, transactions: database.transactions };
  }

  it("limit, offset e sort controlados; ordenação só por textos SQL prontos", async () => {
    const { response, transactions } = await get("?limit=10&offset=20&sort=name");
    expect(response.statusCode).toBe(200);
    expect(response.json().page).toEqual({ limit: 10, offset: 20, total: 2 });
    const list = transactions[0]![1]!;
    expect(list.text).toMatch(/ORDER BY lower\(name\), id LIMIT \$2 OFFSET \$3$/);
    expect(list.values).toEqual([TENANT_A, 10, 20]);
  });

  it.each([
    "?limit=0",
    "?limit=101",
    "?limit=abc",
    "?limit=1.5",
    "?offset=-1",
    "?offset=10001",
    "?sort=price",
    "?sort=sort_order;DROP",
    `?tenantId=${TENANT_B}`,
    `?tenant_id=${TENANT_B}`,
    `?activeTenantId=${TENANT_B}`,
    `?limit=10&tenantId=${TENANT_B}`,
    "?foo=1",
  ])("%s → 400 VALIDATION_ERROR, sem abrir transação (empresa nunca é entrada)", async (query) => {
    const { response, transactions } = await get(query);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(transactions).toEqual([]);
  });

  it("resposta só com os campos do contrato (nada de tenant ou colunas internas)", async () => {
    const leaky = fakeDatabase({ rows: [{ id: TYPE_1, name: "Cautelar", price: "1.00", sort_order: 0, tenant_id: TENANT_B, is_active: true }] });
    const { response } = await get("", leaky);
    expect(response.statusCode).toBe(200);
    expect(Object.keys(response.json().items[0]).sort()).toEqual(["id", "name", "price", "sortOrder"]);
    expect(response.body).not.toContain(TENANT_B);
  });
});

describe("fundação: withTenantTransaction, TenantScope e repositório", () => {
  /** Escopo REAL, emitido por tenantScopeOf numa requisição autenticada. */
  async function realScope(role: "SUPER_ADMIN" | "INSPECTOR" = "SUPER_ADMIN"): Promise<TenantScope> {
    const { app, answers, login, cookieOf } = await setup();
    let captured: TenantScope | undefined;
    app.get(
      "/api/v1/vistoria/teste-escopo",
      { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } } },
      async (request) => {
        captured = tenantScopeOf(request);
        return {};
      },
    );
    const issued = await login();
    answers.push(member(issued.principal, role, TENANT_A));
    expect((await app.inject({ method: "GET", url: "/api/v1/vistoria/teste-escopo", headers: { cookie: cookieOf(issued) } })).statusCode).toBe(200);
    return captured!;
  }

  it("escopo forjado, copiado ou ausente → recusado ANTES de abrir transação", async () => {
    const fake = fakeDatabase();
    const scope = await realScope();
    for (const forged of [{ ...scope }, { tenantId: TENANT_B }, null]) {
      await expect(withTenantTransaction(fake.db, forged as TenantScope, async () => "nunca")).rejects.toThrow(/TenantScope inválido/);
    }
    expect(fake.transactions).toEqual([]);
  });

  it("contexto app.tenant_id definido primeiro, com a empresa do escopo; transação marcada e congelada", async () => {
    const fake = fakeDatabase();
    const scope = await realScope();
    let seen: TenantTransaction | undefined;
    await withTenantTransaction(fake.db, scope, async (tx) => {
      seen = tx;
      expect(isTenantTransaction(tx)).toBe(true);
      expect(tx.scope).toBe(scope);
      expect(Object.isFrozen(tx)).toBe(true);
      await tx.query("SELECT 1");
    });
    expect(fake.transactions[0]).toEqual([
      { text: SET_TENANT_CONTEXT_SQL, values: [TENANT_A] },
      { text: "SELECT 1", values: undefined },
    ]);
    expect(isTenantTransaction({ ...seen! })).toBe(false);
  });

  it("repositório recusa qualquer coisa que não seja TenantTransaction (inclusive cópia com escopo real)", async () => {
    const scope = await realScope();
    const fakeTx = { scope, query: vi.fn() } as unknown as TenantTransaction;
    await expect(listActiveInspectionTypes(fakeTx, { limit: 10, offset: 0, sort: "sortOrder" })).rejects.toThrow(/TenantTransaction inválida/);
    expect(fakeTx.query).not.toHaveBeenCalled();
    expect(() => assertTenantTransaction({})).toThrow(TypeError);
  });

  it("página fora dos limites → RangeError (defesa em profundidade)", () => {
    for (const page of [
      { limit: 0, offset: 0, sort: "sortOrder" },
      { limit: 101, offset: 0, sort: "sortOrder" },
      { limit: 1.5, offset: 0, sort: "sortOrder" },
      { limit: 10, offset: -1, sort: "sortOrder" },
      { limit: 10, offset: 10_001, sort: "sortOrder" },
      { limit: 10, offset: 0, sort: "price" },
    ]) {
      expect(() => assertInspectionTypePage(page as never), JSON.stringify(page)).toThrow(RangeError);
    }
    expect(() => assertInspectionTypePage({ limit: 100, offset: 10_000, sort: "name" })).not.toThrow();
  });

  it("SQL do repositório: sempre filtrado por tenant_id = $1, parametrizado e aceito pela guarda de transação", () => {
    expect(INSPECTION_TYPE_REPOSITORY_SQL.length).toBe(3);
    for (const sql of INSPECTION_TYPE_REPOSITORY_SQL) {
      expect(sql, sql).toMatch(/FROM vistoria\.inspection_types WHERE tenant_id = \$1 AND is_active/);
      expect(sql, sql).not.toMatch(/\$\{|'/);
      expect(inspectStatement(sql, "transaction"), sql).toBeNull();
    }
  });

  it("guarda de SQL: o contexto só é aceito dentro da transação e só local (true)", () => {
    expect(inspectStatement(SET_TENANT_CONTEXT_SQL, "transaction")).toBeNull();
    expect(inspectStatement(SET_TENANT_CONTEXT_SQL, "pool")).toBe("SESSION_STATE");
    expect(inspectStatement("SELECT set_config('app.tenant_id', $1, false)", "transaction")).toBe("SESSION_STATE");
    expect(inspectStatement("SET app.tenant_id = 'x'", "transaction")).toBe("SESSION_STATE");
  });
});
