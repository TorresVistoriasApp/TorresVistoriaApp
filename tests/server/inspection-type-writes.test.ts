import { readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { DatabaseQueryError, type Database, type DatabaseTransaction } from "../../server/src/infra/database/postgres.ts";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import type { PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import {
  INSPECTION_TYPE_PRICE_PATTERN,
  parseCreateInspectionType,
  parseUpdateInspectionType,
} from "../../server/src/modules/vistoria/inspection-types/inspection-type-input.ts";
import {
  INSERT_INSPECTION_TYPE_SQL,
  INSPECTION_TYPE_WRITE_SQL,
  UPDATE_INSPECTION_TYPE_SQL,
} from "../../server/src/modules/vistoria/inspection-types/inspection-type-repository.ts";
import { INSPECTION_TYPE_URL, INSPECTION_TYPES_URL } from "../../server/src/modules/vistoria/inspection-types/inspection-types.routes.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.7.5 — cadastro e edição do catálogo de tipos de vistoria, SEM banco real: aplicação real (`buildApp` + `inject`),
 * sessão do mecanismo existente, identidade controlada pelo teste e um `Database` falso que registra cada instrução.
 * RLS, privilégios do papel da API, índice único e vínculo com vistorias no PostgreSQL real:
 * inspection-types.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const TENANT_A = "00000000-0000-4000-8000-00000000000a";
const TENANT_B = "00000000-0000-4000-8000-00000000000b";
const TYPE_ID = "00000000-0000-4000-8000-000000000101";
const writeHeaders = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...writeHeaders, cookie, "x-torres-session": sessionIds.get(cookie)! });
const typeUrl = (id: string) => INSPECTION_TYPE_URL.replace(":id", id);

interface Logged {
  text: string;
  values: unknown[] | undefined;
}

