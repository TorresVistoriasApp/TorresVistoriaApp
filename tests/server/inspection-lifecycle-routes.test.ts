import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { DatabaseQueryError, type Database, type DatabaseTransaction } from "../../server/src/infra/database/postgres.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import { HAS_ACTIVE_FACTOR_SQL } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import type { PrincipalLoader, PrincipalResolution } from "../../server/src/modules/auth/principal/load-principal.ts";
import type { RecentMfaService } from "../../server/src/modules/auth/session/recent-mfa.ts";
import { LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, RECHECK_LOCKED_MFA_ELEVATION_SQL, type RecentMfaState } from "../../server/src/modules/auth/session/session-elevation-repository.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { parseUpdateInspection } from "../../server/src/modules/vistoria/inspections/inspection-input.ts";
import {
  ACTIVE_TYPE_EXISTS_SQL,
  ARCHIVE_COMPLETED_INSPECTION_SQL,
  ARCHIVE_INSPECTION_SQL,
  INSERT_INSPECTION_EVENT_SQL,
  LOCK_INSPECTION_SQL,
  SOFT_DELETE_INSPECTION_SQL,
  UNARCHIVE_INSPECTION_SQL,
  UPDATE_INSPECTION_CONTENT_SQL,
} from "../../server/src/modules/vistoria/inspections/inspection-repository.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { GET_LAUDO_SQL } from "../../server/src/modules/vistoria/laudos/laudo-repository.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.4.4.4 (etapa 2) — edição e ciclo de vida SEM banco real: aplicação real (`buildApp` + `inject`),
 * sessão do mecanismo existente (banco falso em memória) e um `Database` falso que responde por
 * instrução e registra a ordem de tudo na transação. O comportamento no PostgreSQL real (bloqueio,
 * concorrência, gatilhos, RLS, rollback) está em inspection-lifecycle-routes.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const TENANT_A = "00000000-0000-4000-8000-00000000000a";
const TYPE_ID = "00000000-0000-4000-8000-000000000101";
const OTHER_TYPE_ID = "00000000-0000-4000-8000-000000000102";
/** uuid COM letras hexadecimais (minúsculas, como o banco devolve): a versão em maiúsculas é de fato diferente. */
const HEX_TYPE_ID = "abcdef01-2345-4bcd-8ef0-0123456789ab";
const ID = "00000000-0000-4000-8000-000000000201";
const OTHER_ACCOUNT = "00000000-0000-4000-8000-0000000000c9";
const writeHeaders = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const URL_ONE = `${INSPECTIONS_URL}/${ID}`;

interface Logged {
  text: string;
  values: unknown[] | undefined;
}

/** Linha como o banco devolve (mesmas colunas de DETAIL_COLUMNS + status_before_archive). */
function row(overrides: Record<string, unknown> = {}) {
  return {
    id: ID,
    number: 7,
    status: "DRAFT",
    status_before_archive: null,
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

/** Ordem das colunas de UPDATE_INSPECTION_CONTENT_SQL ($5..$24). */
const CONTENT_COLUMNS = [
  "inspection_type_id", "inspection_date", "inspection_time", "location", "client_name", "client_document", "client_phone",
  "client_email", "plate", "chassis", "renavam", "brand", "model", "version", "color", "fuel", "manufacture_year",
  "model_year", "mileage", "situation",
] as const;

/** Banco falso: só `transaction`; responde por instrução a partir da linha "bloqueada". */
/**
 * `elevation` (P1.5.2.5.3): resposta da reconferência N4 na transação — `true` (padrão) há elevação válida
 * travada; `false` não há (revogada/expirada entre a pré-verificação e a transação). `withoutFactor`: conta
 * sem fator ativo (só fora de production).
 */
function fakeDatabase(
  options: {
    locked?: ReturnType<typeof row> | null;
    typeActive?: boolean;
    failOn?: string;
    elevation?: boolean;
    withoutFactor?: boolean;
    sessionActive?: boolean;
    /** P1.6.10: a vistoria tem laudo emitido (arquivar COMPLETED). */
    laudo?: boolean;
  } = {},
) {
  const transactions: Logged[][] = [];
  const locked = options.locked === undefined ? row() : options.locked;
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
          if (text === options.failOn) throw new DatabaseQueryError("23514");
          const result = (rows: unknown[]) => ({ rows, rowCount: rows.length }) as never;
          if (text === SET_TENANT_CONTEXT_SQL) return result([{ set_config: values?.[0] }]);
          if (text === LOCK_RECENT_MFA_ELEVATION_SQL) {
            return result(options.elevation === false ? [] : [{ id: "00000000-0000-4000-8000-0000000000e1", expires_at: new Date(Date.now() + 60_000) }]);
          }
          if (text === RECHECK_LOCKED_MFA_ELEVATION_SQL) return result([{ id: values?.[2] }]);
          if (text === LOCK_ACTIVE_SESSION_SQL) return result(options.sessionActive === false ? [] : [{ id: values?.[0] }]);
          if (text === HAS_ACTIVE_FACTOR_SQL) return result([{ has_active: !options.withoutFactor }]);
          if (text === LOCK_INSPECTION_SQL) return result(locked ? [locked] : []);
          if (text === ACTIVE_TYPE_EXISTS_SQL) return result(options.typeActive === false ? [] : [{ "?column?": 1 }]);
          const next = { ...locked!, row_version: locked!.row_version + 1 };
          if (text === UPDATE_INSPECTION_CONTENT_SQL) {
            const content = Object.fromEntries(CONTENT_COLUMNS.map((column, index) => [column, values![index + 4]]));
            return result([{ ...next, ...content }]);
          }
          if (text === ARCHIVE_INSPECTION_SQL || text === ARCHIVE_COMPLETED_INSPECTION_SQL) return result([{ ...next, status: "ARCHIVED", status_before_archive: locked!.status }]);
          if (text === GET_LAUDO_SQL) {
            return result(
              options.laudo
                ? [{ id: ID, laudo_number: "TV-2026-000001", verification_code: "TV-AAAA-BBBB-CCCC", content_digest: "a".repeat(64), object_key: "x", size_bytes: 1, sha256: "b".repeat(64), issued_by_account_id: ID, issued_at: new Date().toISOString() }]
                : [],
            );
          }
          if (text === UNARCHIVE_INSPECTION_SQL) return result([{ ...next, status: locked!.status_before_archive, status_before_archive: null }]);
          if (text === SOFT_DELETE_INSPECTION_SQL) return result([{ status: locked!.status, row_version: next.row_version }]);
          if (text === INSERT_INSPECTION_EVENT_SQL) return result([]);
          throw new Error(`SQL inesperado no teste: ${text.slice(0, 60)}`);
        },
      };
      return work(tx);
    }) as Database["transaction"],
    ping: async () => undefined,
    close: async () => undefined,
  };
  return { db, transactions, texts: () => transactions.flat().map((entry) => entry.text) };
}

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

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

