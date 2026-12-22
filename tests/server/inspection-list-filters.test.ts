import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import type { Database, DatabaseTransaction } from "../../server/src/infra/database/postgres.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import type { PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { parseListInspections } from "../../server/src/modules/vistoria/inspections/inspection-input.ts";
import { COUNT_INSPECTIONS_SQL, INSPECTION_REPOSITORY_SQL } from "../../server/src/modules/vistoria/inspections/inspection-repository.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.6.6.1 — período (dateFrom/dateTo) e pesquisa geral (q) na listagem de vistorias, SEM banco real: entrada (Zod),
 * rota real (`buildApp` + `inject`) e o SQL enviado a um `Database` falso. O comportamento no PostgreSQL fica para a
 * homologação da P1.6.6.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const TENANT_A = "00000000-0000-4000-8000-00000000000a";
/** O bloco de período e pesquisa, igual em todas as consultas da listagem. */
const PERIOD_BLOCK = /AND \(\$8::date IS NULL OR inspection_date >= \$8\)\s+AND \(\$9::date IS NULL OR inspection_date <= \$9\)\s+AND \(\$10::text IS NULL OR \([\s\S]*?number = \$12\)\s*\)\)/;

interface Logged {
  text: string;
  values: unknown[] | undefined;
}

function fakeDatabase() {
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
          const result = (rows: unknown[]) => ({ rows, rowCount: rows.length }) as never;
          if (text === SET_TENANT_CONTEXT_SQL) return result([{ set_config: values?.[0] }]);
          if (text === COUNT_INSPECTIONS_SQL) return result([{ total: 0 }]);
          return result([]);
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

const member = (session: SessionPrincipal, role: "SUPER_ADMIN" | "INSPECTOR"): PrincipalResolution => ({
  ok: true,
  principal: { type: "TENANT_MEMBER", accountId: session.accountId, sessionId: session.sessionId, tenantId: TENANT_A, membershipId: "00000000-0000-4000-8000-0000000000d1", role },
});

/** Uma requisição de listagem pela rota real; devolve a resposta e o SQL enviado (contexto, listagem, contagem). */
async function list(query: string, role: "SUPER_ADMIN" | "INSPECTOR" = "INSPECTOR") {
  const fake = fakeDatabase();
  const config = loadConfig(ENV);
  const sessionDb = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: sessionDb.db, config: config.session, environment: "test" });
  const answers: PrincipalResolution[] = [];
  const principals: PrincipalLoader = { loadPrincipal: vi.fn(async (): Promise<PrincipalResolution> => answers.shift() ?? { ok: false, reason: "membership_not_found" }) };
  const app = await buildApp({ config, sessions, principals, database: fake.db, logDestination: { write: () => undefined } });
  apps.push(app);
  const issued = (await sessions.createSession({ product: "vistoria", accountId: sessionDb.addAccount().id, principalType: "TENANT_MEMBER" })) as IssuedSession;
  answers.push(member(issued.principal, role));
  const response = await app.inject({ method: "GET", url: `${INSPECTIONS_URL}${query}`, headers: { cookie: `${COOKIE}=${issued.token.reveal()}` } });
  return { response, transactions: fake.transactions, accountId: issued.principal.accountId };
}

const parseError = (query: Record<string, unknown>) => {
  try {
    parseListInspections(query);
  } catch (error) {
    return error as { statusCode: number; code: string; details: Array<{ path: string; message: string }> };
  }
  return null;
};