/** Banco falso: só `transaction`. O INSERT/UPDATE devolve a linha a partir dos valores; `failWith` simula o SQLSTATE. */
function fakeDatabase(options: { found?: boolean; failWith?: string } = {}) {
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
          if (options.failWith) throw new DatabaseQueryError(options.failWith);
          if (text === INSERT_INSPECTION_TYPE_SQL) return result([{ id: TYPE_ID, name: values![1], price: values![2], sort_order: 0 }]);
          if (text === UPDATE_INSPECTION_TYPE_SQL) {
            if (options.found === false) return result([]);
            return result([{ id: values![1], name: values![2] ?? "Cautelar", price: values![3] ?? "100.00", sort_order: 3 }]);
          }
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

const member = (session: SessionPrincipal, role: "SUPER_ADMIN" | "INSPECTOR", tenantId = TENANT_A): PrincipalResolution => ({
  ok: true,
  principal: { type: "TENANT_MEMBER", accountId: session.accountId, sessionId: session.sessionId, tenantId, membershipId: "00000000-0000-4000-8000-0000000000d1", role },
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
  const as = async (role: "SUPER_ADMIN" | "INSPECTOR", tenantId = TENANT_A) => {
    const issued = await login();
    answers.push(member(issued.principal, role, tenantId));
    return cookieOf(issued);
  };
  return { app, answers, login, cookieOf, as };
}

describe("entrada do catálogo (Zod): mesmas regras dos CHECKs do banco", () => {
  it("cadastro: nome aparado; preço decimal em texto com 2 casas", () => {
    expect(parseCreateInspectionType({ name: "  Vistoria Cautelar  ", price: "350.00" })).toEqual({ name: "Vistoria Cautelar", price: "350.00" });
    expect(parseCreateInspectionType({ name: "A", price: "0.00" })).toEqual({ name: "A", price: "0.00" });
    expect(parseCreateInspectionType({ name: "x".repeat(120), price: "9999999999.99" }).name).toHaveLength(120);
  });

  it.each([
    ["sem nome", { price: "1.00" }],
    ["sem preço", { name: "Cautelar" }],
    ["nome vazio depois de aparar", { name: "   ", price: "1.00" }],
    ["nome com 121 caracteres", { name: "x".repeat(121), price: "1.00" }],
    ["nome com quebra de linha", { name: "Caut\nelar", price: "1.00" }],
    ["nome com caractere de controle C1", { name: "Caut\u0085elar", price: "1.00" }],
    ["preço negativo", { name: "Cautelar", price: "-1.00" }],
    ["preço sem casas", { name: "Cautelar", price: "350" }],
    ["preço com 1 casa", { name: "Cautelar", price: "350.0" }],
    ["preço com vírgula", { name: "Cautelar", price: "350,00" }],
    ["preço com zero à esquerda", { name: "Cautelar", price: "0350.00" }],
    ["preço acima de numeric(12,2)", { name: "Cautelar", price: "10000000000.00" }],
    ["preço em notação científica", { name: "Cautelar", price: "1e3" }],
    ["preço como número", { name: "Cautelar", price: 350 }],
    ["campo desconhecido", { name: "Cautelar", price: "1.00", tenantId: TENANT_B }],
    ["ativo/inativo", { name: "Cautelar", price: "1.00", isActive: false }],
    ["ordem", { name: "Cautelar", price: "1.00", sortOrder: 2 }],
  ])("cadastro recusado: %s", (_label, body) => {
    expect(() => parseCreateInspectionType(body)).toThrow(expect.objectContaining({ statusCode: 400, code: "VALIDATION_ERROR" }));
  });

  it("edição: ao menos um campo; só nome e/ou preço", () => {
    expect(parseUpdateInspectionType({ name: " Novo " })).toEqual({ name: "Novo" });
    expect(parseUpdateInspectionType({ price: "10.50" })).toEqual({ price: "10.50" });
    expect(parseUpdateInspectionType({ name: "Novo", price: "10.50" })).toEqual({ name: "Novo", price: "10.50" });
    for (const body of [{}, { name: "" }, { price: "abc" }, { id: TYPE_ID, name: "Novo" }, { isActive: true }]) {
      expect(() => parseUpdateInspectionType(body), JSON.stringify(body)).toThrow(expect.objectContaining({ statusCode: 400 }));
    }
  });

  it("o padrão do preço cabe em numeric(12,2) e coincide com o contrato de leitura", () => {
    expect(INSPECTION_TYPE_PRICE_PATTERN.test("9999999999.99")).toBe(true);
    expect(INSPECTION_TYPE_PRICE_PATTERN.test("10000000000.00")).toBe(false);
    // Toda saída aceita na entrada também é aceita pela leitura (\d{1,10}\.\d{2}).
    for (const price of ["0.00", "1.05", "350.00", "9999999999.99"]) expect(/^\d{1,10}\.\d{2}$/.test(price)).toBe(true);
  });
});

describe("SQL de escrita do catálogo", () => {
  it("empresa do escopo como $1, parametrizado, só nome e preço; aceito pela guarda de transação", () => {
    expect(INSPECTION_TYPE_WRITE_SQL).toEqual([INSERT_INSPECTION_TYPE_SQL, UPDATE_INSPECTION_TYPE_SQL]);
    expect(INSERT_INSPECTION_TYPE_SQL).toMatch(/^INSERT INTO vistoria\.inspection_types \(tenant_id, name, price\) VALUES \(\$1, \$2, \$3::numeric\) RETURNING /);
    expect(UPDATE_INSPECTION_TYPE_SQL).toMatch(
      /^UPDATE vistoria\.inspection_types SET name = COALESCE\(\$3::text, name\), price = COALESCE\(\$4::numeric, price\) WHERE tenant_id = \$1 AND id = \$2 AND is_active RETURNING /,
    );
    for (const sql of INSPECTION_TYPE_WRITE_SQL) {
      expect(sql).not.toMatch(/\$\{|'/);
      expect(sql).not.toMatch(/\bDELETE\b/i);
      expect(inspectStatement(sql, "transaction"), sql).toBeNull();
    }
  });
});

describe("POST /api/v1/vistoria/inspection-types (somente SUPER_ADMIN)", () => {
  it("SUPER_ADMIN → 201 com o tipo; UMA transação, contexto da empresa da SESSÃO e só nome e preço gravados", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const cookie = await as("SUPER_ADMIN", TENANT_B);
    const response = await app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: writeAs(cookie), payload: { name: " Vistoria Cautelar ", price: "350.00" } });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toEqual({ id: TYPE_ID, name: "Vistoria Cautelar", price: "350.00", sortOrder: 0 });
    expect(fake.transactions).toEqual([
      [
        { text: SET_TENANT_CONTEXT_SQL, values: [TENANT_B] },
        { text: INSERT_INSPECTION_TYPE_SQL, values: [TENANT_B, "Vistoria Cautelar", "350.00"] },
      ],
    ]);
    expect(fake.db.query).not.toHaveBeenCalled();
  });

  it("INSPECTOR → 403; PLATFORM_ADMIN → 403; sem sessão → 401; nenhuma transação", async () => {
    const fake = fakeDatabase();
    const { app, as, answers, login, cookieOf } = await setup(fake.db);
    const payload = { name: "Cautelar", price: "1.00" };
    const inspector = await as("INSPECTOR");
    const denied = await app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: writeAs(inspector), payload });
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: { code: "FORBIDDEN" } });

    const admin = await login("PLATFORM_ADMIN");
    answers.push({ ok: true, principal: { type: "PLATFORM_ADMIN", accountId: admin.principal.accountId, sessionId: admin.principal.sessionId } });
    expect((await app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: writeAs(cookieOf(admin)), payload })).statusCode).toBe(403);

    expect((await app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: writeHeaders, payload })).statusCode).toBe(401);
    expect(fake.transactions).toEqual([]);
  });

  it("CSRF: sem o cabeçalho da aplicação ou de outra origem → 403, sem transação", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const cookie = await as("SUPER_ADMIN");
    const headers = writeAs(cookie);
    const { "x-torres-request": _omitted, ...withoutMarker } = headers;
    for (const attempt of [withoutMarker, { ...headers, origin: "http://evil.test" }]) {
      const response = await app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: attempt, payload: { name: "Cautelar", price: "1.00" } });
      expect(response.statusCode).toBe(403);
    }
    expect(fake.transactions).toEqual([]);
  });

  it.each([
    ["número no preço (sem coerção)", { name: "Cautelar", price: 350 }],
    ["número no nome (sem coerção)", { name: 123, price: "1.00" }],
    ["booleano", { name: true, price: "1.00" }],
    ["nome nulo", { name: null, price: "1.00" }],
    ["sem preço", { name: "Cautelar" }],
    ["empresa no corpo", { name: "Cautelar", price: "1.00", tenantId: TENANT_B }],
    ["ativo no corpo", { name: "Cautelar", price: "1.00", isActive: false }],
    ["preço inválido", { name: "Cautelar", price: "1,00" }],
    ["nome só com espaços", { name: "   ", price: "1.00" }],
  ])("400 VALIDATION_ERROR: %s, sem transação e sem repetir o valor", async (_label, payload) => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const cookie = await as("SUPER_ADMIN");
    const response = await app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: writeAs(cookie), payload });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(response.body).not.toContain(TENANT_B);
    expect(fake.transactions).toEqual([]);
  });

  it("nome repetido na empresa (23505 do índice único) → 409 INSPECTION_TYPE_NAME_TAKEN, sem detalhe do banco", async () => {
    const { app, as } = await setup(fakeDatabase({ failWith: "23505" }).db);
    const cookie = await as("SUPER_ADMIN");
    const response = await app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: writeAs(cookie), payload: { name: "Cautelar", price: "1.00" } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: "INSPECTION_TYPE_NAME_TAKEN" } });
    expect(response.body).not.toMatch(/23505|inspection_types|SQLSTATE/);
  });

  it("outra falha do banco → 500 genérico (nunca vira 409); sem banco → 503", async () => {
    const failing = await setup(fakeDatabase({ failWith: "23514" }).db);
    const failed = await failing.app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: writeAs(await failing.as("SUPER_ADMIN")), payload: { name: "C", price: "1.00" } });
    expect(failed.statusCode).toBe(500);
    expect(failed.body).not.toMatch(/23514|inspection_types/);

    const offline = await setup(null);
    const unavailable = await offline.app.inject({ method: "POST", url: INSPECTION_TYPES_URL, headers: writeAs(await offline.as("SUPER_ADMIN")), payload: { name: "C", price: "1.00" } });
    expect(unavailable.statusCode).toBe(503);
  });
});