/** Estado N4 lido pelo plugin (P1.5.2.5.3). Padrão: conta com fator e elevação válida. */
const ELEVATED: RecentMfaState = { factorActive: true, elevatedUntil: new Date(Date.now() + 10 * 60_000) };

async function setup(database: Database, recentState: RecentMfaState = ELEVATED) {
  // Log em nível info capturado: distingue a ORIGEM de um 403 (CSRF_REJECTED × ROLE_NOT_ALLOWED).
  const config = loadConfig({ ...ENV, API_LOG_LEVEL: "info" });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const answers: PrincipalResolution[] = [];
  const loadPrincipal = vi.fn(async (): Promise<PrincipalResolution> => answers.shift() ?? { ok: false, reason: "membership_not_found" });
  const principals: PrincipalLoader = { loadPrincipal };
  const lines: string[] = [];
  const readState = vi.fn(async (): Promise<RecentMfaState> => recentState);
  const recentMfa: RecentMfaService = { readState };
  const app = await buildApp({ config, sessions, principals, database, recentMfa, logDestination: { write: (chunk) => void lines.push(chunk) } });
  apps.push(app);
  const as = async (role: "SUPER_ADMIN" | "INSPECTOR") => {
    const issued = (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType: "TENANT_MEMBER" })) as IssuedSession;
    answers.push(member(issued.principal, role));
    return { cookie: `${COOKIE}=${issued.token.reveal()}`, accountId: issued.principal.accountId, sessionId: issued.principal.sessionId };
  };
  const logEntries = (code: string) =>
    lines
      .join("")
      .split("\n")
      .filter((line) => line.includes(`"code":"${code}"`))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { app, as, loadPrincipal, logEntries, readState };
}

/**
 * Uma requisição com sessão do papel indicado sobre um banco falso novo. Sempre com os cabeçalhos
 * CSRF completos (inclusive `Content-Type: application/json`, exigido em TODO método mutável);
 * `withoutContentType` existe só para provar a recusa do CSRF.
 */
async function call(
  role: "SUPER_ADMIN" | "INSPECTOR",
  request: { method: "PATCH" | "POST" | "DELETE"; url: string; payload?: unknown; withoutContentType?: true },
  dbOptions: Parameters<typeof fakeDatabase>[0] = {},
  recentState?: RecentMfaState,
) {
  const fake = fakeDatabase(dbOptions);
  const { app, as, loadPrincipal, logEntries, readState } = await setup(fake.db, recentState);
  const { cookie, accountId, sessionId } = await as(role);
  const { withoutContentType, ...injected } = request;
  const headers = withoutContentType ? { origin: ORIGIN, "x-torres-request": "1", cookie } : { ...writeHeaders, cookie, "x-torres-session": sessionId };
  const response = await app.inject({ ...injected, headers } as never);
  return { response, fake, accountId, loadPrincipal, logEntries, readState };
}