describe("entrada: período e pesquisa (Zod)", () => {
  it("ausentes: NULL (os filtros existentes continuam com os mesmos padrões)", () => {
    expect(parseListInspections({})).toMatchObject({ dateFrom: null, dateTo: null, q: null, limit: 25, offset: 0, sort: "createdAt", plateMatch: "prefix" });
  });

  it("período válido, inclusive com o mesmo dia nas duas pontas e só uma das pontas", () => {
    expect(parseListInspections({ dateFrom: "2026-12-01", dateTo: "2026-12-31" })).toMatchObject({ dateFrom: "2026-12-01", dateTo: "2026-12-31" });
    expect(parseListInspections({ dateFrom: "2026-12-10", dateTo: "2026-12-10" })).toMatchObject({ dateFrom: "2026-12-10", dateTo: "2026-12-10" });
    expect(parseListInspections({ dateFrom: "1990-01-01" })).toMatchObject({ dateFrom: "1990-01-01", dateTo: null });
    expect(parseListInspections({ dateTo: "2100-12-31" })).toMatchObject({ dateFrom: null, dateTo: "2100-12-31" });
  });

  it("pesquisa aparada; 2 e 100 caracteres são os limites; acentos e símbolos aceitos como texto", () => {
    expect(parseListInspections({ q: "  Fiat Argo  " }).q).toBe("Fiat Argo");
    expect(parseListInspections({ q: "ab" }).q).toBe("ab");
    expect(parseListInspections({ q: "x".repeat(100) }).q).toHaveLength(100);
    expect(parseListInspections({ q: "João 50%_\\" }).q).toBe("João 50%_\\");
  });

  it.each([
    [{ dateFrom: "2026-02-30" }, "/dateFrom"], // inexistente
    [{ dateTo: "2026-04-31" }, "/dateTo"],
    [{ dateFrom: "1989-12-31" }, "/dateFrom"], // fora de 1990–2100
    [{ dateTo: "2101-01-01" }, "/dateTo"],
    [{ dateFrom: "01/12/2026" }, "/dateFrom"], // formato
    [{ dateFrom: "2026-1-1" }, "/dateFrom"],
    [{ dateFrom: "2026-12-01T00:00:00Z" }, "/dateFrom"], // sem coerção de data e hora
    [{ dateFrom: "" }, "/dateFrom"],
    [{ dateFrom: "2026-12-31", dateTo: "2026-12-01" }, "/dateFrom"], // período invertido
    [{ q: "a" }, "/q"], // curta
    [{ q: "  a  " }, "/q"], // curta depois de aparada
    [{ q: "   " }, "/q"],
    [{ q: "x".repeat(101) }, "/q"], // longa
    [{ q: "a\u0007b" }, "/q"], // controle
    [{ q: "ab\u0000" }, "/q"],
    [{ search: "abc" }, "/"], // nome fora do contrato
    [{ tenantId: TENANT_A }, "/"],
    [{ tenant_id: TENANT_A }, "/"],
  ])("%j → 400 VALIDATION_ERROR (%s), sem repetir o valor", (query, path) => {
    const error = parseError(query);
    expect(error).toMatchObject({ statusCode: 400, code: "VALIDATION_ERROR" });
    expect(error!.details.map((detail) => detail.path)).toContain(path);
    for (const value of Object.values(query)) if (String(value).length > 2) expect(JSON.stringify(error!.details)).not.toContain(String(value));
    expect(JSON.stringify(error!.details)).not.toContain("\\u0007");
  });
});

describe("SQL da listagem e da contagem", () => {
  const listing = INSPECTION_REPOSITORY_SQL.filter((sql) => /LIMIT \$13 OFFSET \$14$/.test(sql));

  it("três listagens (uma por ordenação) e a contagem: o MESMO bloco de período e pesquisa, empresa em $1", () => {
    expect(listing).toHaveLength(3);
    const blocks = [...listing, COUNT_INSPECTIONS_SQL].map((sql) => PERIOD_BLOCK.exec(sql)?.[0]);
    expect(blocks.every((block) => block !== undefined)).toBe(true);
    expect(new Set(blocks).size).toBe(1);
    for (const sql of [...listing, COUNT_INSPECTIONS_SQL]) {
      expect(sql).toMatch(/WHERE tenant_id = \$1 AND deleted_at IS NULL\s+AND \(\$2::uuid IS NULL OR responsible_account_id = \$2\)/);
      expect(inspectStatement(sql, "transaction"), sql).toBeNull();
      expect(sql).not.toMatch(/\$1[5-9]|\$2\d/); // nenhum parâmetro além de $14
    }
    expect(COUNT_INSPECTIONS_SQL).not.toMatch(/\$1[34]|LIMIT|OFFSET/);
  });

  it("pesquisa: trecho de cliente, marca e modelo; placa e chassi compactos; número exato; tudo com ESCAPE", () => {
    const block = PERIOD_BLOCK.exec(COUNT_INSPECTIONS_SQL)![0];
    for (const column of ["client_name", "brand", "model"]) expect(block).toContain(`${column} ILIKE '%' || $10 || '%' ESCAPE '\\'`);
    for (const column of ["plate", "chassis"]) expect(block).toContain(`${column} LIKE '%' || $11 || '%' ESCAPE '\\'`);
    expect(block).toContain("($12::integer IS NOT NULL AND number = $12)");
    // Documento, telefone e e-mail ficam fora da pesquisa (decisão da P1.6.6).
    expect(block).not.toMatch(/client_document|client_phone|client_email/);
  });
});

