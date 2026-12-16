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
 * P1.4.4.4 (etapa 2) — rotas de edição e ciclo de vida no PostgreSQL REAL, só em banco TEMPORÁRIO
 * `torres_insptest_<aleatório>` (nunca torres_dev), removido ao final.
 *
 * Empresa A: SUPER_ADMIN + dois INSPECTOR; empresa B: SUPER_ADMIN. Aplicação real (`buildApp` +
 * `inject`, login real) para as rotas; conexão administrativa separada só para conferir o banco e
 * preparar a fixture COMPLETED (gatilho desligado e religado DENTRO de uma transação no banco
 * temporário; se algo falhar, ROLLBACK desfaz tudo, inclusive o DISABLE).
 * Pré-condição: o papel de teste não é superusuário nem BYPASSRLS.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };
/** Chave HMAC FICTÍCIA de teste. */
const TEST_HMAC_KEY = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaW5zcC1wMTQ0NC1yb3RhcwA";
const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const PASSWORD = "Senha-Ciclo-De-Vida-Ficticia-123";
const write = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
/** Id público da sessão de cada cookie: toda escrita de vistoria precisa declará-lo. */
const sessionIds = new Map<string, string>();
const writeAs = (cookie: string) => ({ ...write, cookie, "x-torres-session": sessionIds.get(cookie)! });
const sink = { write: () => undefined };

