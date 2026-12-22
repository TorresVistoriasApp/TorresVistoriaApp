import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type ApiConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { LOGIN_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { SESSION_IDENTITY_URL } from "../../server/src/modules/auth/session/session-identity.routes.ts";
import { INSPECTIONS_URL } from "../../server/src/modules/vistoria/inspections/inspections.routes.ts";
import { buildSeedPlan, executeSeedPlan, parseSeedArgs } from "../../server/scripts/seed-dev-account-core.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.6.5 — checklist da vistoria no PostgreSQL REAL, só em banco TEMPORÁRIO `torres_insptest_<aleatório>` (nunca
 * torres_dev), removido ao final.
 *
 * Empresa A: SUPER_ADMIN + dois INSPECTOR; empresa B: SUPER_ADMIN. Aplicação real (`buildApp` + `inject`, login
 * real) para as rotas; conexão administrativa separada só para conferir o banco: RLS ENABLE + FORCE, gatilhos
 * (só rascunho, identidade imutável, versão pelo banco, sem exclusão), FKs compostas e concorrência otimista por item.
 * Pré-condição: o papel de teste não é superusuário nem BYPASSRLS.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtY2hlY2tsaXN0LXAxNjUtMTIz";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Checklist-Ficticia-123";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const sink = { write: () => undefined };
const ITEM = { category: "ESTRUTURA", itemName: "Longarina dianteira" };
const OTHER_ITEM = { category: "PINTURA", itemName: "Corrosão / oxidação" };