describe("GET /api/v1/vistoria/inspections com período e pesquisa", () => {
  it("período e pesquisa viram $8..$12; listagem e contagem com os mesmos valores; empresa e responsável da sessão", async () => {
    const { response, transactions, accountId } = await list("?dateFrom=2026-12-01&dateTo=2026-12-31&q=%20Fiat%20&limit=10&offset=20");
    expect(response.statusCode).toBe(200);
    const [context, select, count] = transactions[0]!;
    expect(context).toEqual({ text: SET_TENANT_CONTEXT_SQL, values: [TENANT_A] });
    expect(select!.values).toEqual([TENANT_A, accountId, null, null, null, null, null, "2026-12-01", "2026-12-31", "Fiat", "FIAT", null, 10, 20]);
    expect(count).toEqual({ text: COUNT_INSPECTIONS_SQL, values: select!.values!.slice(0, 12) });
  });

  it.each([
    ["placa com separadores", "abc-1d23", ["abc-1d23", "ABC1D23", null]],
    ["chassi com pontos e espaço", "9bw zzz.377", ["9bw zzz.377", "9BWZZZ377", null]],
    ["só dígitos (número da vistoria)", "0042", ["0042", "0042", 42]],
    ["número além do integer: não vira número", "9999999999", ["9999999999", "9999999999", null]],
    ["zero não é número de vistoria", "00", ["00", "00", null]],
    ["% _ e \\ literais", "5%_\\x", ["5\\%\\_\\\\x", "5\\%\\_\\\\X", null]],
    ["só separadores: sem pesquisa por placa/chassi", "--", ["--", null, null]],
  ])("q %s → %j", async (_label, q, expected) => {
    const { response, transactions } = await list(`?q=${encodeURIComponent(q)}`);
    expect(response.statusCode).toBe(200);
    const [, select, count] = transactions[0]!;
    expect(select!.values!.slice(9, 12)).toEqual(expected);
    expect(count!.values!.slice(9, 12)).toEqual(expected);
  });

  it.each(["createdAt", "number", "inspectionDate"])("ordenação %s preservada com período e pesquisa", async (sort) => {
    const { response, transactions } = await list(`?sort=${sort}&dateFrom=2026-01-01&q=argo`);
    expect(response.statusCode).toBe(200);
    const [, select] = transactions[0]!;
    expect(select!.text).toMatch(PERIOD_BLOCK);
    expect(select!.text).toMatch(/ORDER BY [\s\S]+ LIMIT \$13 OFFSET \$14$/);
    expect(select!.values!.slice(7, 10)).toEqual(["2026-01-01", null, "argo"]);
  });

  it("SUPER_ADMIN: escopo da empresa (responsável NULL), com os novos filtros", async () => {
    const { transactions } = await list("?q=argo&dateTo=2026-12-31", "SUPER_ADMIN");
    const [, select, count] = transactions[0]!;
    expect(select!.values!.slice(0, 2)).toEqual([TENANT_A, null]);
    expect(count!.values!.slice(0, 2)).toEqual([TENANT_A, null]);
  });

  it("combinação com os filtros existentes: tudo por AND, nada substituído", async () => {
    const { transactions, accountId } = await list("?status=DRAFT&plate=abc&clientName=ana&q=argo&dateFrom=2026-12-01");
    const [, select] = transactions[0]!;
    expect(select!.values!.slice(0, 12)).toEqual([TENANT_A, accountId, "DRAFT", null, "ABC", "ana", null, "2026-12-01", null, "argo", "ARGO", null]);
  });

  it.each([
    "?dateFrom=2026-02-30",
    "?dateFrom=2026-12-31&dateTo=2026-12-01",
    "?dateTo=hoje",
    "?dateFrom=1989-12-31",
    "?q=a",
    `?q=${"x".repeat(101)}`,
    `?q=${"x".repeat(201)}`,
    "?q=a%07b",
    "?search=argo",
    `?tenantId=${TENANT_A}`,
    "?dateFrom=2026-12-01&dateFrom=2026-12-02",
  ])("%s → 400 sem abrir transação", async (query) => {
    const { response, transactions } = await list(query);
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(transactions).toEqual([]);
  });
});