describe.skipIf(resolution.status === "absent")("rotas de edição e ciclo de vida das vistorias no PostgreSQL (integração, banco temporário)", () => {
  let temp: TemporaryDatabase;
  let admin: pg.Client;
  let config: ApiConfig;
  let app: FastifyInstance;
  let passwordHash: string;
  const tag = Date.now();
  const ids = { tenantA: "", tenantB: "", adminA: "", inspector1: "", inspector2: "", adminB: "", typeA: "", typeAInactive: "" };
  const emails = {
    adminA: `insr-admin-a-${tag}@exemplo.test`,
    inspector1: `insr-1-${tag}@exemplo.test`,
    inspector2: `insr-2-${tag}@exemplo.test`,
    adminB: `insr-admin-b-${tag}@exemplo.test`,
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

  const create = async (cookie: string, payload: Record<string, unknown> = {}) => {
    const response = await app.inject({ method: "POST", url: INSPECTIONS_URL, headers: writeAs(cookie), payload });
    expect(response.statusCode).toBe(201);
    return response.json() as { id: string; rowVersion: number; status: string };
  };
  const get = (cookie: string, id: string) => app.inject({ method: "GET", url: `${INSPECTIONS_URL}/${id}`, headers: { cookie } });
  const patch = (cookie: string, id: string, payload: Record<string, unknown>) =>
    app.inject({ method: "PATCH", url: `${INSPECTIONS_URL}/${id}`, headers: writeAs(cookie), payload });
  const archive = (cookie: string, id: string, rowVersion: number) =>
    app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${id}/archive`, headers: writeAs(cookie), payload: { rowVersion } });
  const unarchive = (cookie: string, id: string, rowVersion: number) =>
    app.inject({ method: "POST", url: `${INSPECTIONS_URL}/${id}/unarchive`, headers: writeAs(cookie), payload: { rowVersion } });
  // Contrato: rowVersion na querystring; corpo `{}` com Content-Type: application/json (exigido pelo CSRF).
  const remove = (cookie: string, id: string, rowVersion: number) =>
    app.inject({ method: "DELETE", url: `${INSPECTIONS_URL}/${id}?rowVersion=${rowVersion}`, headers: writeAs(cookie), payload: {} });

  const stored = async (tenantId: string, id: string) =>
    (
      await asTenant(tenantId, () =>
        admin.query(
          `SELECT status, status_before_archive, archived_at, deleted_at, deleted_by_account_id, row_version, client_name, plate, location
             FROM vistoria.inspections WHERE tenant_id = $1 AND id = $2`,
          [tenantId, id],
        ),
      )
    ).rows[0];
  const events = async (tenantId: string, id: string) =>
    (
      await asTenant(tenantId, () =>
        admin.query(
          "SELECT account_id, event, from_status, to_status, changed_fields, row_version FROM vistoria.inspection_events WHERE tenant_id = $1 AND inspection_id = $2 ORDER BY row_version",
          [tenantId, id],
        ),
      )
    ).rows;

  /**
   * Fixture COMPLETED (só existe por fixture nesta fase): campos de completude preenchidos em DRAFT,
   * gatilho desligado SÓ dentro da transação, religado na mesma transação e conferido antes do COMMIT.
   * Qualquer falha → ROLLBACK (desfaz também o DISABLE). Banco temporário apenas.
   */
  async function forceCompleted(tenantId: string, id: string): Promise<void> {
    await admin.query("BEGIN");
    try {
      await admin.query(SET_TENANT_CONTEXT_SQL, [tenantId]);
      await admin.query(
        `UPDATE vistoria.inspections SET inspection_type_id = $3, inspection_date = '2026-12-01', client_name = 'Cliente Concluída',
           plate = 'ABC1D23', chassis = '9BWZZZ377VT004251', brand = 'Marca', model = 'Modelo', situation = 'PARTICULAR'
           WHERE tenant_id = $1 AND id = $2`,
        [tenantId, id, ids.typeA],
      );
      await admin.query("ALTER TABLE vistoria.inspections DISABLE TRIGGER inspections_before_update");
      await admin.query("UPDATE vistoria.inspections SET status = 'COMPLETED' WHERE tenant_id = $1 AND id = $2", [tenantId, id]);
      await admin.query("ALTER TABLE vistoria.inspections ENABLE TRIGGER inspections_before_update");
      const trigger = await admin.query<{ tgenabled: string }>(
        "SELECT tgenabled FROM pg_trigger WHERE tgname = 'inspections_before_update' AND tgrelid = 'vistoria.inspections'::regclass",
      );
      expect(trigger.rows[0]!.tgenabled).toBe("O");
      await admin.query("COMMIT");
    } catch (error) {
      await admin.query("ROLLBACK");
      throw error;
    }
  }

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
    const a = await seed(["--email", emails.adminA, "--tenant", "Empresa INSR A:SUPER_ADMIN"]);
    const b = await seed(["--email", emails.adminB, "--tenant", "Empresa INSR B:SUPER_ADMIN"]);
    ids.tenantA = a.tenants[0]!.id;
    ids.tenantB = b.tenants[0]!.id;
    ids.adminA = a.account.id;
    ids.adminB = b.account.id;
    ids.inspector1 = await addMember(emails.inspector1, ids.tenantA, "INSPECTOR");
    ids.inspector2 = await addMember(emails.inspector2, ids.tenantA, "INSPECTOR");
    ids.typeA = await insertType(ids.tenantA, "Cautelar A");
    ids.typeAInactive = await insertType(ids.tenantA, "Antigo A", false);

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

  it("pré-condições: banco temporário; papel sem superusuário/BYPASSRLS", async () => {
    expect(temp.name).toMatch(/^torres_insptest_[0-9a-f]{12}$/);
    const role = await admin.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(role.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("PATCH parcial: só os campos enviados mudam; null limpa; versão +1; evento updated com NOMES na mesma transação", async () => {
    const created = await create(cookies.inspector1, { clientName: "Cliente Um", plate: "ABC1D23", location: "Pátio" });
    const response = await patch(cookies.inspector1, created.id, { rowVersion: 1, clientName: " Cliente Novo ", location: null });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ clientName: "Cliente Novo", location: null, plate: "ABC1D23", rowVersion: 2, status: "DRAFT" });
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ client_name: "Cliente Novo", location: null, plate: "ABC1D23", row_version: 2 });
    expect(await events(ids.tenantA, created.id)).toEqual([
      { account_id: ids.inspector1, event: "created", from_status: null, to_status: "DRAFT", changed_fields: ["client_name", "location", "plate"], row_version: 1 },
      { account_id: ids.inspector1, event: "updated", from_status: "DRAFT", to_status: "DRAFT", changed_fields: ["client_name", "location"], row_version: 2 },
    ]);
  });

  it("campos imutáveis ou desconhecidos → 400; nada muda no banco", async () => {
    const created = await create(cookies.adminA, { clientName: "Intocada" });
    for (const extra of [{ tenantId: ids.tenantB }, { responsibleAccountId: ids.inspector1 }, { status: "COMPLETED" }, { number: 1 }, { deletedAt: null }, { foo: 1 }]) {
      const response = await patch(cookies.adminA, created.id, { rowVersion: 1, clientName: "X", ...extra });
      expect(response.statusCode, JSON.stringify(extra)).toBe(400);
    }
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ client_name: "Intocada", row_version: 1 });
  });

  it("tipos JSON que o Fastify converteria (rowVersion true/\"1\"/[1], texto numérico, número em texto) → 400; nada muda", async () => {
    const created = await create(cookies.adminA, { clientName: "Tipos" });
    for (const payload of [
      { rowVersion: true, clientName: "X" },
      { rowVersion: "1", clientName: "X" },
      { rowVersion: [1], clientName: "X" },
      { rowVersion: 1, clientName: 123 },
      { rowVersion: 1, mileage: "1000" },
    ]) {
      const response = await patch(cookies.adminA, created.id, payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    for (const action of ["archive", "unarchive"]) {
      const response = await app.inject({
        method: "POST",
        url: `${INSPECTIONS_URL}/${created.id}/${action}`,
        headers: writeAs(cookies.adminA),
        payload: { rowVersion: "1" },
      });
      expect(response.statusCode).toBe(400);
    }
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ status: "DRAFT", client_name: "Tipos", row_version: 1 });
    expect((await events(ids.tenantA, created.id)).map((event) => event.event)).toEqual(["created"]);
  });

  it("PATCH sem mudança efetiva → 200, mesma versão, nenhum evento novo", async () => {
    const created = await create(cookies.adminA, { clientName: "Igual", inspectionTime: "14:30" });
    const response = await patch(cookies.adminA, created.id, { rowVersion: 1, clientName: "Igual", inspectionTime: "14:30" });
    expect(response.statusCode).toBe(200);
    expect(response.json().rowVersion).toBe(1);
    expect((await events(ids.tenantA, created.id)).map((event) => event.event)).toEqual(["created"]);
  });

  it("rowVersion desatualizada → 409 INSPECTION_VERSION_CONFLICT; nada muda", async () => {
    const created = await create(cookies.adminA);
    expect((await patch(cookies.adminA, created.id, { rowVersion: 1, clientName: "Primeira" })).statusCode).toBe(200);
    const stale = await patch(cookies.adminA, created.id, { rowVersion: 1, clientName: "Atrasada" });
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: { code: "INSPECTION_VERSION_CONFLICT" } });
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ client_name: "Primeira", row_version: 2 });
  });

  it("concorrência: duas edições com a mesma versão → uma 200 e uma 409; edição × arquivamento idem", async () => {
    const created = await create(cookies.adminA);
    const both = await Promise.all([
      patch(cookies.adminA, created.id, { rowVersion: 1, clientName: "A" }),
      patch(cookies.adminA, created.id, { rowVersion: 1, clientName: "B" }),
    ]);
    expect(both.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect((await stored(ids.tenantA, created.id))!.row_version).toBe(2);
    expect((await events(ids.tenantA, created.id)).map((event) => event.event)).toEqual(["created", "updated"]);

    const race = await Promise.all([patch(cookies.adminA, created.id, { rowVersion: 2, clientName: "C" }), archive(cookies.adminA, created.id, 2)]);
    expect(race.map((response) => response.statusCode).sort()).toEqual([200, 409]);
    expect((await stored(ids.tenantA, created.id))!.row_version).toBe(3);
  });

  it("arquivar e desarquivar: status anterior real; restaura DRAFT; editar arquivada → 409; desarquivar rascunho → 409", async () => {
    const created = await create(cookies.inspector1, { clientName: "Ciclo" });
    const archived = await archive(cookies.inspector1, created.id, 1);
    expect(archived.statusCode).toBe(200);
    expect(archived.json()).toMatchObject({ status: "ARCHIVED", rowVersion: 2 });
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ status: "ARCHIVED", status_before_archive: "DRAFT" });

    const edit = await patch(cookies.inspector1, created.id, { rowVersion: 2, clientName: "Proibido" });
    expect(edit.statusCode).toBe(409);
    expect(edit.json()).toMatchObject({ error: { code: "INSPECTION_INVALID_STATE" } });
    expect((await archive(cookies.inspector1, created.id, 2)).statusCode).toBe(409);

    const restored = await unarchive(cookies.inspector1, created.id, 2);
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ status: "DRAFT", rowVersion: 3 });
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ status: "DRAFT", status_before_archive: null, archived_at: null });
    expect((await unarchive(cookies.inspector1, created.id, 3)).json()).toMatchObject({ error: { code: "INSPECTION_INVALID_STATE" } });
    expect((await events(ids.tenantA, created.id)).map((event) => [event.event, event.from_status, event.to_status])).toEqual([
      ["created", null, "DRAFT"],
      ["archived", "DRAFT", "ARCHIVED"],
      ["unarchived", "ARCHIVED", "DRAFT"],
    ]);
    // De volta a DRAFT, pode ser editada.
    expect((await patch(cookies.inspector1, created.id, { rowVersion: 3, clientName: "Editável" })).statusCode).toBe(200);
  });

  it("COMPLETED: arquivar pela API → 409 INSPECTION_REPORT_REQUIRED; ARCHIVED vinda de COMPLETED → desarquivar restaura COMPLETED", async () => {
    const created = await create(cookies.adminA);
    await forceCompleted(ids.tenantA, created.id);
    const current = (await get(cookies.adminA, created.id)).json();
    expect(current.status).toBe("COMPLETED");

    const refused = await archive(cookies.adminA, created.id, current.rowVersion);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: { code: "INSPECTION_REPORT_REQUIRED" } });
    expect((await patch(cookies.adminA, created.id, { rowVersion: current.rowVersion, clientName: "X" })).statusCode).toBe(409);
    expect((await remove(cookies.adminA, created.id, current.rowVersion)).statusCode).toBe(409);

    // Arquivada a partir de COMPLETED (permitido pelo banco; pela API, só quando existir o laudo).
    await asTenant(ids.tenantA, () =>
      admin.query("UPDATE vistoria.inspections SET status = 'ARCHIVED', status_before_archive = 'COMPLETED', archived_at = now() WHERE tenant_id = $1 AND id = $2", [
        ids.tenantA,
        created.id,
      ]),
    );
    const archivedVersion = (await get(cookies.adminA, created.id)).json().rowVersion as number;
    expect((await remove(cookies.adminA, created.id, archivedVersion)).statusCode).toBe(409); // nunca exclui a partir de COMPLETED
    const restored = await unarchive(cookies.adminA, created.id, archivedVersion);
    expect(restored.statusCode).toBe(200);
    expect(restored.json()).toMatchObject({ status: "COMPLETED", rowVersion: archivedVersion + 1 });
    expect((await events(ids.tenantA, created.id)).at(-1)).toMatchObject({ event: "unarchived", from_status: "ARCHIVED", to_status: "COMPLETED" });
  });

  it("exclusão lógica (SUPER_ADMIN): 204; linha preservada; terminal — nada depois responde além de 404", async () => {
    const created = await create(cookies.inspector1, { clientName: "Excluir" });
    expect((await remove(cookies.inspector1, created.id, 1)).statusCode).toBe(403); // INSPECTOR nunca exclui
    expect((await remove(cookies.adminA, created.id, 9)).statusCode).toBe(409); // versão errada

    const deleted = await remove(cookies.adminA, created.id, 1);
    expect(deleted.statusCode).toBe(204);
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ status: "DRAFT", deleted_by_account_id: ids.adminA, row_version: 2 });
    expect((await stored(ids.tenantA, created.id))!.deleted_at).not.toBeNull();
    expect((await events(ids.tenantA, created.id)).at(-1)).toMatchObject({ account_id: ids.adminA, event: "deleted", from_status: "DRAFT", to_status: "DRAFT", row_version: 2 });

    for (const response of [
      await get(cookies.adminA, created.id),
      await patch(cookies.adminA, created.id, { rowVersion: 2, clientName: "Depois" }),
      await archive(cookies.adminA, created.id, 2),
      await unarchive(cookies.adminA, created.id, 2),
      await remove(cookies.adminA, created.id, 2),
    ]) {
      expect(response.statusCode).toBe(404);
    }
    expect((await stored(ids.tenantA, created.id))!.row_version).toBe(2);

    // ARCHIVED vinda de DRAFT também pode ser excluída.
    const other = await create(cookies.adminA);
    expect((await archive(cookies.adminA, other.id, 1)).statusCode).toBe(200);
    expect((await remove(cookies.adminA, other.id, 2)).statusCode).toBe(204);
    expect(await stored(ids.tenantA, other.id)).toMatchObject({ status: "ARCHIVED", status_before_archive: "DRAFT" });
  });

  it("papel e responsabilidade: INSPECTOR não altera vistoria de outro (404); SUPER_ADMIN administra a da empresa", async () => {
    const created = await create(cookies.inspector1, { clientName: "Do Inspetor 1" });
    expect((await patch(cookies.inspector2, created.id, { rowVersion: 1, clientName: "Intruso" })).statusCode).toBe(404);
    expect((await archive(cookies.inspector2, created.id, 1)).statusCode).toBe(404);
    expect((await unarchive(cookies.inspector2, created.id, 1)).statusCode).toBe(404);
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ client_name: "Do Inspetor 1", row_version: 1 });

    const byAdmin = await patch(cookies.adminA, created.id, { rowVersion: 1, clientName: "Ajustada pelo admin" });
    expect(byAdmin.statusCode).toBe(200);
    expect(byAdmin.json()).toMatchObject({ responsibleAccountId: ids.inspector1, rowVersion: 2 }); // responsável não muda
  });

  it("isolamento entre empresas: SUPER_ADMIN de B não altera, arquiva nem exclui vistoria de A (404)", async () => {
    const created = await create(cookies.adminA, { clientName: "Só de A" });
    expect((await patch(cookies.adminB, created.id, { rowVersion: 1, clientName: "Invasão" })).statusCode).toBe(404);
    expect((await archive(cookies.adminB, created.id, 1)).statusCode).toBe(404);
    expect((await unarchive(cookies.adminB, created.id, 1)).statusCode).toBe(404);
    expect((await remove(cookies.adminB, created.id, 1)).statusCode).toBe(404);
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ client_name: "Só de A", deleted_at: null, row_version: 1 });
  });

  it("tipo: troca para inativo → 422; para ativo → 200", async () => {
    const created = await create(cookies.adminA);
    expect((await patch(cookies.adminA, created.id, { rowVersion: 1, inspectionTypeId: ids.typeAInactive })).statusCode).toBe(422);
    const ok = await patch(cookies.adminA, created.id, { rowVersion: 1, inspectionTypeId: ids.typeA });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().inspectionTypeId).toBe(ids.typeA);
  });

  it("listagem: sem status exclui ARCHIVED (itens e total); status=ARCHIVED as mostra; excluídas nunca; escopos de empresa e de responsável mantidos", async () => {
    // Marcador próprio deste teste no nome do cliente: isola os totais das vistorias criadas pelos outros testes.
    const marker = `ListaArq${tag}`;
    const named = (suffix: string) => ({ clientName: `${marker} ${suffix}` });
    const own = await create(cookies.inspector1, named("rascunho do inspetor 1"));
    const ownArchived = await create(cookies.inspector1, named("arquivada do inspetor 1"));
    expect((await archive(cookies.inspector1, ownArchived.id, 1)).statusCode).toBe(200);
    const otherDraft = await create(cookies.inspector2, named("rascunho do inspetor 2"));
    const otherArchived = await create(cookies.inspector2, named("arquivada do inspetor 2"));
    expect((await archive(cookies.inspector2, otherArchived.id, 1)).statusCode).toBe(200);
    const deletedDraft = await create(cookies.inspector1, named("rascunho excluído"));
    expect((await remove(cookies.adminA, deletedDraft.id, 1)).statusCode).toBe(204);
    const deletedArchived = await create(cookies.inspector1, named("arquivada excluída"));
    expect((await archive(cookies.inspector1, deletedArchived.id, 1)).statusCode).toBe(200);
    expect((await remove(cookies.adminA, deletedArchived.id, 2)).statusCode).toBe(204);
    const archivedOfB = await create(cookies.adminB, named("arquivada da empresa B"));
    expect((await archive(cookies.adminB, archivedOfB.id, 1)).statusCode).toBe(200);

    const listed = async (cookie: string, query = "") => {
      const response = await app.inject({ method: "GET", url: `${INSPECTIONS_URL}?limit=100&clientName=${marker}${query}`, headers: { cookie } });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { items: { id: string; status: string }[]; page: { total: number } };
      return { ids: body.items.map((item) => item.id).sort(), statuses: [...new Set(body.items.map((item) => item.status))], total: body.page.total };
    };
    const sorted = (...values: string[]) => [...values].sort();

    // SUPER_ADMIN (empresa toda): padrão sem arquivadas e sem excluídas, nas três ordenações; total igual aos itens.
    for (const sort of ["", "&sort=number", "&sort=inspectionDate"]) {
      expect(await listed(cookies.adminA, sort), sort).toEqual({ ids: sorted(own.id, otherDraft.id), statuses: ["DRAFT"], total: 2 });
    }
    expect(await listed(cookies.adminA, "&status=ARCHIVED")).toEqual({ ids: sorted(ownArchived.id, otherArchived.id), statuses: ["ARCHIVED"], total: 2 });
    expect(await listed(cookies.adminA, "&status=DRAFT")).toEqual({ ids: sorted(own.id, otherDraft.id), statuses: ["DRAFT"], total: 2 });

    // INSPECTOR: só as próprias, inclusive com o filtro ARCHIVED.
    expect(await listed(cookies.inspector1)).toEqual({ ids: [own.id], statuses: ["DRAFT"], total: 1 });
    expect(await listed(cookies.inspector1, "&status=ARCHIVED")).toEqual({ ids: [ownArchived.id], statuses: ["ARCHIVED"], total: 1 });
    expect(await listed(cookies.inspector2)).toEqual({ ids: [otherDraft.id], statuses: ["DRAFT"], total: 1 });
    expect(await listed(cookies.inspector2, "&status=ARCHIVED")).toEqual({ ids: [otherArchived.id], statuses: ["ARCHIVED"], total: 1 });

    // Empresa B: só a sua arquivada, e somente com o filtro explícito.
    expect(await listed(cookies.adminB)).toEqual({ ids: [], statuses: [], total: 0 });
    expect(await listed(cookies.adminB, "&status=ARCHIVED")).toEqual({ ids: [archivedOfB.id], statuses: ["ARCHIVED"], total: 1 });

    // As excluídas continuam no banco (exclusão lógica), mas fora de qualquer listagem acima.
    expect((await stored(ids.tenantA, deletedDraft.id))!.deleted_at).not.toBeNull();
    expect(await stored(ids.tenantA, deletedArchived.id)).toMatchObject({ status: "ARCHIVED" });
  });

  it("falha ao gravar o evento → 500 genérico e ROLLBACK integral: a vistoria não muda", async () => {
    const created = await create(cookies.adminA, { clientName: "Antes" });
    await admin.query(`CREATE FUNCTION vistoria.test_fail_lifecycle_event() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'falha simulada'; END; $$`);
    await admin.query(
      "CREATE TRIGGER test_fail_lifecycle_event BEFORE INSERT ON vistoria.inspection_events FOR EACH ROW EXECUTE FUNCTION vistoria.test_fail_lifecycle_event()",
    );
    try {
      for (const response of [
        await patch(cookies.adminA, created.id, { rowVersion: 1, clientName: "Não deve ficar" }),
        await archive(cookies.adminA, created.id, 1),
        await remove(cookies.adminA, created.id, 1),
      ]) {
        expect(response.statusCode).toBe(500);
        expect(response.body).not.toMatch(/Não deve ficar|falha simulada|inspection_events/);
      }
    } finally {
      await admin.query("DROP TRIGGER test_fail_lifecycle_event ON vistoria.inspection_events");
      await admin.query("DROP FUNCTION vistoria.test_fail_lifecycle_event()");
    }
    expect(await stored(ids.tenantA, created.id)).toMatchObject({ status: "DRAFT", client_name: "Antes", deleted_at: null, row_version: 1 });
    expect((await events(ids.tenantA, created.id)).map((event) => event.event)).toEqual(["created"]);
  });
});