const patch = (role: "SUPER_ADMIN" | "INSPECTOR", payload: unknown, dbOptions?: Parameters<typeof fakeDatabase>[0]) =>
  call(role, { method: "PATCH", url: URL_ONE, payload }, dbOptions);

describe("SQL do ciclo de vida", () => {
  it("parametrizado, aceito pela guarda de transação, sem DELETE físico", () => {
    for (const sql of [LOCK_INSPECTION_SQL, UPDATE_INSPECTION_CONTENT_SQL, ARCHIVE_INSPECTION_SQL, UNARCHIVE_INSPECTION_SQL, SOFT_DELETE_INSPECTION_SQL, INSERT_INSPECTION_EVENT_SQL]) {
      expect(inspectStatement(sql, "transaction"), sql).toBeNull();
      expect(sql, sql).not.toMatch(/\bDELETE\s+FROM\b|\bTRUNCATE\b/i);
    }
    expect(LOCK_INSPECTION_SQL).toMatch(/WHERE tenant_id = \$1 AND id = \$2 AND deleted_at IS NULL AND \(\$3::uuid IS NULL OR responsible_account_id = \$3\)\s+FOR UPDATE$/);
    for (const sql of [UPDATE_INSPECTION_CONTENT_SQL, ARCHIVE_INSPECTION_SQL, UNARCHIVE_INSPECTION_SQL, SOFT_DELETE_INSPECTION_SQL]) {
      expect(sql, sql).toMatch(/WHERE tenant_id = \$1 AND id = \$2 AND row_version = \$3/);
    }
    expect(ARCHIVE_INSPECTION_SQL).toContain("status_before_archive = status");
    expect(UNARCHIVE_INSPECTION_SQL).toContain("SET status = status_before_archive");
  });
});

describe("entrada do PATCH (Zod)", () => {
  it("ausente ≠ null: só os campos presentes entram; vazio vira null; rowVersion obrigatório; ao menos um campo", () => {
    expect(parseUpdateInspection({ rowVersion: 3, clientName: " Ana ", plate: null, location: "" })).toEqual({
      rowVersion: 3,
      changes: { clientName: "Ana", plate: null, location: null },
    });
    expect(() => parseUpdateInspection({ clientName: "Ana" })).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => parseUpdateInspection({ rowVersion: 1 })).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => parseUpdateInspection({ rowVersion: 0, clientName: "Ana" })).toThrow(expect.objectContaining({ statusCode: 400 }));
    expect(() => parseUpdateInspection({ rowVersion: 1, status: "ARCHIVED" })).toThrow(expect.objectContaining({ statusCode: 400 }));
  });
});

