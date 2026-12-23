import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import type { Database, DatabaseTransaction, QueryResult } from "../../server/src/infra/database/postgres.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import type { PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { SET_TENANT_CONTEXT_SQL, type TenantTransaction } from "../../server/src/modules/auth/tenant-transaction.ts";
import {
  assertDashboardYear,
  assertStatusTotals,
  brandGroupKey,
  buildBrandDistribution,
  buildMonthlySeries,
  DASHBOARD_BRAND_TOP_LIMIT,
  parseMonthlyQuery,
  type BrandRow,
} from "../../server/src/modules/vistoria/dashboard/dashboard-input.ts";
import {
  BRANDS_SQL,
  DASHBOARD_REPOSITORY_SQL,
  getBrandRows,
  getMonthlyCounts,
  getStatusTotals,
  MONTHLY_COUNTS_SQL,
  STATUS_TOTALS_SQL,
} from "../../server/src/modules/vistoria/dashboard/dashboard-repository.ts";
import { DASHBOARD_BRANDS_URL, DASHBOARD_MONTHLY_URL, DASHBOARD_SUMMARY_URL } from "../../server/src/modules/vistoria/dashboard/dashboard.routes.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.7.1 — indicadores operacionais do Dashboard, SEM banco real: funções puras, aplicação real
 * (`buildApp` + `inject`) com sessão do mecanismo existente e um `Database` falso que registra cada
 * instrução, e regras de arquitetura do módulo. O comportamento no PostgreSQL real (RLS, isolamento,
 * normalização de marcas, fronteiras de ano) está em dashboard-homologation.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const TENANT_A = "00000000-0000-4000-8000-00000000000a";
const TENANT_B = "00000000-0000-4000-8000-00000000000b";
const URLS = [DASHBOARD_SUMMARY_URL, `${DASHBOARD_MONTHLY_URL}?year=2026`, DASHBOARD_BRANDS_URL] as const;

interface Logged {
  text: string;
  values: unknown[] | undefined;
}

const defaultBrandRows: BrandRow[] = [
  { kind: "brand", label: "Fiat", count: 3, position: 1 },
  { kind: "brand", label: "Volkswagen", count: 2, position: 2 },
  { kind: "others", label: null, count: 0, position: null },
  { kind: "unknown", label: null, count: 1, position: null },
  { kind: "total", label: null, count: 6, position: null },
];