describe.skipIf(resolution.status === "absent")("checklist da vistoria no PostgreSQL (integração, banco temporário)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;
  let passwordHash: string;
  const tag = Date.now();
  const ids = { tenantA: "", tenantB: "", adminA: "", inspector1: "", inspector2: "", adminB: "" };
  const emails = {
    adminA: `ck-admin-a-${tag}@exemplo.test`,
    inspector1: `ck-1-${tag}@exemplo.test`,
    inspector2: `ck-2-${tag}@exemplo.test`,
    adminB: `ck-admin-b-${tag}@exemplo.test`,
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
  /** SQLSTATE da instrução, executada no contexto da empresa (desfeita se falhar). */
  const sqlState = (tenantId: string, text: string, values: unknown[] = []) =>
    asTenant(tenantId, () => admin.query(text, values)).then(
      () => "ok",
      (error: { code?: string }) => error.code ?? "?",
    );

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
    const identity = await app.inject({ method: "GET", url: SESSION_IDENTITY_URL, headers: { cookie } });
    sessionIds.set(cookie, identity.json().session.id);
    return cookie;
  }

  const create = async (cookie: string) => (await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload: {} })).json() as { id: string; rowVersion: number };
  const checklist = (cookie: string, id: string) => app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}/checklist`, headers: { cookie } });
  const save = (cookie: string, id: string, payload: Record<string, unknown>) =>
    app.inject({ method: "PUT", url: `${INSPECTIONS_URL}/${id}/checklist/items`, headers: writeAs(cookie), payload });
  const stored = (tenantId: string, inspectionId: string) =>
    asTenant(tenantId, () =>
      admin.query("SELECT tenant_id, category, item_name, status, notes, row_version, created_by_account_id, updated_by_account_id FROM vistoria.inspection_checklist_items WHERE inspection_id = $1 ORDER BY category, item_name", [inspectionId]),
    ).then((result) => result.rows);
  const inspectionVersion = async (tenantId: string, id: string) =>
    (await asTenant(tenantId, () => admin.query<{ row_version: number }>("SELECT row_version FROM vistoria.inspections WHERE id = $1", [id]))).rows[0]!.row_version;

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
    const a = await seed(["--email", emails.adminA, "--tenant", "Empresa CK A:SUPER_ADMIN"]);
    const b = await seed(["--email", emails.adminB, "--tenant", "Empresa CK B:SUPER_ADMIN"]);
    ids.tenantA = a.tenants[0]!.id;
    ids.tenantB = b.tenants[0]!.id;
    ids.adminA = a.account.id;
    ids.adminB = b.account.id;
    ids.inspector1 = await addMember(emails.inspector1, ids.tenantA, "INSPECTOR");
    ids.inspector2 = await addMember(emails.inspector2, ids.tenantA, "INSPECTOR");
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

  it("pré-condições: banco temporário; papel sem superusuário/BYPASSRLS; RLS ligada e forçada; gatilhos presentes", async () => {
    expect(temp.name).toMatch(/^torres_insptest_[0-9a-f]{12}$/);
    const role = await admin.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
    const table = await admin.query(
      `SELECT c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'vistoria' AND c.relname = 'inspection_checklist_items'`,
    );
    expect(table.rows).toEqual([{ relrowsecurity: true, relforcerowsecurity: true }]);
    const triggers = await admin.query(
      "SELECT tgname FROM pg_trigger WHERE tgrelid = 'vistoria.inspection_checklist_items'::regclass AND NOT tgisinternal ORDER BY 1",
    );
    expect(triggers.rows.map((row) => row.tgname)).toEqual([
      "inspection_checklist_items_before_delete",
      "inspection_checklist_items_before_truncate",
      "inspection_checklist_items_before_write",
    ]);
  });

  it("carregar, responder, atualizar e reler: empresa e contas da sessão; versão do item avança, a da vistoria não", async () => {
    const { id } = await create(cookies.inspector1);
    const empty = (await checklist(cookies.inspector1, id)).json();
    expect(empty).toMatchObject({ inspectionId: id, editable: true, summary: { total: 45, pending: 45, complete: false } });

    const first = await save(cookies.inspector1, id, { ...ITEM, status: "NAO_CONFORME", notes: "Amassada\nReparo visível", rowVersion: 0 });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({ item: { status: "NAO_CONFORME", notes: "Amassada\nReparo visível", rowVersion: 1 }, summary: { pending: 44, missingNotes: 0 } });
    const second = await save(cookies.inspector1, id, { ...ITEM, status: "CONFORME", notes: null, rowVersion: 1 });
    expect(second.json()).toMatchObject({ item: { status: "CONFORME", notes: null, rowVersion: 2 } });

    expect(await stored(ids.tenantA, id)).toEqual([
      { tenant_id: ids.tenantA, category: "ESTRUTURA", item_name: "Longarina dianteira", status: "CONFORME", notes: null, row_version: 2, created_by_account_id: ids.inspector1, updated_by_account_id: ids.inspector1 },
    ]);
    expect(await inspectionVersion(ids.tenantA, id)).toBe(1);
    // Volta: o que foi gravado aparece ao reabrir.
    expect((await checklist(cookies.inspector1, id)).json().categories[0].items[0]).toMatchObject({ status: "CONFORME", rowVersion: 2 });
    // Sem mudança efetiva: nada gravado.
    expect((await save(cookies.inspector1, id, { ...ITEM, status: "CONFORME", notes: "  ", rowVersion: 2 })).json()).toMatchObject({ item: { rowVersion: 2 } });
    expect((await stored(ids.tenantA, id))[0]).toMatchObject({ row_version: 2 });
  });

  it("completo: só sem pendentes e com observação em todo apontamento", async () => {
    const { id } = await create(cookies.adminA);
    const items = (await checklist(cookies.adminA, id)).json().categories.flatMap((category: { key: string; items: Array<{ name: string }> }) =>
      category.items.map((item) => ({ category: category.key, itemName: item.name })),
    );
    for (const item of items) await save(cookies.adminA, id, { ...item, status: "CONFORME", notes: null, rowVersion: 0 });
    expect((await checklist(cookies.adminA, id)).json().summary).toMatchObject({ pending: 0, conforme: 45, complete: true });
    const issue = await save(cookies.adminA, id, { ...ITEM, status: "NAO_CONFORME", notes: null, rowVersion: 1 });
    expect(issue.json().summary).toMatchObject({ missingNotes: 1, complete: false });
    const fixed = await save(cookies.adminA, id, { ...ITEM, status: "NAO_CONFORME", notes: "Soldada", rowVersion: 2 });
    expect(fixed.json().summary).toMatchObject({ missingNotes: 0, complete: true });
  });

  it("concorrência: mesma versão em paralelo → um 200 e um 409, sem sobrescrever; primeira resposta dupla também", async () => {
    const { id } = await create(cookies.adminA);
    const firsts = await Promise.all([
      save(cookies.adminA, id, { ...OTHER_ITEM, status: "CONFORME", notes: null, rowVersion: 0 }),
      save(cookies.adminA, id, { ...OTHER_ITEM, status: "NA", notes: null, rowVersion: 0 }),
    ]);
    expect(firsts.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect(firsts.find((response) => response.statusCode === 409)!.json()).toMatchObject({ error: { code: "CHECKLIST_ITEM_VERSION_CONFLICT" } });
    const winner = firsts.find((response) => response.statusCode === 200)!.json().item.status;

    const both = await Promise.all([
      save(cookies.adminA, id, { ...OTHER_ITEM, status: "NAO_CONFORME", notes: "A", rowVersion: 1 }),
      save(cookies.adminA, id, { ...OTHER_ITEM, status: "NAO_CONFORME", notes: "B", rowVersion: 1 }),
    ]);
    expect(both.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    const saved = both.find((response) => response.statusCode === 200)!.json().item.notes;
    expect(await stored(ids.tenantA, id)).toEqual([expect.objectContaining({ notes: saved, row_version: 2 })]);
    expect(winner).toMatch(/CONFORME|NA/);
  });

  it("só rascunho: arquivada → 409 INSPECTION_INVALID_STATE e leitura sem edição; o banco recusa por gatilho", async () => {
    const { id, rowVersion } = await create(cookies.adminA);
    await save(cookies.adminA, id, { ...ITEM, status: "CONFORME", notes: null, rowVersion: 0 });
    const archived = await app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${id}/archive`, headers: writeAs(cookies.adminA), payload: { rowVersion } });
    expect(archived.statusCode).toBe(200);
    const refused = await save(cookies.adminA, id, { ...ITEM, status: "NA", notes: null, rowVersion: 1 });
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: "INSPECTION_INVALID_STATE" } });
    expect((await checklist(cookies.adminA, id)).json()).toMatchObject({ editable: false, categories: [expect.objectContaining({ key: "ESTRUTURA" }), ...Array(7).fill(expect.anything())] });
    // Direto no banco, como dono: o gatilho também recusa.
    expect(await sqlState(ids.tenantA, "UPDATE vistoria.inspection_checklist_items SET status = 'NA' WHERE inspection_id = $1", [id])).toBe("23514");
    expect((await stored(ids.tenantA, id))[0]).toMatchObject({ status: "CONFORME", row_version: 1 });
  });

  it("escopo e isolamento: outra empresa e outro responsável → 404, sem escrita; SUPER_ADMIN responde a do vistoriador", async () => {
    const { id } = await create(cookies.inspector1);
    for (const cookie of [cookies.adminB, cookies.inspector2]) {
      expect((await checklist(cookie, id)).statusCode).toBe(404);
      const write = await save(cookie, id, { ...ITEM, status: "NA", notes: null, rowVersion: 0 });
      expect(write.statusCode).toBe(404);
      expect(write.json()).toMatchObject({ error: { code: "INSPECTION_NOT_FOUND" } });
    }
    expect(await stored(ids.tenantA, id)).toEqual([]);
    const byAdmin = await save(cookies.adminA, id, { ...ITEM, status: "NA", notes: null, rowVersion: 0 });
    expect(byAdmin.statusCode).toBe(200);
    expect((await stored(ids.tenantA, id))[0]).toMatchObject({ created_by_account_id: ids.adminA });
    // Pela RLS: no contexto da empresa B, nenhuma resposta da A aparece.
    expect(await stored(ids.tenantB, id)).toEqual([]);
    const count = await asTenant(ids.tenantB, () => admin.query<{ n: number }>("SELECT count(*)::int AS n FROM vistoria.inspection_checklist_items"));
    expect(count.rows[0]!.n).toBe(0);
  });

  it("integridade no banco: identidade imutável, UPDATE sem mudança, observação inválida, outra empresa, exclusão e TRUNCATE recusados", async () => {
    const { id } = await create(cookies.adminA);
    await save(cookies.adminA, id, { ...ITEM, status: "NAO_CONFORME", notes: "Trincada", rowVersion: 0 });
    const where = "WHERE inspection_id = $1";
    // Identidade, criador, UPDATE sem mudança de conteúdo (inclusive só a versão) e observação fora da regra: 23514.
    for (const change of ["category = 'PINTURA'", "item_name = 'Outro'", `created_by_account_id = '${ids.inspector1}'`, "status = status", "row_version = 99", "notes = ' com espaço'", "notes = 'a' || chr(7)"]) {
      expect(await sqlState(ids.tenantA, `UPDATE vistoria.inspection_checklist_items SET ${change} ${where}`, [id]), change).toBe("23514");
    }
    // Sem política de DELETE, a RLS esconde as linhas (0 afetadas); se chegasse a uma, o gatilho recusaria (23001).
    expect(["ok", "23001"]).toContain(await sqlState(ids.tenantA, `DELETE FROM vistoria.inspection_checklist_items ${where}`, [id]));
    expect(await sqlState(ids.tenantA, "TRUNCATE vistoria.inspection_checklist_items")).toBe("23001");
    // Resposta "da empresa B" para a vistoria da A: o gatilho não encontra a vistoria no contexto (rascunho exigido).
    const foreign = await sqlState(
      ids.tenantB,
      `INSERT INTO vistoria.inspection_checklist_items (tenant_id, inspection_id, category, item_name, status, created_by_account_id, updated_by_account_id)
       VALUES ($1, $2, 'ESTRUTURA', 'Painel dianteiro', 'NA', $3, $3)`,
      [ids.tenantB, id, ids.adminB],
    );
    expect(["23514", "23503", "42501"]).toContain(foreign);
    expect(await stored(ids.tenantA, id)).toEqual([expect.objectContaining({ status: "NAO_CONFORME", notes: "Trincada", row_version: 1 })]);
  });
});