describe("PATCH /api/v1/vistoria/inspection-types/:id (somente SUPER_ADMIN)", () => {
  it("SUPER_ADMIN → 200; só os campos enviados (o ausente vai NULL e o banco mantém), na empresa da sessão", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const cookie = await as("SUPER_ADMIN");
    const response = await app.inject({ method: "PATCH", url: typeUrl(TYPE_ID), headers: writeAs(cookie), payload: { price: "410.90" } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ id: TYPE_ID, name: "Cautelar", price: "410.90", sortOrder: 3 });
    expect(fake.transactions[0]).toEqual([
      { text: SET_TENANT_CONTEXT_SQL, values: [TENANT_A] },
      { text: UPDATE_INSPECTION_TYPE_SQL, values: [TENANT_A, TYPE_ID, null, "410.90"] },
    ]);

    const renamed = await app.inject({ method: "PATCH", url: typeUrl(TYPE_ID), headers: writeAs(await as("SUPER_ADMIN")), payload: { name: " Leilão " } });
    expect(renamed.statusCode).toBe(200);
    expect(fake.transactions[1]![1]).toEqual({ text: UPDATE_INSPECTION_TYPE_SQL, values: [TENANT_A, TYPE_ID, "Leilão", null] });
  });

  it("inexistente, de outra empresa ou inativo → 404 INSPECTION_TYPE_NOT_FOUND (a mesma resposta)", async () => {
    const { app, as } = await setup(fakeDatabase({ found: false }).db);
    const response = await app.inject({ method: "PATCH", url: typeUrl(TYPE_ID), headers: writeAs(await as("SUPER_ADMIN")), payload: { name: "Outro" } });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: "INSPECTION_TYPE_NOT_FOUND" } });
  });

  it("nome já usado → 409; INSPECTOR → 403 sem transação", async () => {
    const conflict = await setup(fakeDatabase({ failWith: "23505" }).db);
    const taken = await conflict.app.inject({ method: "PATCH", url: typeUrl(TYPE_ID), headers: writeAs(await conflict.as("SUPER_ADMIN")), payload: { name: "Cautelar" } });
    expect(taken.statusCode).toBe(409);
    expect(taken.json()).toMatchObject({ error: { code: "INSPECTION_TYPE_NAME_TAKEN" } });

    const fake = fakeDatabase();
    const inspector = await setup(fake.db);
    const denied = await inspector.app.inject({ method: "PATCH", url: typeUrl(TYPE_ID), headers: writeAs(await inspector.as("INSPECTOR")), payload: { name: "X" } });
    expect(denied.statusCode).toBe(403);
    expect(fake.transactions).toEqual([]);
  });

  it.each([
    ["corpo vazio", {}],
    ["id no corpo", { id: TYPE_ID, name: "X" }],
    ["empresa no corpo", { tenantId: TENANT_B, name: "X" }],
    ["preço numérico", { price: 10 }],
    ["desativar", { isActive: false }],
    ["ordem", { sortOrder: 1 }],
  ])("400: %s", async (_label, payload) => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const response = await app.inject({ method: "PATCH", url: typeUrl(TYPE_ID), headers: writeAs(await as("SUPER_ADMIN")), payload });
    expect(response.statusCode).toBe(400);
    expect(fake.transactions).toEqual([]);
  });

  it("id fora do formato UUID → 400, sem transação", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const response = await app.inject({ method: "PATCH", url: typeUrl("1 OR 1=1"), headers: writeAs(await as("SUPER_ADMIN")), payload: { name: "X" } });
    expect(response.statusCode).toBe(400);
    expect(fake.transactions).toEqual([]);
  });
});