describe("PATCH /api/v1/vistoria/inspections/:id", () => {
  it("SUPER_ADMIN: bloqueio no escopo da empresa → UPDATE guardado por versão → evento só com NOMES, na mesma transação", async () => {
    const { response, fake, accountId } = await patch(
      "SUPER_ADMIN",
      { rowVersion: 1, clientName: " Novo Cliente ", plate: null },
      { locked: row({ plate: "ABC1D23", brand: "Marca", client_name: null }) },
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ clientName: "Novo Cliente", plate: null, brand: "Marca", rowVersion: 2 });

    expect(fake.transactions).toHaveLength(1);
    const [context, lock, update, event] = fake.transactions[0]!;
    expect(context).toEqual({ text: SET_TENANT_CONTEXT_SQL, values: [TENANT_A] });
    expect(lock).toEqual({ text: LOCK_INSPECTION_SQL, values: [TENANT_A, ID, null] });
    expect(update!.text).toBe(UPDATE_INSPECTION_CONTENT_SQL);
    expect(update!.values!.slice(0, 4)).toEqual([TENANT_A, ID, 1, null]);
    const content = Object.fromEntries(CONTENT_COLUMNS.map((column, index) => [column, update!.values![index + 4]]));
    expect(content).toMatchObject({ client_name: "Novo Cliente", plate: null, brand: "Marca" }); // ausente = mantido
    expect(event).toEqual({
      text: INSERT_INSPECTION_EVENT_SQL,
      values: [TENANT_A, ID, accountId, "updated", "DRAFT", "DRAFT", ["client_name", "plate"], 2],
    });
    expect(JSON.stringify(event!.values)).not.toMatch(/Novo Cliente|ABC1D23|Marca/);
  });

  it("INSPECTOR: o bloqueio e o UPDATE filtram pela própria conta como responsável", async () => {
    const { response, fake, accountId } = await patch("INSPECTOR", { rowVersion: 1, location: "Pátio" });
    expect(response.statusCode).toBe(200);
    const [, lock, update] = fake.transactions[0]!;
    expect(lock!.values).toEqual([TENANT_A, ID, accountId]);
    expect(update!.values!.slice(0, 4)).toEqual([TENANT_A, ID, 1, accountId]);
  });

  it.each([
    { tenantId: TENANT_A },
    { tenant_id: TENANT_A },
    { id: ID },
    { number: 9 },
    { status: "DRAFT" },
    { statusBeforeArchive: "DRAFT" },
    { archivedAt: "2026-12-01T00:00:00Z" },
    { deletedAt: "2026-12-01T00:00:00Z" },
    { deletedByAccountId: OTHER_ACCOUNT },
    { responsibleAccountId: OTHER_ACCOUNT },
    { createdByAccountId: OTHER_ACCOUNT },
    { createdAt: "2026-12-01T00:00:00Z" },
    { accountId: OTHER_ACCOUNT },
    { membershipId: OTHER_ACCOUNT },
    { role: "SUPER_ADMIN" },
    { campoInventado: 1 },
  ])("campo imutável ou desconhecido %j → 400 sem abrir transação", async (extra) => {
    const { response, fake } = await patch("SUPER_ADMIN", { rowVersion: 1, clientName: "X", ...extra });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(fake.transactions).toEqual([]);
  });

  it.each([{}, { clientName: "X" }, { rowVersion: 1 }, { rowVersion: 0, clientName: "X" }, { rowVersion: 2_147_483_648, clientName: "X" }])(
    "corpo %j inválido (rowVersion ausente/fora da faixa ou nenhum campo) → 400 sem transação",
    async (payload) => {
      const { response, fake } = await patch("SUPER_ADMIN", payload);
      expect(response.statusCode).toBe(400);
      expect(fake.transactions).toEqual([]);
    },
  );

  it("sem mudança efetiva (inclusive hora HH:MM vs HH:MM:SS e uuid em maiúsculas): 200, sem UPDATE, sem evento, mesma versão", async () => {
    const upper = HEX_TYPE_ID.toUpperCase();
    expect(upper).not.toBe(HEX_TYPE_ID); // o caso de maiúsculas é real, não um no-op do teste
    const { response, fake } = await patch(
      "SUPER_ADMIN",
      { rowVersion: 4, clientName: "Fulano", inspectionTime: "14:30", inspectionTypeId: upper },
      { locked: row({ client_name: "Fulano", inspection_time: "14:30:00", inspection_type_id: HEX_TYPE_ID, row_version: 4 }) },
    );
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ rowVersion: 4, clientName: "Fulano", inspectionTypeId: HEX_TYPE_ID });
    expect(fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_INSPECTION_SQL]); // nem catálogo, nem UPDATE, nem evento
  });

  it("uuid em maiúsculas de OUTRO tipo continua sendo mudança (a equivalência é só de caixa)", async () => {
    const { response, fake } = await patch(
      "SUPER_ADMIN",
      { rowVersion: 1, inspectionTypeId: HEX_TYPE_ID.toUpperCase() },
      { locked: row({ inspection_type_id: TYPE_ID }) },
    );
    expect(response.statusCode).toBe(200);
    expect(fake.texts()).toContain(UPDATE_INSPECTION_CONTENT_SQL);
    expect(fake.transactions[0]!.at(-1)!.values![6]).toEqual(["inspection_type_id"]);
  });

  it.each([
    ["rowVersion booleano", { rowVersion: true, clientName: "X" }, "/rowVersion"],
    ["rowVersion texto", { rowVersion: "1", clientName: "X" }, "/rowVersion"],
    ["rowVersion lista", { rowVersion: [1], clientName: "X" }, "/rowVersion"],
    ["rowVersion null", { rowVersion: null, clientName: "X" }, "/rowVersion"],
    ["texto como número", { rowVersion: 1, clientName: 123 }, "/clientName"],
    ["texto como booleano", { rowVersion: 1, plate: false }, "/plate"],
    ["texto como lista", { rowVersion: 1, location: ["Pátio"] }, "/location"],
    ["data como número", { rowVersion: 1, inspectionDate: 20261208 }, "/inspectionDate"],
    ["uuid como lista", { rowVersion: 1, inspectionTypeId: [TYPE_ID] }, "/inspectionTypeId"],
    ["enum como número", { rowVersion: 1, situation: 1 }, "/situation"],
    ["número como texto", { rowVersion: 1, mileage: "1000" }, "/mileage"],
    ["número como booleano", { rowVersion: 1, modelYear: true }, "/modelYear"],
    ["número como lista", { rowVersion: 1, manufactureYear: [2020] }, "/manufactureYear"],
  ])("tipo JSON original incompatível (%s) → 400 antes da coerção, sem transação", async (_label, payload, path) => {
    const { response, fake } = await patch("SUPER_ADMIN", payload);
    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body).toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    expect(body.error.details).toEqual([expect.objectContaining({ location: "body", path, rule: "type" })]);
    expect(fake.transactions).toEqual([]);
  });

  it("tipos corretos (inclusive null e campos ausentes) passam pelo preValidation sem alteração", async () => {
    const { response, fake } = await patch("SUPER_ADMIN", { rowVersion: 1, clientName: "Ana", mileage: 1000, plate: null, modelYear: null });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ clientName: "Ana", mileage: 1000, plate: null, modelYear: null });
    expect(fake.transactions[0]![2]!.values![2]).toBe(1); // rowVersion chega como o número enviado
  });

  it("nome desconhecido com tipo qualquer continua recusado pelo propertyNames (400)", async () => {
    const { response, fake } = await patch("SUPER_ADMIN", { rowVersion: 1, clientName: "X", tenantId: 5 });
    expect(response.statusCode).toBe(400);
    expect(fake.transactions).toEqual([]);
  });

  it("versão desatualizada → 409 INSPECTION_VERSION_CONFLICT, nada gravado", async () => {
    const { response, fake } = await patch("SUPER_ADMIN", { rowVersion: 1, clientName: "X" }, { locked: row({ row_version: 2 }) });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: "INSPECTION_VERSION_CONFLICT" } });
    expect(fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_INSPECTION_SQL]);
  });

  it.each(["ARCHIVED", "COMPLETED"])("estado %s → 409 INSPECTION_INVALID_STATE, nada gravado", async (status) => {
    const { response, fake } = await patch(
      "SUPER_ADMIN",
      { rowVersion: 1, clientName: "X" },
      { locked: row({ status, status_before_archive: status === "ARCHIVED" ? "DRAFT" : null }) },
    );
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: "INSPECTION_INVALID_STATE" } });
    expect(fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_INSPECTION_SQL]);
  });

  it("fora do escopo, de outra empresa ou excluída → 404 (mesma resposta)", async () => {
    const { response } = await patch("INSPECTOR", { rowVersion: 1, clientName: "X" }, { locked: null });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: "INSPECTION_NOT_FOUND" } });
  });

  it("troca para tipo inexistente/inativo/de outra empresa → 422; manter o tipo atual não consulta o catálogo", async () => {
    const changed = await patch("SUPER_ADMIN", { rowVersion: 1, inspectionTypeId: OTHER_TYPE_ID }, { locked: row({ inspection_type_id: TYPE_ID }), typeActive: false });
    expect(changed.response.statusCode).toBe(422);
    expect(changed.fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_INSPECTION_SQL, ACTIVE_TYPE_EXISTS_SQL]);
    expect(changed.fake.transactions[0]![2]!.values).toEqual([TENANT_A, OTHER_TYPE_ID]);

    const kept = await patch("SUPER_ADMIN", { rowVersion: 1, inspectionTypeId: TYPE_ID, clientName: "Y" }, { locked: row({ inspection_type_id: TYPE_ID }), typeActive: false });
    expect(kept.response.statusCode).toBe(200);
    expect(kept.fake.texts()).not.toContain(ACTIVE_TYPE_EXISTS_SQL);
  });

  it("falha ao gravar o evento → 500 genérico (transação desfeita), sem dado nem SQL na resposta", async () => {
    const { response } = await patch("SUPER_ADMIN", { rowVersion: 1, clientName: "Pessoa Sigilosa" }, { failOn: INSERT_INSPECTION_EVENT_SQL });
    expect(response.statusCode).toBe(500);
    expect(response.body).not.toMatch(/Pessoa Sigilosa|UPDATE|inspection_events/);
  });

  it("sem CSRF → 403 sem transação", async () => {
    const fake = fakeDatabase();
    const { app, as } = await setup(fake.db);
    const { cookie } = await as("SUPER_ADMIN");
    const response = await app.inject({ method: "PATCH", url: URL_ONE, headers: { "content-type": "application/json", cookie }, payload: { rowVersion: 1, clientName: "X" } });
    expect(response.statusCode).toBe(403);
    expect(fake.transactions).toEqual([]);
  });
});