/** Banco falso: só `transaction`; responde conforme a instrução e registra tudo. */
function fakeDatabase(options: { summary?: Record<string, unknown>; monthly?: Record<string, unknown>[]; brands?: Record<string, unknown>[] } = {}) {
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
          const reply = (rows: Record<string, unknown>[]) => ({ rows, rowCount: rows.length }) as QueryResult as never;
          if (text === SET_TENANT_CONTEXT_SQL) return reply([{ set_config: values?.[0] }]);
          if (text === STATUS_TOTALS_SQL) return reply([options.summary ?? { total: 6, draft: 3, completed: 2, archived: 1 }]);
          if (text === MONTHLY_COUNTS_SQL) return reply(options.monthly ?? [{ month: 1, count: 2 }, { month: 12, count: 1 }]);
          if (text === BRANDS_SQL) return reply(options.brands ?? (defaultBrandRows as unknown as Record<string, unknown>[]));
          throw new Error(`SQL inesperado: ${text}`);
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

/** Uma requisição autenticada como membro, com o banco falso informado. */
async function getAs(url: string, role: "SUPER_ADMIN" | "INSPECTOR" = "SUPER_ADMIN", database = fakeDatabase(), tenantId = TENANT_A) {
  const { app, answers, login, cookieOf } = await setup({ database: database.db });
  const issued = await login();
  answers.push(member(issued.principal, role, tenantId));
  const response = await app.inject({ method: "GET", url, headers: { cookie: cookieOf(issued) } });
  return { response, transactions: database.transactions, accountId: issued.principal.accountId };
}

// ---------------------------------------------------------------------------
// Unidade
// ---------------------------------------------------------------------------

describe("entrada: ano da evolução mensal", () => {
  it.each([
    ["2000", 2000],
    ["2026", 2026],
    ["2100", 2100],
  ])("year=%s → %i", (year, expected) => {
    expect(parseMonthlyQuery({ year })).toEqual({ year: expected });
  });

  it.each([
    [{}],
    [{ year: "1999" }],
    [{ year: "2101" }],
    [{ year: "0000" }],
    [{ year: "26" }],
    [{ year: "02026" }],
    [{ year: " 2026" }],
    [{ year: "2026.0" }],
    [{ year: "2e03" }],
    [{ year: "-2026" }],
    [{ year: "" }],
    [{ year: 2026 }],
    [{ year: ["2026", "2027"] }],
    [{ year: "2026", tenantId: TENANT_B }],
    [{ year: "2026", responsibleId: TENANT_B }],
    [{ year: "2026", accountId: TENANT_B }],
  ])("%j → 400 VALIDATION_ERROR", (query) => {
    expect(() => parseMonthlyQuery(query)).toThrow(expect.objectContaining({ statusCode: 400, code: "VALIDATION_ERROR" }));
  });

  it("faixa reconferida no repositório (defesa em profundidade)", () => {
    for (const year of [1999, 2101, 2026.5, Number.NaN]) expect(() => assertDashboardYear(year), String(year)).toThrow(RangeError);
    expect(() => assertDashboardYear(2000)).not.toThrow();
  });
});

describe("evolução mensal: série de 12 meses", () => {
  it("sem linhas → 12 meses zerados, em ordem, no formato AAAA-MM", () => {
    const series = buildMonthlySeries(2026, []);
    expect(series).toHaveLength(12);
    expect(series.map((point) => point.month)).toEqual(Array.from({ length: 12 }, (_, i) => `2026-${String(i + 1).padStart(2, "0")}`));
    expect(series.every((point) => point.inspections === 0)).toBe(true);
  });

  it("preenche os meses com vistorias e mantém os demais em zero, qualquer que seja a ordem das linhas", () => {
    const series = buildMonthlySeries(2025, [{ month: 12, count: 4 }, { month: 1, count: 2 }, { month: 7, count: 1 }]);
    expect(series[0]).toEqual({ month: "2025-01", inspections: 2 });
    expect(series[6]).toEqual({ month: "2025-07", inspections: 1 });
    expect(series[11]).toEqual({ month: "2025-12", inspections: 4 });
    expect(series.reduce((sum, point) => sum + point.inspections, 0)).toBe(7);
  });

  it.each([
    [[{ month: 0, count: 1 }]],
    [[{ month: 13, count: 1 }]],
    [[{ month: 1, count: 1 }, { month: 1, count: 2 }]],
    [[{ month: 2, count: -1 }]],
    [[{ month: 2, count: 1.5 }]],
  ])("linha incoerente %j → erro (nunca uma série inventada)", (rows) => {
    expect(() => buildMonthlySeries(2026, rows)).toThrow();
  });
});

describe("totais por status", () => {
  it("total igual à soma dos três status", () => {
    expect(assertStatusTotals({ total: 6, draft: 3, completed: 2, archived: 1 })).toEqual({ total: 6, draft: 3, completed: 2, archived: 1 });
    expect(assertStatusTotals({ total: 0, draft: 0, completed: 0, archived: 0 }).total).toBe(0);
  });

  it.each([
    { total: 5, draft: 3, completed: 2, archived: 1 },
    { total: 1, draft: -1, completed: 2, archived: 0 },
    { total: 1.5, draft: 1.5, completed: 0, archived: 0 },
  ])("incoerente %j → erro", (totals) => {
    expect(() => assertStatusTotals(totals)).toThrow();
  });
});

describe("marcas: normalização (regra espelhada do SQL)", () => {
  it.each([
    ["Fiat", "fiat"],
    ["  FIAT ", "fiat"],
    ["fiat", "fiat"],
    ["Mercedes   Benz", "mercedes benz"],
    ["  mercedes benz", "mercedes benz"],
    ["Mercedes-Benz", "mercedes-benz"],
  ])("%j → %j", (value, key) => {
    expect(brandGroupKey(value)).toBe(key);
  });

  it.each([[null], [""], ["   "]])("%j → desconhecida (null)", (value) => {
    expect(brandGroupKey(value)).toBeNull();
  });

  it("o SQL aplica a mesma regra: espaços nas pontas e repetidos, chave sem caixa, vazia = desconhecida", () => {
    const sql = BRANDS_SQL.replace(/\s+/g, " ");
    expect(sql).toContain("NULLIF(btrim(regexp_replace(brand, '[[:space:]]+', ' ', 'g')), '') AS label");
    expect(sql).toContain("GROUP BY lower(label)");
    expect(sql).toContain("SELECT 'unknown', NULL, count(*)::int, NULL FROM scoped WHERE label IS NULL");
  });
});

describe("marcas: top 10, demais e desconhecidas", () => {
  const brand = (position: number, count: number, label = `Marca ${position}`): BrandRow => ({ kind: "brand", label, count, position });
  const tail = (others: number, unknown: number, total: number): BrandRow[] => [
    { kind: "others", label: null, count: others, position: null },
    { kind: "unknown", label: null, count: unknown, position: null },
    { kind: "total", label: null, count: total, position: null },
  ];

  it("menos de 10 marcas: todas listadas, others = 0, desconhecidas à parte", () => {
    expect(buildBrandDistribution(defaultBrandRows)).toEqual({
      items: [
        { brand: "Fiat", count: 3 },
        { brand: "Volkswagen", count: 2 },
      ],
      others: 0,
      unknown: 1,
      total: 6,
    });
  });

  it("mais de 10 marcas: só as 10 primeiras, as demais somadas em others; total = itens + others + unknown", () => {
    const top = Array.from({ length: DASHBOARD_BRAND_TOP_LIMIT }, (_, index) => brand(index + 1, 20 - index));
    const listed = top.reduce((sum, row) => sum + row.count, 0);
    const result = buildBrandDistribution([...tail(7, 2, listed + 9), ...[...top].reverse()]);
    expect(result.items).toHaveLength(10);
    expect(result.items[0]).toEqual({ brand: "Marca 1", count: 20 });
    expect(result.items[9]).toEqual({ brand: "Marca 10", count: 11 });
    expect(result.others).toBe(7);
    expect(result.unknown).toBe(2);
    expect(result.total).toBe(listed + 9);
  });

  it("só desconhecidas: nenhum item, unknown = total", () => {
    expect(buildBrandDistribution(tail(0, 4, 4))).toEqual({ items: [], others: 0, unknown: 4, total: 4 });
  });

  it.each([
    ["soma diferente do total", [brand(1, 2), ...tail(0, 0, 3)]],
    ["linha de total ausente", [brand(1, 2), ...tail(0, 0, 2).slice(0, 2)]],
    ["linha repetida", [brand(1, 2), ...tail(0, 0, 2), ...tail(0, 0, 2).slice(2)]],
    ["posição com buraco", [brand(1, 2), brand(3, 1), ...tail(0, 0, 3)]],
    ["marca vazia", [brand(1, 2, ""), ...tail(0, 0, 2)]],
    ["others sem o top completo", [brand(1, 2), ...tail(1, 0, 3)]],
    ["mais de 10 marcas", [...Array.from({ length: 11 }, (_, i) => brand(i + 1, 1)), ...tail(0, 0, 11)]],
    ["linha desconhecida", [{ kind: "x", label: null, count: 0, position: null } as unknown as BrandRow, ...tail(0, 0, 0)]],
  ])("%s → erro", (_label, rows) => {
    expect(() => buildBrandDistribution(rows)).toThrow();
  });
});

// ---------------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------------

describe("Dashboard: autorização e escopo", () => {
  it("SUPER_ADMIN → escopo TENANT: responsável NULL, empresa só do principal, uma transação por indicador", async () => {
    for (const url of URLS) {
      const fake = fakeDatabase();
      const { response, transactions } = await getAs(url, "SUPER_ADMIN", fake, TENANT_B);
      expect(response.statusCode, url).toBe(200);
      expect(response.json().scope, url).toBe("TENANT");
      expect(transactions, url).toHaveLength(1);
      const [context, query] = transactions[0]!;
      expect(context).toEqual({ text: SET_TENANT_CONTEXT_SQL, values: [TENANT_B] });
      expect(query!.values!.slice(0, 2), url).toEqual([TENANT_B, null]);
      expect(transactions[0]).toHaveLength(2);
      expect(fake.db.query).not.toHaveBeenCalled();
    }
  });

  it("INSPECTOR → escopo OWN: responsável = a conta da sessão em toda consulta", async () => {
    for (const url of URLS) {
      const { response, transactions, accountId } = await getAs(url, "INSPECTOR");
      expect(response.statusCode, url).toBe(200);
      expect(response.json().scope, url).toBe("OWN");
      expect(transactions[0]![1]!.values!.slice(0, 2), url).toEqual([TENANT_A, accountId]);
    }
  });

  it("respostas no contrato", async () => {
    const summary = await getAs(DASHBOARD_SUMMARY_URL);
    expect(summary.response.json()).toEqual({ scope: "TENANT", inspections: { total: 6, draft: 3, completed: 2, archived: 1 } });

    const monthly = await getAs(`${DASHBOARD_MONTHLY_URL}?year=2026`);
    const body = monthly.response.json();
    expect(body.year).toBe(2026);
    expect(body.months).toHaveLength(12);
    expect(body.months[0]).toEqual({ month: "2026-01", inspections: 2 });
    expect(body.months[11]).toEqual({ month: "2026-12", inspections: 1 });
    expect(monthly.transactions[0]![1]!.values).toEqual([TENANT_A, null, 2026]);

    const brands = await getAs(DASHBOARD_BRANDS_URL);
    expect(brands.response.json()).toEqual({
      scope: "TENANT",
      items: [
        { brand: "Fiat", count: 3 },
        { brand: "Volkswagen", count: 2 },
      ],
      others: 0,
      unknown: 1,
      total: 6,
    });
    expect(brands.transactions[0]![1]!.values).toEqual([TENANT_A, null, DASHBOARD_BRAND_TOP_LIMIT]);
  });

  it("Cache-Control: no-store nas três respostas", async () => {
    for (const url of URLS) {
      const { response } = await getAs(url);
      expect(response.headers["cache-control"], url).toBe("no-store");
    }
  });

  it("sem sessão → 401; PLATFORM_ADMIN → 403; identidade não confirmada → 401; nenhuma transação", async () => {
    for (const url of URLS) {
      const fake = fakeDatabase();
      const { app, answers, login, cookieOf } = await setup({ database: fake.db });
      expect((await app.inject({ method: "GET", url })).statusCode, url).toBe(401);

      const admin = await login("PLATFORM_ADMIN");
      answers.push(platformAdmin(admin.principal));
      const forbidden = await app.inject({ method: "GET", url, headers: { cookie: cookieOf(admin) } });
      expect(forbidden.statusCode, url).toBe(403);
      expect(forbidden.json()).toMatchObject({ error: { code: "FORBIDDEN" } });

      const unresolved = await login();
      answers.push({ ok: false, reason: "tenant_not_selected" });
      expect((await app.inject({ method: "GET", url, headers: { cookie: cookieOf(unresolved) } })).statusCode, url).toBe(401);
      expect(fake.transactions, url).toEqual([]);
    }
  });

  it("sem banco → 503 (depois da autenticação)", async () => {
    for (const url of URLS) {
      const { app, answers, login, cookieOf } = await setup({ database: null });
      const issued = await login();
      answers.push(member(issued.principal));
      const response = await app.inject({ method: "GET", url, headers: { cookie: cookieOf(issued) } });
      expect(response.statusCode, url).toBe(503);
      expect(response.json()).toMatchObject({ error: { code: "SERVICE_UNAVAILABLE" } });
    }
  });

  it("política registrada: requirePrincipal, só TENANT_MEMBER, SUPER_ADMIN e INSPECTOR; GET sem X-Torres-Session obrigatório", async () => {
    const { app } = await setup();
    await app.ready();
    for (const url of [DASHBOARD_SUMMARY_URL, DASHBOARD_MONTHLY_URL, DASHBOARD_BRANDS_URL]) {
      const route = app.routeAuthInventory.find((entry) => entry.method === "GET" && entry.url === url);
      expect(route, url).toMatchObject({
        product: "vistoria",
        access: "principal",
        allow: ["TENANT_MEMBER"],
        roles: ["SUPER_ADMIN", "INSPECTOR"],
        recentMfa: false,
        expectedSessionRequired: false,
      });
    }
  });

  it("resposta só com os campos do contrato, mesmo que o banco devolva colunas a mais", async () => {
    const leaky = fakeDatabase({
      summary: { total: 1, draft: 1, completed: 0, archived: 0, tenant_id: TENANT_B, responsible_account_id: TENANT_B },
      monthly: [{ month: 3, count: 1, responsible_account_id: TENANT_B }],
      brands: [
        { kind: "brand", label: "Fiat", count: 1, position: 1, responsible_account_id: TENANT_B },
        { kind: "others", label: null, count: 0, position: null },
        { kind: "unknown", label: null, count: 0, position: null },
        { kind: "total", label: null, count: 1, position: null },
      ],
    });
    for (const url of URLS) {
      const { response } = await getAs(url, "SUPER_ADMIN", leaky);
      expect(response.statusCode, url).toBe(200);
      expect(response.body, url).not.toContain(TENANT_B);
      expect(response.body, url).not.toMatch(/"(responsible|tenant|account)\w*"\s*:/i);
    }
  });

  it("resultado incoerente do banco → 500 sem dados (nunca um indicador inventado)", async () => {
    const broken = fakeDatabase({ summary: { total: 9, draft: 1, completed: 0, archived: 0 } });
    const { response } = await getAs(DASHBOARD_SUMMARY_URL, "SUPER_ADMIN", broken);
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toMatch(/inspections|total|draft/);
  });
});

describe("Dashboard: querystring (nada de identidade ou escopo do cliente)", () => {
  const identity = (id: string) => [`tenantId=${id}`, `tenant_id=${id}`, `accountId=${id}`, `responsibleId=${id}`, `responsibleAccountId=${id}`, `scope=TENANT`];

  it.each([
    ...identity(TENANT_B).map((query) => `${DASHBOARD_SUMMARY_URL}?${query}`),
    ...identity(TENANT_B).map((query) => `${DASHBOARD_BRANDS_URL}?${query}`),
    ...identity(TENANT_B).map((query) => `${DASHBOARD_MONTHLY_URL}?year=2026&${query}`),
    `${DASHBOARD_SUMMARY_URL}?foo=1`,
    `${DASHBOARD_BRANDS_URL}?limit=20`,
    `${DASHBOARD_BRANDS_URL}?year=2026`,
    `${DASHBOARD_MONTHLY_URL}`,
    `${DASHBOARD_MONTHLY_URL}?year=1999`,
    `${DASHBOARD_MONTHLY_URL}?year=2101`,
    `${DASHBOARD_MONTHLY_URL}?year=abcd`,
    `${DASHBOARD_MONTHLY_URL}?year=2026.0`,
    `${DASHBOARD_MONTHLY_URL}?year=%202026`,
    `${DASHBOARD_MONTHLY_URL}?year=02026`,
    `${DASHBOARD_MONTHLY_URL}?year=2026&year=2027`,
    `${DASHBOARD_MONTHLY_URL}?year=2026&from=2026-01-01`,
  ])("%s → 400 VALIDATION_ERROR, sem abrir transação", async (url) => {
    for (const role of ["SUPER_ADMIN", "INSPECTOR"] as const) {
      const { response, transactions } = await getAs(url, role);
      expect(response.statusCode, `${role} ${url}`).toBe(400);
      expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
      expect(transactions).toEqual([]);
    }
  });
});

// ---------------------------------------------------------------------------
// Arquitetura do módulo
// ---------------------------------------------------------------------------

describe("Dashboard: arquitetura", () => {
  const ROOT = path.resolve(__dirname, "../..");
  const MODULE = path.join(ROOT, "server/src/modules/vistoria/dashboard");
  const files = readdirSync(MODULE).map((name) => path.join(MODULE, name));
  const code = (file: string) => readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
  const flat = (sql: string) => sql.replace(/\s+/g, " ");

  it("módulo completo: entrada, repositório, serviço e rotas", () => {
    expect(files.map((file) => path.basename(file)).sort()).toEqual(["dashboard-input.ts", "dashboard-repository.ts", "dashboard-service.ts", "dashboard.routes.ts"]);
  });

  it("toda consulta lê só vistoria.inspections, com tenant_id = $1, sem excluídas, e passa pela guarda de SQL", () => {
    expect(DASHBOARD_REPOSITORY_SQL).toHaveLength(3);
    for (const sql of DASHBOARD_REPOSITORY_SQL.map(flat)) {
      expect(sql, sql).toMatch(/^(SELECT|WITH)\b/);
      expect(sql.match(/FROM vistoria\.\w+/g), sql).toEqual(["FROM vistoria.inspections"]);
      expect(sql, sql).toContain("WHERE tenant_id = $1 AND deleted_at IS NULL");
      expect(sql, sql).not.toMatch(/\$\{/);
      expect(sql, sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
      expect(inspectStatement(sql, "transaction"), sql).toBeNull();
    }
  });

  it("toda agregação filtra o responsável ($2) no WHERE da leitura, ANTES de COUNT/GROUP BY", () => {
    const responsible = "AND ($2::uuid IS NULL OR responsible_account_id = $2)";
    for (const sql of DASHBOARD_REPOSITORY_SQL.map(flat)) {
      // Uma única leitura da tabela, e o filtro está nela (entre o FROM e o fim do WHERE dessa leitura).
      const from = sql.indexOf("FROM vistoria.inspections");
      const filter = sql.indexOf(responsible);
      expect(filter, sql).toBeGreaterThan(from);
      const groupBy = sql.indexOf("GROUP BY");
      if (groupBy >= 0) expect(groupBy, sql).toBeGreaterThan(filter);
      expect(sql.split(responsible), sql).toHaveLength(2);
      expect(sql, sql).not.toMatch(/\bHAVING\b|created_by_account_id/);
    }
    // Marcas: agrupamento e contagens só a partir do CTE já filtrado.
    const brands = flat(BRANDS_SQL);
    const cteEnd = brands.indexOf("), grouped AS");
    expect(brands.indexOf(responsible)).toBeLessThan(cteEnd);
    expect(brands.slice(cteEnd)).not.toContain("vistoria.");
  });

  it("repositório: escopo do responsável só por responsibleScopeOf(tx); $1 = tx.scope.tenantId", () => {
    const repository = flat(code(path.join(MODULE, "dashboard-repository.ts")));
    const calls = [...repository.matchAll(/tx\.query(?:<[^>(]*>)?\(\s*(\w+)\s*,\s*\[([^\]]*)\]/g)];
    expect(calls).toHaveLength(3);
    for (const [, , params] of calls) {
      const [first, second] = params!.split(",").map((value) => value.trim());
      expect(first).toBe("tx.scope.tenantId");
      expect(second).toBe("responsibleScopeOf(tx)");
    }
    expect(repository).not.toMatch(/scope\.role|accountId/);
  });

  it("rotas: requirePrincipal + tenantScopeOf; nada de identidade lido de query, params, body ou headers", () => {
    const routes = code(path.join(MODULE, "dashboard.routes.ts"));
    expect(routes).toMatch(/requirePrincipal:/);
    expect(routes.match(/tenantScopeOf\(request\)/g)).toHaveLength(3);
    expect(routes).not.toMatch(/request\.(body|params|headers)/);
    expect(routes).not.toMatch(/request\.query[^;\n]*(tenant|account|responsible|scope)/i);
    expect(routes).not.toMatch(/requireSession:|public:\s*\{|recentMfa/);
  });

  it("nenhum Supabase no módulo", () => {
    for (const file of files) expect(readFileSync(file, "utf8"), file).not.toMatch(/supabase/i);
  });

  it("repositório recusa o que não é TenantTransaction, antes de consultar", async () => {
    const fakeTx = { scope: {}, query: vi.fn() } as unknown as TenantTransaction;
    await expect(getStatusTotals(fakeTx)).rejects.toThrow(/TenantTransaction inválida/);
    await expect(getMonthlyCounts(fakeTx, 2026)).rejects.toThrow(/TenantTransaction inválida/);
    await expect(getBrandRows(fakeTx)).rejects.toThrow(/TenantTransaction inválida/);
    expect(fakeTx.query).not.toHaveBeenCalled();
  });
});