describe("rotas e política registradas", () => {
  it("POST e PATCH: requirePrincipal só TENANT_MEMBER com papel SUPER_ADMIN; GET continua para SUPER_ADMIN e INSPECTOR; sem DELETE", async () => {
    const { app } = await setup();
    await app.ready();
    const routes = app.routeAuthInventory.filter((entry) => entry.method !== "HEAD" && (entry.url === INSPECTION_TYPES_URL || entry.url === INSPECTION_TYPE_URL));
    const byKey = Object.fromEntries(routes.map((route) => [`${route.method} ${route.url}`, route]));
    expect(Object.keys(byKey).sort()).toEqual([`GET ${INSPECTION_TYPES_URL}`, `PATCH ${INSPECTION_TYPE_URL}`, `POST ${INSPECTION_TYPES_URL}`].sort());
    expect(byKey[`GET ${INSPECTION_TYPES_URL}`]).toMatchObject({ access: "principal", allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] });
    for (const key of [`POST ${INSPECTION_TYPES_URL}`, `PATCH ${INSPECTION_TYPE_URL}`]) {
      expect(byKey[key], key).toMatchObject({ product: "vistoria", access: "principal", allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] });
    }
  });
});

describe("migration grant-runtime-inspection-type-writes (texto, sem banco)", () => {
  const NAME = "grant-runtime-inspection-type-writes";
  const executable = (sql: string) =>
    sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n")
      .replace(/\s+/g, " ")
      .trim();

  async function parts() {
    const files = await listMigrationFiles();
    const file = files.find((name) => name.endsWith(`_${NAME}`));
    expect(file).toBeDefined();
    const sql = readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8");
    const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
    return { files, file: file!, up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
  }

  it("existe uma única vez, depois da criação do catálogo e da concessão geral de privilégios", async () => {
    const { files, file } = await parts();
    expect(files.filter((name) => name.endsWith(`_${NAME}`))).toEqual([file]);
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    expect(index(NAME)).toBeGreaterThan(index("grant-runtime-role-privileges"));
    expect(index("grant-runtime-role-privileges")).toBeGreaterThan(index("create-vistoria-inspection-types"));
  });

  it("Up: confere torres_runtime antes; concede SÓ INSERT (empresa, nome, preço) e UPDATE (nome, preço)", async () => {
    const { up } = await parts();
    const guard = up.search(/rolname = 'torres_runtime'/);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(up.search(/\bGRANT\b/));
    const grants = [...up.matchAll(/GRANT ([^;]+?) ON ([^;]+?) TO ([^;]+);/g)].map((m) => `${m[1]} ON ${m[2]} TO ${m[3]}`);
    expect(grants).toEqual([
      "INSERT (tenant_id, name, price) ON vistoria.inspection_types TO torres_runtime",
      "UPDATE (name, price) ON vistoria.inspection_types TO torres_runtime",
    ]);
    expect(up).not.toMatch(/\b(DELETE|TRUNCATE|REFERENCES|TRIGGER|ALL)\b[^;]*\bON\b/i);
    expect(up).not.toMatch(/\b(CREATE|ALTER|DROP)\s+(TABLE|FUNCTION|TRIGGER|INDEX|POLICY|ROLE)\b/i);
    expect(up).not.toMatch(/\b(INSERT INTO|DELETE FROM|UPDATE vistoria|SECURITY DEFINER|TO PUBLIC|WITH GRANT OPTION)\b/i);
  });

  it("Down: revoga exatamente o que o Up concedeu, sem CASCADE e sem tocar em dados", async () => {
    const { down } = await parts();
    expect(down).toBe(
      "REVOKE UPDATE (name, price) ON vistoria.inspection_types FROM torres_runtime; " +
        "REVOKE INSERT (tenant_id, name, price) ON vistoria.inspection_types FROM torres_runtime;",
    );
  });
});