describe("POST /:id/archive e /:id/unarchive", () => {
  const archive = (role: "SUPER_ADMIN" | "INSPECTOR", payload: unknown, dbOptions?: Parameters<typeof fakeDatabase>[0]) =>
    call(role, { method: "POST", url: `${URL_ONE}/archive`, payload }, dbOptions);
  const unarchive = (role: "SUPER_ADMIN" | "INSPECTOR", payload: unknown, dbOptions?: Parameters<typeof fakeDatabase>[0]) =>
    call(role, { method: "POST", url: `${URL_ONE}/unarchive`, payload }, dbOptions);

  it("arquivar DRAFT (INSPECTOR no seu escopo): bloqueio → UPDATE guardado → evento archived DRAFT→ARCHIVED", async () => {
    const { response, fake, accountId } = await archive("INSPECTOR", { rowVersion: 1 });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: "ARCHIVED", rowVersion: 2 });
    const [, lock, update, event] = fake.transactions[0]!;
    expect(lock!.values).toEqual([TENANT_A, ID, accountId]);
    expect(update).toEqual({ text: ARCHIVE_INSPECTION_SQL, values: [TENANT_A, ID, 1, accountId] });
    expect(event).toEqual({ text: INSERT_INSPECTION_EVENT_SQL, values: [TENANT_A, ID, accountId, "archived", "DRAFT", "ARCHIVED", [], 2] });
  });

  it("arquivar COMPLETED sem laudo → 409 INSPECTION_REPORT_REQUIRED (P1.6.10: com laudo, arquiva); arquivar ARCHIVED → 409 INVALID_STATE", async () => {
    const completed = await archive("SUPER_ADMIN", { rowVersion: 1 }, { locked: row({ status: "COMPLETED" }) });
    expect(completed.response.statusCode).toBe(409);
    expect(completed.response.json()).toMatchObject({ error: { code: "INSPECTION_REPORT_REQUIRED" } });
    expect(completed.fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_INSPECTION_SQL, GET_LAUDO_SQL]);

    const withLaudo = await archive("SUPER_ADMIN", { rowVersion: 1 }, { locked: row({ status: "COMPLETED" }), laudo: true });
    expect(withLaudo.response.statusCode).toBe(200);
    expect(withLaudo.fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_INSPECTION_SQL, GET_LAUDO_SQL, ARCHIVE_COMPLETED_INSPECTION_SQL, INSERT_INSPECTION_EVENT_SQL]);
    const [, , , , event] = withLaudo.fake.transactions[0]!;
    expect(event!.values).toEqual([TENANT_A, ID, withLaudo.accountId, "archived", "COMPLETED", "ARCHIVED", [], 2]);

    const archived = await archive("SUPER_ADMIN", { rowVersion: 1 }, { locked: row({ status: "ARCHIVED", status_before_archive: "DRAFT" }) });
    expect(archived.response.statusCode).toBe(409);
    expect(archived.response.json()).toMatchObject({ error: { code: "INSPECTION_INVALID_STATE" } });
  });

  it.each([
    ["DRAFT", "DRAFT"],
    ["COMPLETED", "COMPLETED"],
  ])("desarquivar restaura o status guardado (%s) — evento unarchived ARCHIVED→%s", async (before, expected) => {
    const { response, fake, accountId } = await unarchive("SUPER_ADMIN", { rowVersion: 3 }, { locked: row({ status: "ARCHIVED", status_before_archive: before, row_version: 3 }) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ status: expected, rowVersion: 4 });
    const [, , update, event] = fake.transactions[0]!;
    expect(update).toEqual({ text: UNARCHIVE_INSPECTION_SQL, values: [TENANT_A, ID, 3, null] });
    expect(event).toEqual({ text: INSERT_INSPECTION_EVENT_SQL, values: [TENANT_A, ID, accountId, "unarchived", "ARCHIVED", expected, [], 4] });
  });

  it("desarquivar o que não está arquivado → 409 INVALID_STATE", async () => {
    const { response, fake } = await unarchive("SUPER_ADMIN", { rowVersion: 1 });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: "INSPECTION_INVALID_STATE" } });
    expect(fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_INSPECTION_SQL]);
  });

  it.each([{}, { rowVersion: 1, status: "COMPLETED" }, { rowVersion: 1, statusBeforeArchive: "COMPLETED" }, { rowVersion: 1, tenantId: TENANT_A }])(
    "corpo %j → 400 sem transação (o destino nunca vem do cliente)",
    async (payload) => {
      for (const send of [archive, unarchive]) {
        const { response, fake } = await send("SUPER_ADMIN", payload);
        expect(response.statusCode).toBe(400);
        expect(fake.transactions).toEqual([]);
      }
    },
  );

  it.each([{ rowVersion: true }, { rowVersion: "1" }, { rowVersion: [1] }, { rowVersion: null }])(
    "rowVersion %j com tipo JSON errado → 400 (rule type) antes da coerção, sem transação",
    async (payload) => {
      for (const send of [archive, unarchive]) {
        const { response, fake } = await send("SUPER_ADMIN", payload);
        expect(response.statusCode).toBe(400);
        expect(response.json().error.details).toEqual([expect.objectContaining({ location: "body", path: "/rowVersion", rule: "type" })]);
        expect(fake.transactions).toEqual([]);
      }
    },
  );

  it("versão desatualizada → 409; fora do escopo → 404", async () => {
    const stale = await archive("SUPER_ADMIN", { rowVersion: 1 }, { locked: row({ row_version: 5 }) });
    expect(stale.response.json()).toMatchObject({ error: { code: "INSPECTION_VERSION_CONFLICT" } });
    const missing = await unarchive("INSPECTOR", { rowVersion: 1 }, { locked: null });
    expect(missing.response.statusCode).toBe(404);
  });
});

