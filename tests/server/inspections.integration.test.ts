import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { LOGIN_URL, LOGOUT_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { SWITCH_TENANT_URL } from "../../server/src/modules/auth/session/active-tenant.routes.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs } from "../../server/scripts/seed-dev-account-core.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.4.4.3 — vistorias no PostgreSQL REAL, só em banco TEMPORÁRIO
 * `torres_insptest_<aleatório>` (nunca torres_dev), removido ao final.
 *
 * Empresa A: SUPER_ADMIN + dois INSPECTOR; empresa B: SUPER_ADMIN.
 * Verifica a aplicação real (`buildApp` + `inject`) e, separadamente, o banco:
 * FKs compostas, RLS ENABLE + FORCE, gatilhos e numeração atômica.
 * Pré-condição: o papel de teste não é superusuário nem BYPASSRLS.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaW5zcC1wMTQ0My0xMjM0NQ";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Vistorias-Ficticia-123";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
/** Id público da sessão de cada cookie: toda escrita de vistoria precisa declará-lo. */
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const sink = { write: () => undefined };

describe.skipIf(resolution.status === "absent")("vistorias no PostgreSQL local (integração, banco temporário)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;
  let passwordHash: string;
  const tag = Date.now();
  const ids = {
    tenantA: "",
    tenantB: "",
    adminA: "",
    inspector1: "",
    inspector2: "",
    adminB: "",
    typeA: "",
    typeAInactive: "",
    typeB: "",
  };
  const emails = {
    adminA: `insp-admin-a-${tag}@exemplo.test`,
    inspector1: `insp-1-${tag}@exemplo.test`,
    inspector2: `insp-2-${tag}@exemplo.test`,
    adminB: `insp-admin-b-${tag}@exemplo.test`,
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

  async function insertType(tenantId: string, name: string, isActive = true): Promise<string> {
    const id = randomUUID();
    await asTenant(tenantId, () =>
      admin.query("INSERT INTO vistoria.inspection_types (id, tenant_id, name, price, is_active) VALUES ($1, $2, $3, 100, $4)", [id, tenantId, name, isActive]),
    );
    return id;
  }

  /** Conta extra com vínculo numa empresa existente (o seed só cria empresas novas). */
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
    const cookie = `${COOKIE}=${response.cookies.find((cookie) => cookie.name === COOKIE)!.value}`;
    // Como o cliente real: o id público da sessão vem de GET /session/identity.
    const identity = await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } });
    expect(identity.statusCode, email).toBe(200);
    sessionIds.set(cookie, identity.json().session.id);
    return cookie;
  }

  const create = (cookie: string, payload: Record<string, unknown> = {}) =>
    app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload });
  const get = (cookie: string, id: string) => app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}`, headers: { cookie } });
  const list = (cookie: string, query = "") => app.inject({ method: "GET", url: `${INSPECTIONS_URL}${query}`, headers: { cookie } });
  const countAs = async (tenantId: string, table: string) =>
    (await asTenant(tenantId, () => admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM vistoria.${table}`))).rows[0]!.n;

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "insp");
    config = loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: temp.url,
      DATABASE_TLS: "disable",
      AUTH_VISTORIA_ORIGINS: ORIGIN,
      AUTH_RATE_LIMIT_HMAC_KEY: TEST_HMAC_KEY,
      AUTH_LOGIN_EMAIL_MAX: "1000",
      AUTH_LOGIN_IP_MAX: "100000",
      API_RATE_LIMIT_MAX: "100000",
    });
    await runMigrations({ config: config.database, direction: "up", logger });
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();

    passwordHash = await createPasswordHasher({ config: config.passwordHashing }).hash(PASSWORD);
    const seed = async (args: string[]) => {
      const plan = buildSeedPlan(parseSeedArgs(args), passwordHash, () => randomUUID());
      await executeSeedPlan(admin, plan);
      return plan;
    };
    const a = await seed(["--email", emails.adminA, "--tenant", "Empresa INSP A:SUPER_ADMIN"]);
    const b = await seed(["--email", emails.adminB, "--tenant", "Empresa INSP B:SUPER_ADMIN"]);
    ids.tenantA = a.tenants[0]!.id;
    ids.tenantB = b.tenants[0]!.id;
    ids.adminA = a.account.id;
    ids.adminB = b.account.id;
    ids.inspector1 = await addMember(emails.inspector1, ids.tenantA, "INSPECTOR");
    ids.inspector2 = await addMember(emails.inspector2, ids.tenantA, "INSPECTOR");
    ids.typeA = await insertType(ids.tenantA, "Cautelar A");
    ids.typeAInactive = await insertType(ids.tenantA, "Antigo A", false);
    ids.typeB = await insertType(ids.tenantB, "Cautelar B");

    app = await buildApp({ config, logDestination: sink });
    for (const key of Object.keys(emails) as (keyof typeof emails)[]) cookies[key] = await login(emails[key]);
  });

  afterAll(async () => {
    try {
      await app?.close();
      await admin?.end();
    } finally {
      await temp?.drop();
    }
  });

  it("pré-condições: banco temporário; papel sem superusuário/BYPASSRLS; RLS ligada e forçada nas três tabelas", async () => {
    expect(temp.name).toMatch(/^torres_insptest_[0-9a-f]{12}$/);
    const role = await admin.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(role.rows[0], "o papel de teste não pode ser superusuário nem BYPASSRLS").toEqual({ rolsuper: false, rolbypassrls: false });
    const tables = await admin.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'vistoria' AND c.relname IN ('inspection_counters', 'inspections', 'inspection_events') ORDER BY 1`,
    );
    expect(tables.rows).toEqual([
      { relname: "inspection_counters", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "inspection_events", relrowsecurity: true, relforcerowsecurity: true },
      { relname: "inspections", relrowsecurity: true, relforcerowsecurity: true },
    ]);
  });

  it("criação: rascunho DRAFT, responsável = criador = sessão, dados ausentes NULL, evento created na mesma transação", async () => {
    const response = await create(cookies.inspector1, { clientName: "Cliente Um", plate: "abc-1d23", inspectionTypeId: ids.typeA });
    expect(response.statusCode).toBe(201);
    const body = response.json();
    expect(body).toMatchObject({
      number: 1,
      status: "DRAFT",
      responsibleAccountId: ids.inspector1,
      createdByAccountId: ids.inspector1,
      inspectionTypeId: ids.typeA,
      clientName: "Cliente Um",
      plate: "ABC1D23",
      rowVersion: 1,
    });

    const stored = await asTenant(ids.tenantA, () =>
      admin.query(
        `SELECT location, chassis, brand, model, color, fuel, inspection_date, situation, status_before_archive, archived_at, deleted_at
           FROM vistoria.inspections WHERE id = $1`,
        [body.id],
      ),
    );
    expect(Object.values(stored.rows[0]).every((value) => value === null)).toBe(true);

    const events = await asTenant(ids.tenantA, () =>
      admin.query("SELECT account_id, event, from_status, to_status, changed_fields, row_version FROM vistoria.inspection_events WHERE inspection_id = $1", [body.id]),
    );
    expect(events.rows).toEqual([
      { account_id: ids.inspector1, event: "created", from_status: null, to_status: "DRAFT", changed_fields: ["client_name", "inspection_type_id", "plate"], row_version: 1 },
    ]);
  });

  it("numeração independente por empresa", async () => {
    const second = (await create(cookies.adminA)).json();
    expect(second.number).toBe(2);
    const firstB = (await create(cookies.adminB)).json();
    expect(firstB.number).toBe(1);
  });

  it("concorrência: criações simultâneas na mesma empresa recebem números únicos e contínuos (sem MAX+1)", async () => {
    const before = await countAs(ids.tenantA, "inspections");
    const responses = await Promise.all(Array.from({ length: 12 }, () => create(cookies.adminA)));
    expect(responses.map((response) => response.statusCode)).toEqual(Array(12).fill(201));
    const numbers = responses.map((response) => response.json().number as number).sort((x, y) => x - y);
    expect(numbers).toEqual(Array.from({ length: 12 }, (_, index) => before + 1 + index));
    const counter = await asTenant(ids.tenantA, () => admin.query("SELECT last_number FROM vistoria.inspection_counters"));
    expect(counter.rows).toEqual([{ last_number: before + 12 }]);
    expect(await countAs(ids.tenantA, "inspection_events")).toBe(await countAs(ids.tenantA, "inspections"));
  });

  it("falha ao gravar o evento → ROLLBACK integral: sem vistoria, sem evento e sem número consumido", async () => {
    const inspections = await countAs(ids.tenantA, "inspections");
    const counter = (await asTenant(ids.tenantA, () => admin.query("SELECT last_number FROM vistoria.inspection_counters"))).rows[0]!.last_number;
    await admin.query(`CREATE FUNCTION vistoria.test_fail_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha simulada'; END; $$`);
    await admin.query("CREATE TRIGGER test_fail_event BEFORE INSERT ON vistoria.inspection_events FOR EACH ROW EXECUTE FUNCTION vistoria.test_fail_event()");
    try {
      const response = await create(cookies.adminA, { clientName: "Não deve ficar" });
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toMatch(/Não deve ficar|falha simulada|inspection_events/);
    } finally {
      await admin.query("DROP TRIGGER test_fail_event ON vistoria.inspection_events");
      await admin.query("DROP FUNCTION vistoria.test_fail_event()");
    }
    expect(await countAs(ids.tenantA, "inspections")).toBe(inspections);
    expect((await asTenant(ids.tenantA, () => admin.query("SELECT last_number FROM vistoria.inspection_counters"))).rows[0]!.last_number).toBe(counter);
    // O próximo número continua sem buraco.
    expect((await create(cookies.adminA)).json().number).toBe(counter + 1);
  });

  it("consulta individual e escopo: INSPECTOR só as suas; SUPER_ADMIN todas da empresa; outra empresa → 404", async () => {
    const own = (await create(cookies.inspector2, { clientName: "Do inspetor 2" })).json();
    const ofInspector1 = (await create(cookies.inspector1, { clientName: "Do inspetor 1" })).json();

    expect((await get(cookies.inspector2, own.id)).statusCode).toBe(200);
    expect((await get(cookies.inspector2, ofInspector1.id)).statusCode).toBe(404);
    expect((await get(cookies.inspector1, own.id)).statusCode).toBe(404);
    expect((await get(cookies.adminA, own.id)).statusCode).toBe(200);
    expect((await get(cookies.adminA, ofInspector1.id)).statusCode).toBe(200);
    expect((await get(cookies.adminB, own.id)).statusCode).toBe(404);

    const listed2 = (await list(cookies.inspector2, "?limit=100")).json();
    expect(listed2.items.every((item: { responsibleAccountId: string }) => item.responsibleAccountId === ids.inspector2)).toBe(true);
    expect(listed2.page.total).toBe(listed2.items.length);
    const listedAdmin = (await list(cookies.adminA, "?limit=100")).json();
    const responsibles = new Set(listedAdmin.items.map((item: { responsibleAccountId: string }) => item.responsibleAccountId));
    expect([...responsibles]).toEqual(expect.arrayContaining([ids.inspector1, ids.inspector2, ids.adminA]));
    const listedB = (await list(cookies.adminB, "?limit=100")).json();
    expect(listedB.items.map((item: { id: string }) => item.id)).not.toContain(own.id);
    expect(listedB.page.total).toBe(1);
  });

  it("filtros reais: placa (prefixo e exata), nome do cliente com % e _ literais, status, tipo; paginação", async () => {
    await create(cookies.adminA, { plate: "XYZ9A01", clientName: "Ana 50% _desconto", inspectionTypeId: ids.typeA });
    await create(cookies.adminA, { plate: "XYZ9A02", clientName: "Ana 50 X desconto" });
    const prefix = (await list(cookies.adminA, "?plate=xyz9&limit=100")).json();
    expect(prefix.items.map((item: { plate: string }) => item.plate).sort()).toEqual(["XYZ9A01", "XYZ9A02"]);
    const exact = (await list(cookies.adminA, "?plate=XYZ9A01&plateMatch=exact")).json();
    expect(exact.items).toHaveLength(1);
    const literal = (await list(cookies.adminA, `?clientName=${encodeURIComponent("50%")}`)).json();
    expect(literal.items.map((item: { clientName: string }) => item.clientName)).toEqual(["Ana 50% _desconto"]);
    const underscore = (await list(cookies.adminA, `?clientName=${encodeURIComponent("50 _")}`)).json();
    expect(underscore.items).toHaveLength(0);
    const byType = (await list(cookies.adminA, `?inspectionTypeId=${ids.typeA}&limit=100`)).json();
    expect(byType.items.every((item: { inspectionTypeId: string }) => item.inspectionTypeId === ids.typeA)).toBe(true);
    const drafts = (await list(cookies.adminA, "?status=COMPLETED")).json();
    expect(drafts).toMatchObject({ items: [], page: { total: 0 } });
    const paged = (await list(cookies.adminA, "?limit=2&offset=1&sort=number")).json();
    expect(paged.items).toHaveLength(2);
    expect(paged.items[0].number).toBeGreaterThan(paged.items[1].number);
  });

  it("tipo de outra empresa ou inativo → 422; a vistoria não é criada", async () => {
    const before = await countAs(ids.tenantA, "inspections");
    for (const typeId of [ids.typeB, ids.typeAInactive, randomUUID()]) {
      const response = await create(cookies.adminA, { inspectionTypeId: typeId });
      expect(response.statusCode, typeId).toBe(422);
    }
    expect(await countAs(ids.tenantA, "inspections")).toBe(before);
  });

  it("banco: FKs compostas impedem tipo e responsável de outra empresa (mesmo com o contexto certo)", async () => {
    const insert = (values: unknown[]) =>
      asTenant(ids.tenantA, () =>
        admin.query(
          "INSERT INTO vistoria.inspections (tenant_id, number, responsible_account_id, created_by_account_id, inspection_type_id) VALUES ($1, $2, $3, $4, $5)",
          values,
        ),
      );
    await expect(insert([ids.tenantA, 90001, ids.adminB, ids.adminA, null])).rejects.toMatchObject({ code: "23503" });
    await expect(insert([ids.tenantA, 90002, ids.adminA, ids.adminB, null])).rejects.toMatchObject({ code: "23503" });
    await expect(insert([ids.tenantA, 90003, ids.adminA, ids.adminA, ids.typeB])).rejects.toMatchObject({ code: "23503" });
  });

  // P1.5.3.4: X-Torres-Session obrigatório nas escritas.
  /** Tudo o que uma escrita de vistoria pode alterar na empresa. */
  const everything = (tenantId: string) =>
    asTenant(tenantId, async () => ({
      inspections: (await admin.query("SELECT * FROM vistoria.inspections ORDER BY id")).rows,
      events: (await admin.query("SELECT * FROM vistoria.inspection_events ORDER BY id")).rows,
      counters: (await admin.query("SELECT * FROM vistoria.inspection_counters")).rows,
    }));
  const writesOn = (draft: { id: string }, archived: { id: string }) =>
    [
      ["POST", INSPECTIONS_URL, { clientName: "Não deve ficar" }],
      ["PATCH", `${INSPECTIONS_URL}/${draft.id}`, { rowVersion: 1, clientName: "Não deve ficar" }],
      ["POST", `${INSPECTIONS_URL}/${draft.id}/archive`, { rowVersion: 1 }],
      ["POST", `${INSPECTIONS_URL}/${archived.id}/unarchive`, { rowVersion: 2 }],
      ["DELETE", `${INSPECTIONS_URL}/${draft.id}?rowVersion=1`, {}],
    ] as const;

  it("sessão ausente, malformada ou de outra tela: nenhuma das cinco escritas altera o banco; com a correta, todas funcionam", async () => {
    const draft = (await create(cookies.adminA, { clientName: "Alvo" })).json();
    const archived = (await create(cookies.adminA, { clientName: "Arquivada" })).json();
    expect((await app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${archived.id}/archive`, headers: writeAs(cookies.adminA), payload: { rowVersion: 1 } })).statusCode).toBe(200);
    const before = { a: await everything(ids.tenantA), b: await everything(ids.tenantB) };
    const attempts: Array<[Record<string, string>, number, string]> = [
      [{}, 400, "EXPECTED_SESSION_REQUIRED"],
      [{ "x-torres-session": "1" }, 400, "VALIDATION_ERROR"],
      // Outra conta da MESMA empresa, e conta de outra empresa.
      [{ "x-torres-session": sessionIds.get(cookies.inspector1)! }, 409, "SESSION_MISMATCH"],
      [{ "x-torres-session": sessionIds.get(cookies.adminB)! }, 409, "SESSION_MISMATCH"],
    ];
    for (const [headers, status, code] of attempts) {
      for (const [method, url, payload] of writesOn(draft, archived)) {
        const response = await app.inject({ method, url, headers: { ...write, cookie: cookies.adminA, ...headers }, payload });
        expect(response.statusCode, `${method} ${url}`).toBe(status);
        expect(response.json().error.code).toBe(code);
      }
    }
    expect({ a: await everything(ids.tenantA), b: await everything(ids.tenantB) }).toEqual(before);

    const versions: Record<string, number> = { [draft.id]: 1 };
    for (const [method, url, payload] of writesOn(draft, archived)) {
      const version = versions[draft.id]!;
      const target = url.includes(draft.id);
      const response = await app.inject({
        method,
        url: url.replace("rowVersion=1", `rowVersion=${version}`),
        headers: writeAs(cookies.adminA),
        payload: target && "rowVersion" in payload ? { ...payload, rowVersion: version } : payload,
      });
      expect(response.statusCode, `${method} ${url}`).toBeLessThan(300);
      if (target && method !== "DELETE") versions[draft.id] = version + 1;
    }
  });

  it("novo login da mesma conta, logout e sessão revogada: a sessão antiga não grava mais nada", async () => {
    const old = await login(emails.inspector2);
    const current = await login(emails.inspector2);
    const before = await everything(ids.tenantA);
    const post = (cookie: string, sessionId: string) =>
      app.inject({ method: "POST", url: INSPECTIONS_URL, headers: { ...write, cookie, "x-torres-session": sessionId }, payload: { clientName: "Não deve ficar" } });
    expect((await post(current, sessionIds.get(old)!)).statusCode).toBe(409);
    expect((await app.inject({ method: "POST", url: LOGOUT_URL, headers: writeAs(old), payload: {} })).statusCode).toBe(204);
    expect((await post(old, sessionIds.get(old)!)).statusCode).toBe(401);
    await admin.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'user_revoked' WHERE id = $1", [sessionIds.get(current)]);
    expect((await post(current, sessionIds.get(current)!)).statusCode).toBe(401);
    expect(await everything(ids.tenantA)).toEqual(before);
  });

  it("troca de empresa: a tela da empresa antiga não grava na nova, nem com a troca acontecendo ao mesmo tempo", async () => {
    const email = `insp-duas-${randomUUID().slice(0, 8)}@exemplo.test`;
    const accountId = await addMember(email, ids.tenantA, "INSPECTOR");
    await admin.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, 'INSPECTOR', 'active')", [accountId, ids.tenantB]);
    const switchTo = async (cookie: string, tenantId: string) => {
      const response = await app.inject({ method: "PUT", url: SWITCH_TENANT_URL, headers: writeAs(cookie), payload: { tenantId } });
      expect(response.statusCode).toBe(200);
      const next = `${COOKIE}=${response.cookies.find((item) => item.name === COOKIE)!.value}`;
      const identity = (await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie: next } })).json();
      sessionIds.set(next, identity.session.id);
      expect(identity.tenant.id).toBe(tenantId);
      return next;
    };
    const inA = await switchTo(await login(email), ids.tenantA);
    const ownedBy = (tenantId: string) =>
      asTenant(tenantId, async () => (await admin.query<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspections WHERE responsible_account_id = $1", [accountId])).rows[0]!.n);

    const beforeB = await everything(ids.tenantB);
    // O cookie é único no navegador; aqui cada requisição leva o que havia quando saiu da tela antiga.
    const racing = Promise.all(Array.from({ length: 10 }, () => create(inA, { clientName: "Corrida" })));
    const inB = await switchTo(inA, ids.tenantB);
    const statuses = (await racing).map((response) => response.statusCode);
    expect(statuses.every((status) => status === 201 || status === 401)).toBe(true);
    expect(await ownedBy(ids.tenantA)).toBe(statuses.filter((status) => status === 201).length);

    // A tela de A já com o cookie de B: recusada.
    const late = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: { ...write, cookie: inB, "x-torres-session": sessionIds.get(inA)! }, payload: { clientName: "Não deve ficar" } });
    expect(late.json()).toMatchObject({ error: { code: "SESSION_MISMATCH" } });
    expect(await everything(ids.tenantB)).toEqual(beforeB);
    expect((await create(inB, { clientName: "De B" })).statusCode).toBe(201);
    expect(await ownedBy(ids.tenantB)).toBe(1);
  });

  it("banco: nasce só como DRAFT; nenhuma transição para COMPLETED; identidade imutável", async () => {
    const base = [ids.tenantA, 0, ids.adminA, ids.adminA];
    for (const status of ["COMPLETED", "ARCHIVED"]) {
      await expect(
        asTenant(ids.tenantA, () =>
          admin.query(
            "INSERT INTO vistoria.inspections (tenant_id, number, responsible_account_id, created_by_account_id, status) VALUES ($1, $2, $3, $4, $5)",
            [base[0], 91000 + status.length, base[2], base[3], status],
          ),
        ),
      ).rejects.toMatchObject({ code: "23514" });
    }
    const target = (await create(cookies.adminA)).json();
    await expect(
      asTenant(ids.tenantA, () => admin.query("UPDATE vistoria.inspections SET status = 'COMPLETED' WHERE id = $1", [target.id])),
    ).rejects.toMatchObject({ code: "23514" });
    await expect(
      asTenant(ids.tenantA, () => admin.query("UPDATE vistoria.inspections SET number = number + 1000 WHERE id = $1", [target.id])),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("banco (RLS): sem contexto nada aparece; contexto A não vê nem grava em B; eventos são somente acréscimo", async () => {
    for (const table of ["inspections", "inspection_counters", "inspection_events"]) {
      expect((await admin.query<{ n: number }>(`SELECT count(*)::int AS n FROM vistoria.${table}`)).rows[0], table).toEqual({ n: 0 });
    }
    const seenFromA = await asTenant(ids.tenantA, () => admin.query("SELECT id FROM vistoria.inspections WHERE tenant_id = $1", [ids.tenantB]));
    expect(seenFromA.rowCount).toBe(0);
    await expect(
      asTenant(ids.tenantA, () =>
        admin.query(
          "INSERT INTO vistoria.inspections (tenant_id, number, responsible_account_id, created_by_account_id) VALUES ($1, 99999, $2, $2)",
          [ids.tenantB, ids.adminB],
        ),
      ),
    ).rejects.toMatchObject({ code: "42501" });
    // Eventos: sem política de UPDATE/DELETE, nada muda (mesmo com o contexto da própria empresa).
    const events = await countAs(ids.tenantA, "inspection_events");
    const updated = await asTenant(ids.tenantA, () => admin.query("UPDATE vistoria.inspection_events SET changed_fields = '{}'"));
    const deleted = await asTenant(ids.tenantA, () => admin.query("DELETE FROM vistoria.inspection_events"));
    expect(updated.rowCount).toBe(0);
    expect(deleted.rowCount).toBe(0);
    expect(await countAs(ids.tenantA, "inspection_events")).toBe(events);
  });
});