describe("DELETE /api/v1/vistoria/inspections/:id?rowVersion=n", () => {
  // Contrato: rowVersion na querystring; corpo `{}` com Content-Type: application/json (exigido pelo CSRF).
  const remove = (role: "SUPER_ADMIN" | "INSPECTOR", query: string, dbOptions?: Parameters<typeof fakeDatabase>[0], recentState?: RecentMfaState) =>
    call(role, { method: "DELETE", url: `${URL_ONE}${query}`, payload: {} }, dbOptions, recentState);

  it("SUPER_ADMIN, DRAFT: 204; exclusão LÓGICA pela conta da sessão; evento deleted DRAFT→DRAFT; nenhum DELETE físico", async () => {
    const { response, fake, accountId } = await remove("SUPER_ADMIN", "?rowVersion=1");
    expect(response.statusCode).toBe(204);
    expect(response.body).toBe("");
    const [, session, recent, recheck, lock, update, event] = fake.transactions[0]!;
    // N4 reconferido NA transação, antes de travar a vistoria (P1.5.2.5.3).
    expect([session!.text, recent!.text, recheck!.text]).toEqual([LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, RECHECK_LOCKED_MFA_ELEVATION_SQL]);
    expect(lock!.values).toEqual([TENANT_A, ID, null]);
    expect(update).toEqual({ text: SOFT_DELETE_INSPECTION_SQL, values: [TENANT_A, ID, 1, accountId, null] });
    expect(event).toEqual({ text: INSERT_INSPECTION_EVENT_SQL, values: [TENANT_A, ID, accountId, "deleted", "DRAFT", "DRAFT", [], 2] });
    expect(fake.texts().some((text) => /^\s*DELETE\b/i.test(text))).toBe(false);
  });

  it("ARCHIVED vinda de DRAFT: 204, status continua ARCHIVED no evento", async () => {
    const { response, fake } = await remove("SUPER_ADMIN", "?rowVersion=2", { locked: row({ status: "ARCHIVED", status_before_archive: "DRAFT", row_version: 2 }) });
    expect(response.statusCode).toBe(204);
    expect(fake.transactions[0]![6]!.values!.slice(3, 6)).toEqual(["deleted", "ARCHIVED", "ARCHIVED"]);
  });

  it.each([
    ["COMPLETED", null],
    ["ARCHIVED", "COMPLETED"],
  ])("estado %s (anterior %s) → 409 INVALID_STATE, nada gravado", async (status, before) => {
    const { response, fake } = await remove("SUPER_ADMIN", "?rowVersion=1", { locked: row({ status, status_before_archive: before }) });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject({ error: { code: "INSPECTION_INVALID_STATE" } });
    expect(fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, RECHECK_LOCKED_MFA_ELEVATION_SQL, LOCK_INSPECTION_SQL]);
  });

  // ---- N4 (P1.5.2.5.3) ----

  it("N4: conta com fator e SEM elevação → 403 MFA_ELEVATION_REQUIRED antes do handler; nenhuma transação", async () => {
    const { response, fake, readState, logEntries } = await remove("SUPER_ADMIN", "?rowVersion=1", {}, { factorActive: true, elevatedUntil: null });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "MFA_ELEVATION_REQUIRED" } });
    expect(readState).toHaveBeenCalledTimes(1);
    expect(logEntries("MFA_ELEVATION_REQUIRED")).toContainEqual(expect.objectContaining({ factorActive: true, method: "DELETE", product: "vistoria" }));
    expect(fake.transactions).toEqual([]);
  });

  it("N4: a pré-verificação recebe a sessão e a conta DA SESSÃO (nada do cliente)", async () => {
    const { response, readState, accountId } = await remove("SUPER_ADMIN", "?rowVersion=1");
    expect(response.statusCode).toBe(204);
    expect(readState).toHaveBeenCalledWith({ sessionId: expect.any(String), accountId });
  });

  it("N4 anti-TOCTOU: elevação válida na pré-verificação, revogada/expirada antes da transação → 403 e rollback, vistoria intocada", async () => {
    const { response, fake } = await remove("SUPER_ADMIN", "?rowVersion=1", { elevation: false });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "MFA_ELEVATION_REQUIRED" } });
    // Reconferência falhou: só a trava N4 (e a alternativa sem fator, também recusada); nada da vistoria.
    expect(fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, HAS_ACTIVE_FACTOR_SQL]);
  });

  it("N4: sessão revogada antes da transação → 403 sem chegar à elevação nem à vistoria", async () => {
    const { response, fake } = await remove("SUPER_ADMIN", "?rowVersion=1", { sessionActive: false });
    expect(response.statusCode).toBe(403);
    expect(fake.texts()).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_ACTIVE_SESSION_SQL]);
  });

  it("N4 fora de production: conta SEM fator ativo passa com N2; a transação confirma sessão ativa e ausência de fator", async () => {
    const { response, fake } = await remove("SUPER_ADMIN", "?rowVersion=1", { elevation: false, withoutFactor: true }, { factorActive: false, elevatedUntil: null });
    expect(response.statusCode).toBe(204);
    expect(fake.texts().slice(0, 5)).toEqual([SET_TENANT_CONTEXT_SQL, LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, HAS_ACTIVE_FACTOR_SQL, LOCK_INSPECTION_SQL]);
  });

  it("N4 fora de production: conta sem fator que ativou fator antes da transação → 403 (falha fechada)", async () => {
    const { response, fake } = await remove("SUPER_ADMIN", "?rowVersion=1", { elevation: false, withoutFactor: false }, { factorActive: false, elevatedUntil: null });
    expect(response.statusCode).toBe(403);
    expect(fake.texts()).not.toContain(LOCK_INSPECTION_SQL);
  });

  it("INSPECTOR com CSRF válido → 403 pela POLÍTICA (ROLE_NOT_ALLOWED), não pelo CSRF; sem abrir transação", async () => {
    const { response, fake, loadPrincipal, logEntries } = await remove("INSPECTOR", "?rowVersion=1");
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    // Passou pelo CSRF e chegou à autorização: o principal foi carregado e o papel recusado.
    expect(logEntries("CSRF_REJECTED")).toEqual([]);
    expect(loadPrincipal).toHaveBeenCalledTimes(1);
    expect(logEntries("ROLE_NOT_ALLOWED")).toEqual([
      expect.objectContaining({ role: "INSPECTOR", method: "DELETE", route: `${INSPECTIONS_URL}/:id`, product: "vistoria" }),
    ]);
    expect(fake.transactions).toEqual([]);
  });

  it("sem Content-Type → 403 pelo CSRF (motivo content_type), antes da sessão e da política", async () => {
    const { response, fake, loadPrincipal, logEntries } = await call("SUPER_ADMIN", {
      method: "DELETE",
      url: `${URL_ONE}?rowVersion=1`,
      withoutContentType: true,
    });
    expect(response.statusCode).toBe(403);
    expect(response.json()).toMatchObject({ error: { code: "FORBIDDEN" } });
    expect(logEntries("CSRF_REJECTED")).toEqual([expect.objectContaining({ reason: "content_type", product: "vistoria" })]);
    expect(loadPrincipal).not.toHaveBeenCalled();
    expect(logEntries("ROLE_NOT_ALLOWED")).toEqual([]);
    expect(fake.transactions).toEqual([]);
  });

  it.each([
    ["campo extra", { force: true }],
    ["rowVersion no corpo", { rowVersion: 1 }],
    ["tenantId no corpo", { tenantId: TENANT_A }],
    ["lista em vez de objeto", []],
  ])("corpo diferente de {} (%s) → 400 VALIDATION_ERROR sem transação", async (_label, payload) => {
    const { response, fake, loadPrincipal } = await call("SUPER_ADMIN", { method: "DELETE", url: `${URL_ONE}?rowVersion=1`, payload });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: "VALIDATION_ERROR", details: [expect.objectContaining({ location: "body" })] } });
    // Passou pelo CSRF e pela política (SUPER_ADMIN); recusado na validação do corpo, nunca descartado em silêncio.
    expect(loadPrincipal).toHaveBeenCalledTimes(1);
    expect(fake.transactions).toEqual([]);
  });

  it("campo extra no corpo: recusado pela regra maxProperties", async () => {
    const { response } = await call("SUPER_ADMIN", { method: "DELETE", url: `${URL_ONE}?rowVersion=1`, payload: { force: true } });
    expect(response.json().error.details).toEqual([expect.objectContaining({ location: "body", path: "/", rule: "maxProperties" })]);
  });

  it.each(["", "?rowVersion=0", "?rowVersion=abc", `?rowVersion=1&tenantId=${TENANT_A}`, "?rowVersion=1&force=true"])("querystring %s → 400 sem transação", async (query) => {
    const { response, fake } = await remove("SUPER_ADMIN", query);
    expect(response.statusCode).toBe(400);
    expect(fake.transactions).toEqual([]);
  });

  it("versão desatualizada → 409; inexistente, de outra empresa ou já excluída → 404", async () => {
    const stale = await remove("SUPER_ADMIN", "?rowVersion=1", { locked: row({ row_version: 3 }) });
    expect(stale.response.statusCode).toBe(409);
    expect(stale.response.json()).toMatchObject({ error: { code: "INSPECTION_VERSION_CONFLICT" } });
    const gone = await remove("SUPER_ADMIN", "?rowVersion=1", { locked: null });
    expect(gone.response.statusCode).toBe(404);
    expect(gone.response.json()).toMatchObject({ error: { code: "INSPECTION_NOT_FOUND" } });
  });
});
