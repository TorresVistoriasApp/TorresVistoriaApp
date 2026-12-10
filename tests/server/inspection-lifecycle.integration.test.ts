import { randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../server/src/modules/auth/tenant-transaction.ts";
import { NEXT_NUMBER_SQL } from "../../server/src/modules/vistoria/inspections/inspection-repository.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.4.4.4 (etapa 1) — proteção do modelo de dados das vistorias, direto no
 * PostgreSQL REAL, só em bancos TEMPORÁRIOS `torres_insltest_<aleatório>`
 * (nunca torres_dev), removidos ao final. Nenhuma rota de escrita existe ainda:
 * aqui o banco é a única barreira testada.
 *
 * - Migrations até add-vistoria-inspection-lifecycle (subconjunto: o `down`
 *   de 1 passo reverte exatamente esta migration, mesmo com migrations futuras).
 * - Fixture COMPLETED: gatilho desligado DENTRO de uma transação no banco
 *   temporário, religado na mesma transação e tudo desfeito com ROLLBACK.
 * Pré-condição: o papel de teste não é superusuário nem BYPASSRLS.
 */
const NAME = "add-vistoria-inspection-lifecycle";
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const INSERT_EVENT_SQL = `INSERT INTO vistoria.inspection_events (tenant_id, inspection_id, account_id, event, from_status, to_status, changed_fields, row_version)
  VALUES ($1, $2, $3, $4, $5, $6, $7::text[], $8)`;
const ROW_SQL = `SELECT status, status_before_archive, archived_at, deleted_at, deleted_by_account_id, row_version,
  responsible_account_id, client_name, updated_at FROM vistoria.inspections WHERE tenant_id = $1 AND id = $2`;

interface Row {
  status: string;
  status_before_archive: string | null;
  archived_at: Date | null;
  deleted_at: Date | null;
  deleted_by_account_id: string | null;
  row_version: number;
  responsible_account_id: string;
  client_name: string | null;
  updated_at: Date;
}

describe.skipIf(resolution.status === "absent")("ciclo de vida das vistorias no PostgreSQL (integração, banco temporário)", () => {
  let temp: TemporaryDatabase;
  let subset: MigrationSubset;
  let databaseConfig: NonNullable<ReturnType<typeof loadConfig>["database"]>;
  let admin: pg.Client;
  const tag = Date.now();
  const ids = { tenantA: randomUUID(), tenantB: randomUUID(), adminA: randomUUID(), inspectorA: randomUUID(), adminB: randomUUID(), typeA: randomUUID() };

  /** Transação com o contexto da empresa (como withTenantTransaction). */
  async function inTenant<T>(tenantId: string, work: () => Promise<T>): Promise<T> {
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
  const run = (tenantId: string, sql: string, params: unknown[] = []) => inTenant(tenantId, () => admin.query(sql, params));
  const rowOf = async (tenantId: string, id: string) => (await run(tenantId, ROW_SQL, [tenantId, id])).rows[0] as Row;
  const event = (tenantId: string, id: string, values: [string, string | null, string, string[], number], account = ids.adminA) =>
    run(tenantId, INSERT_EVENT_SQL, [tenantId, id, account, ...values]);
  const eventRefused = (tenantId: string, id: string, values: [string, string | null, string, string[], number], code = "23514") =>
    expect(event(tenantId, id, values)).rejects.toMatchObject({ code });
  const update = (tenantId: string, id: string, set: string, params: unknown[] = []) =>
    run(tenantId, `UPDATE vistoria.inspections SET ${set} WHERE tenant_id = $1 AND id = $2`, [tenantId, id, ...params]);
  const updateRefused = (tenantId: string, id: string, set: string, params: unknown[] = [], code = "23514") =>
    expect(update(tenantId, id, set, params)).rejects.toMatchObject({ code });
  const count = async (tenantId: string, table: string) =>
    (await run(tenantId, `SELECT count(*)::int AS n FROM vistoria.${table}`)).rows[0]!.n as number;

  /** Rascunho + evento created, como a aplicação faz (mesma transação). */
  async function newDraft(tenantId: string, responsible: string): Promise<string> {
    return inTenant(tenantId, async () => {
      const number = (await admin.query<{ last_number: number }>(NEXT_NUMBER_SQL, [tenantId])).rows[0]!.last_number;
      const id = (
        await admin.query<{ id: string }>(
          "INSERT INTO vistoria.inspections (tenant_id, number, responsible_account_id, created_by_account_id) VALUES ($1, $2, $3, $3) RETURNING id",
          [tenantId, number, responsible],
        )
      ).rows[0]!.id;
      await admin.query(INSERT_EVENT_SQL, [tenantId, id, responsible, "created", null, "DRAFT", [], 1]);
      return id;
    });
  }

  const archive = (tenantId: string, id: string, before: string) =>
    update(tenantId, id, "status = 'ARCHIVED', status_before_archive = $3, archived_at = now()", [before]);

  async function seedIdentity(client: pg.Client, prefix: string) {
    for (const tenant of [ids.tenantA, ids.tenantB]) await client.query("INSERT INTO tenancy.tenants (id, status) VALUES ($1, 'active')", [tenant]);
    const members: [string, string, string][] = [
      [ids.adminA, ids.tenantA, "SUPER_ADMIN"],
      [ids.inspectorA, ids.tenantA, "INSPECTOR"],
      [ids.adminB, ids.tenantB, "SUPER_ADMIN"],
    ];
    for (const [account, tenant, role] of members) {
      await client.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [account, `${prefix}-${account.slice(0, 8)}-${tag}@exemplo.test`]);
      await client.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [account, tenant, role]);
    }
  }

  beforeAll(async () => {
    const target = requireTestTarget(resolution);
    subset = await migrationsUpTo(NAME);
    temp = await createTemporaryDatabase(target, "insl");
    databaseConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    await runMigrations({ config: databaseConfig, direction: "up", logger, dir: subset.dir });
    admin = new pg.Client(temp.clientConfig);
    await admin.connect();
    await seedIdentity(admin, "insl");
    await run(ids.tenantA, "INSERT INTO vistoria.inspection_types (id, tenant_id, name, price, is_active) VALUES ($1, $2, 'Cautelar', 100, true)", [
      ids.typeA,
      ids.tenantA,
    ]);
  });

  afterAll(async () => {
    try {
      await admin?.end();
    } finally {
      try {
        await temp?.drop();
      } finally {
        await subset?.remove();
      }
    }
  });

  it("pré-condições: banco temporário; papel sem superusuário/BYPASSRLS; RLS forçada; políticas por comando (sem ALL/DELETE); gatilhos ativos", async () => {
    expect(temp.name).toMatch(/^torres_insltest_[0-9a-f]{12}$/);
    const role = await admin.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(role.rows[0], "o papel de teste não pode ser superusuário nem BYPASSRLS").toEqual({ rolsuper: false, rolbypassrls: false });

    const tables = await admin.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'vistoria' AND c.relname IN ('inspection_counters', 'inspections', 'inspection_events') ORDER BY 1`,
    );
    expect(tables.rows.every((row) => row.relrowsecurity && row.relforcerowsecurity)).toBe(true);
    expect(tables.rowCount).toBe(3);

    const policies = await admin.query(
      `SELECT tablename, cmd FROM pg_policies WHERE schemaname = 'vistoria'
        AND tablename IN ('inspection_counters', 'inspections', 'inspection_events') ORDER BY 1, 2`,
    );
    expect(policies.rows).toEqual([
      { tablename: "inspection_counters", cmd: "INSERT" },
      { tablename: "inspection_counters", cmd: "SELECT" },
      { tablename: "inspection_counters", cmd: "UPDATE" },
      { tablename: "inspection_events", cmd: "INSERT" },
      { tablename: "inspection_events", cmd: "SELECT" },
      { tablename: "inspections", cmd: "INSERT" },
      { tablename: "inspections", cmd: "SELECT" },
      { tablename: "inspections", cmd: "UPDATE" },
    ]);

    const triggers = await admin.query(
      `SELECT c.relname, t.tgname, t.tgenabled FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE NOT t.tgisinternal AND n.nspname = 'vistoria' AND c.relname IN ('inspection_counters', 'inspections', 'inspection_events') ORDER BY 1, 2`,
    );
    expect(triggers.rows).toEqual([
      { relname: "inspection_counters", tgname: "inspection_counters_before_truncate", tgenabled: "O" },
      { relname: "inspection_events", tgname: "inspection_events_before_insert", tgenabled: "O" },
      { relname: "inspection_events", tgname: "inspection_events_before_truncate", tgenabled: "O" },
      { relname: "inspections", tgname: "inspections_before_delete", tgenabled: "O" },
      { relname: "inspections", tgname: "inspections_before_insert", tgenabled: "O" },
      { relname: "inspections", tgname: "inspections_before_truncate", tgenabled: "O" },
      { relname: "inspections", tgname: "inspections_before_update", tgenabled: "O" },
    ]);
  });

  it("identidade e responsável imutáveis (mesmo para outra conta da MESMA empresa)", async () => {
    const id = await newDraft(ids.tenantA, ids.adminA);
    await updateRefused(ids.tenantA, id, "responsible_account_id = $3", [ids.inspectorA]);
    await updateRefused(ids.tenantA, id, "created_by_account_id = $3", [ids.inspectorA]);
    await updateRefused(ids.tenantA, id, "number = number + 1000");
    await updateRefused(ids.tenantA, id, "created_at = created_at - interval '1 day'");
    await updateRefused(ids.tenantA, id, "id = $3", [randomUUID()]);
    expect(await rowOf(ids.tenantA, id)).toMatchObject({ responsible_account_id: ids.adminA, row_version: 1 });
  });

  it("edição em DRAFT: versão e updated_at pelo banco; UPDATE sem alteração recusado; evento updated coerente e único por versão", async () => {
    const id = await newDraft(ids.tenantA, ids.inspectorA);
    const before = await rowOf(ids.tenantA, id);
    await update(ids.tenantA, id, "client_name = 'Cliente', row_version = 99");
    const after = await rowOf(ids.tenantA, id);
    expect(after).toMatchObject({ status: "DRAFT", client_name: "Cliente", row_version: 2 });
    expect(after.updated_at.getTime()).toBeGreaterThanOrEqual(before.updated_at.getTime());

    await updateRefused(ids.tenantA, id, "client_name = client_name");
    await updateRefused(ids.tenantA, id, "row_version = row_version + 1");
    await updateRefused(ids.tenantA, id, "updated_at = now()");

    await event(ids.tenantA, id, ["updated", "DRAFT", "DRAFT", ["client_name"], 2]);
    await eventRefused(ids.tenantA, id, ["updated", "DRAFT", "DRAFT", ["client_name"], 2], "23505");
    await eventRefused(ids.tenantA, id, ["updated", "DRAFT", "DRAFT", ["client_name"], 3]);
  });

  it("arquivamento: status anterior REAL obrigatório (não se forja COMPLETED); data pelo banco; sem conteúdo junto", async () => {
    const id = await newDraft(ids.tenantA, ids.adminA);
    await updateRefused(ids.tenantA, id, "status = 'ARCHIVED', status_before_archive = 'COMPLETED', archived_at = now()");
    await updateRefused(ids.tenantA, id, "status = 'ARCHIVED', status_before_archive = 'DRAFT', archived_at = NULL");
    await updateRefused(ids.tenantA, id, "status = 'ARCHIVED', status_before_archive = 'DRAFT', archived_at = now(), client_name = 'X'");
    await updateRefused(ids.tenantA, id, "status_before_archive = 'DRAFT', archived_at = now()");
    expect(await rowOf(ids.tenantA, id)).toMatchObject({ status: "DRAFT", row_version: 1 });

    await update(ids.tenantA, id, "status = 'ARCHIVED', status_before_archive = 'DRAFT', archived_at = '2000-01-01'");
    const archived = await rowOf(ids.tenantA, id);
    expect(archived).toMatchObject({ status: "ARCHIVED", status_before_archive: "DRAFT", row_version: 2 });
    expect(archived.archived_at!.getUTCFullYear()).toBeGreaterThan(2020);
    await event(ids.tenantA, id, ["archived", "DRAFT", "ARCHIVED", [], 2]);
  });

  it("arquivada: sem edição, sem trocar metadados, sem ir a COMPLETED; desarquivar restaura exatamente e limpa os metadados", async () => {
    const id = await newDraft(ids.tenantA, ids.adminA);
    await archive(ids.tenantA, id, "DRAFT");
    await updateRefused(ids.tenantA, id, "client_name = 'Editada'");
    await updateRefused(ids.tenantA, id, "archived_at = now() - interval '1 day'");
    await updateRefused(ids.tenantA, id, "status_before_archive = 'COMPLETED'");
    await updateRefused(ids.tenantA, id, "status = 'COMPLETED', status_before_archive = NULL, archived_at = NULL");
    await updateRefused(ids.tenantA, id, "status = 'DRAFT'");
    await updateRefused(ids.tenantA, id, "status = 'DRAFT', status_before_archive = NULL, archived_at = NULL, client_name = 'X'");
    expect(await rowOf(ids.tenantA, id)).toMatchObject({ status: "ARCHIVED", row_version: 2 });

    await update(ids.tenantA, id, "status = 'DRAFT', status_before_archive = NULL, archived_at = NULL");
    expect(await rowOf(ids.tenantA, id)).toMatchObject({ status: "DRAFT", status_before_archive: null, archived_at: null, row_version: 3 });
    await eventRefused(ids.tenantA, id, ["unarchived", "ARCHIVED", "COMPLETED", [], 3]);
    await event(ids.tenantA, id, ["unarchived", "ARCHIVED", "DRAFT", [], 3]);
    // De volta a DRAFT, pode ser editada.
    await update(ids.tenantA, id, "client_name = 'Editável de novo'");
  });

  it("fixture COMPLETED (transação + ROLLBACK): sem edição nem exclusão; arquiva com COMPLETED e restaura ARCHIVED → COMPLETED", async () => {
    const id = await newDraft(ids.tenantA, ids.adminA);
    const where = "WHERE tenant_id = $1 AND id = $2";
    const params = [ids.tenantA, id];
    const triggerState = async () =>
      (
        await admin.query<{ tgenabled: string }>(
          "SELECT tgenabled FROM pg_trigger WHERE tgname = 'inspections_before_update' AND tgrelid = 'vistoria.inspections'::regclass",
        )
      ).rows[0]!.tgenabled;
    const fails = async (sql: string, code = "23514") => {
      await admin.query("SAVEPOINT expected_failure");
      await expect(admin.query(sql, params)).rejects.toMatchObject({ code });
      await admin.query("ROLLBACK TO SAVEPOINT expected_failure");
    };
    const current = async () => (await admin.query(ROW_SQL, params)).rows[0] as Row;

    // Erro original da fixture: se o ROLLBACK também falhar, o erro original prevalece (diagnóstico preservado).
    let fixtureError: unknown = null;
    await admin.query("BEGIN");
    try {
      await admin.query(SET_TENANT_CONTEXT_SQL, [ids.tenantA]);
      // Campos exigidos pela completude, preenchidos ainda em DRAFT (caminho permitido).
      await admin.query(
        `UPDATE vistoria.inspections SET inspection_type_id = $3, inspection_date = '2026-12-01', client_name = 'Cliente Concluída',
           plate = 'ABC1D23', chassis = '9BWZZZ377VT004251', brand = 'Marca', model = 'Modelo', situation = 'PARTICULAR' ${where}`,
        [...params, ids.typeA],
      );
      // Única forma de ter COMPLETED nesta fase: gatilho desligado SÓ nesta transação, religado logo em seguida.
      // Sem try/finally aqui: se o UPDATE falhar, a transação fica abortada e um ENABLE nela falharia também,
      // escondendo o erro original. O erro original sobe e o ROLLBACK abaixo desfaz o DISABLE (DDL é transacional).
      await admin.query("ALTER TABLE vistoria.inspections DISABLE TRIGGER inspections_before_update");
      await admin.query(`UPDATE vistoria.inspections SET status = 'COMPLETED' ${where}`, params);
      await admin.query("ALTER TABLE vistoria.inspections ENABLE TRIGGER inspections_before_update");
      expect(await triggerState()).toBe("O");
      const completedVersion = (await current()).row_version;
      expect((await current()).status).toBe("COMPLETED");

      await fails(`UPDATE vistoria.inspections SET client_name = 'Alterada' ${where}`);
      await fails(`UPDATE vistoria.inspections SET status = 'DRAFT' ${where}`);
      await fails(`UPDATE vistoria.inspections SET deleted_at = now(), deleted_by_account_id = '${ids.adminA}' ${where}`);
      await fails(`UPDATE vistoria.inspections SET status = 'ARCHIVED', status_before_archive = 'DRAFT', archived_at = now() ${where}`);

      await admin.query(`UPDATE vistoria.inspections SET status = 'ARCHIVED', status_before_archive = 'COMPLETED', archived_at = now() ${where}`, params);
      expect(await current()).toMatchObject({ status: "ARCHIVED", status_before_archive: "COMPLETED", row_version: completedVersion + 1 });
      await admin.query(INSERT_EVENT_SQL, [ids.tenantA, id, ids.adminA, "archived", "COMPLETED", "ARCHIVED", [], completedVersion + 1]);

      // Arquivada a partir de COMPLETED: nunca excluída; desarquivar só para COMPLETED.
      await fails(`UPDATE vistoria.inspections SET deleted_at = now(), deleted_by_account_id = '${ids.adminA}' ${where}`);
      await fails(`UPDATE vistoria.inspections SET status = 'DRAFT', status_before_archive = NULL, archived_at = NULL ${where}`);

      await admin.query(`UPDATE vistoria.inspections SET status = 'COMPLETED', status_before_archive = NULL, archived_at = NULL ${where}`, params);
      expect(await current()).toMatchObject({ status: "COMPLETED", status_before_archive: null, archived_at: null, row_version: completedVersion + 2 });
      await admin.query(INSERT_EVENT_SQL, [ids.tenantA, id, ids.adminA, "unarchived", "ARCHIVED", "COMPLETED", [], completedVersion + 2]);
    } catch (error) {
      fixtureError = error;
    }
    // Sempre ROLLBACK: desfaz a fixture inteira, inclusive o DISABLE TRIGGER (também numa transação abortada).
    try {
      await admin.query("ROLLBACK");
    } catch (rollbackError) {
      if (fixtureError === null) throw rollbackError;
    }
    if (fixtureError !== null) throw fixtureError;

    // ROLLBACK garantido: gatilho ativo, linha de volta a DRAFT sem nada da fixture, só o evento created.
    expect(await triggerState()).toBe("O");
    expect(await rowOf(ids.tenantA, id)).toMatchObject({ status: "DRAFT", client_name: null, row_version: 1 });
    expect((await run(ids.tenantA, "SELECT event FROM vistoria.inspection_events WHERE tenant_id = $1 AND inspection_id = $2", params)).rows).toEqual([
      { event: "created" },
    ]);
  });

  it("exclusão lógica: só nos estados aprovados, sem mudar status; data pelo banco; depois é terminal", async () => {
    const id = await newDraft(ids.tenantA, ids.inspectorA);
    await updateRefused(ids.tenantA, id, "deleted_at = now()");
    await updateRefused(ids.tenantA, id, "deleted_at = now(), deleted_by_account_id = $3, status = 'ARCHIVED', status_before_archive = 'DRAFT', archived_at = now()", [ids.adminA]);
    await updateRefused(ids.tenantA, id, "deleted_at = now(), deleted_by_account_id = $3, client_name = 'X'", [ids.adminA]);
    await updateRefused(ids.tenantA, id, "deleted_at = now(), deleted_by_account_id = $3", [ids.adminB], "23503");

    await update(ids.tenantA, id, "deleted_at = '2000-01-01', deleted_by_account_id = $3", [ids.adminA]);
    const deleted = await rowOf(ids.tenantA, id);
    expect(deleted).toMatchObject({ status: "DRAFT", deleted_by_account_id: ids.adminA, row_version: 2 });
    expect(deleted.deleted_at!.getUTCFullYear()).toBeGreaterThan(2020);
    await eventRefused(ids.tenantA, id, ["updated", "DRAFT", "DRAFT", ["client_name"], 2]);
    await event(ids.tenantA, id, ["deleted", "DRAFT", "DRAFT", [], 2]);

    // Terminal: nem restaurar, nem editar, nem arquivar, nem trocar quem excluiu.
    await updateRefused(ids.tenantA, id, "deleted_at = NULL, deleted_by_account_id = NULL");
    await updateRefused(ids.tenantA, id, "client_name = 'Depois'");
    await updateRefused(ids.tenantA, id, "status = 'ARCHIVED', status_before_archive = 'DRAFT', archived_at = now()");
    await updateRefused(ids.tenantA, id, "deleted_by_account_id = $3", [ids.inspectorA]);
    expect(await rowOf(ids.tenantA, id)).toMatchObject({ row_version: 2, deleted_by_account_id: ids.adminA });

    // Arquivada a partir de DRAFT também pode ser excluída (status continua ARCHIVED).
    const archivedId = await newDraft(ids.tenantA, ids.adminA);
    await archive(ids.tenantA, archivedId, "DRAFT");
    await update(ids.tenantA, archivedId, "deleted_at = now(), deleted_by_account_id = $3", [ids.adminA]);
    expect(await rowOf(ids.tenantA, archivedId)).toMatchObject({ status: "ARCHIVED", status_before_archive: "DRAFT", row_version: 3 });
    await event(ids.tenantA, archivedId, ["deleted", "ARCHIVED", "ARCHIVED", [], 3]);
  });

  it("DELETE físico: nenhuma política o concede (0 linhas) e o gatilho recusa mesmo sem a RLS (verificado em transação desfeita)", async () => {
    const id = await newDraft(ids.tenantA, ids.adminA);
    const removed = await run(ids.tenantA, "DELETE FROM vistoria.inspections WHERE tenant_id = $1 AND id = $2", [ids.tenantA, id]);
    expect(removed.rowCount).toBe(0);
    const counters = await run(ids.tenantA, "DELETE FROM vistoria.inspection_counters WHERE tenant_id = $1", [ids.tenantA]);
    expect(counters.rowCount).toBe(0);
    expect(await rowOf(ids.tenantA, id)).toBeDefined();

    // Sem FORCE (só nesta transação), o dono passaria pela RLS: quem barra é o gatilho.
    await admin.query("BEGIN");
    try {
      await admin.query("ALTER TABLE vistoria.inspections NO FORCE ROW LEVEL SECURITY");
      await expect(admin.query("DELETE FROM vistoria.inspections WHERE id = $1", [id])).rejects.toMatchObject({ code: "23001" });
    } finally {
      await admin.query("ROLLBACK");
    }
    const force = await admin.query("SELECT relforcerowsecurity FROM pg_class WHERE oid = 'vistoria.inspections'::regclass");
    expect(force.rows[0]).toEqual({ relforcerowsecurity: true });
    expect(await rowOf(ids.tenantA, id)).toBeDefined();
  });

  it("TRUNCATE recusado nas três tabelas (a RLS não o impediria)", async () => {
    await newDraft(ids.tenantA, ids.adminA);
    const before = { inspections: await count(ids.tenantA, "inspections"), events: await count(ids.tenantA, "inspection_events"), counters: await count(ids.tenantA, "inspection_counters") };
    await expect(admin.query("TRUNCATE vistoria.inspection_events")).rejects.toMatchObject({ code: "23001" });
    await expect(admin.query("TRUNCATE vistoria.inspection_counters")).rejects.toMatchObject({ code: "23001" });
    await expect(admin.query("TRUNCATE vistoria.inspections, vistoria.inspection_events")).rejects.toMatchObject({ code: "23001" });
    expect({ inspections: await count(ids.tenantA, "inspections"), events: await count(ids.tenantA, "inspection_events"), counters: await count(ids.tenantA, "inspection_counters") }).toEqual(before);
  });

  it("eventos inválidos recusados (tipo desconhecido, formato, NULL, nomes fora da lista, versão/estado incoerentes); continuam sem UPDATE/DELETE", async () => {
    const id = await newDraft(ids.tenantA, ids.adminA);
    await update(ids.tenantA, id, "client_name = 'Versão 2'");
    await eventRefused(ids.tenantA, id, ["inventado", "DRAFT", "DRAFT", ["client_name"], 2]);
    // Antes do ELSE false/COALESCE, from_status NULL deixaria o CHECK em NULL (aceito).
    await eventRefused(ids.tenantA, id, ["updated", null, "DRAFT", ["client_name"], 2]);
    await eventRefused(ids.tenantA, id, ["updated", "DRAFT", "DRAFT", [], 2]);
    await eventRefused(ids.tenantA, id, ["updated", "DRAFT", "DRAFT", ["valor pessoal"], 2]);
    await eventRefused(ids.tenantA, id, ["created", null, "DRAFT", [], 2]);
    await eventRefused(ids.tenantA, id, ["archived", "DRAFT", "ARCHIVED", ["client_name"], 2]);
    await eventRefused(ids.tenantA, id, ["archived", "DRAFT", "ARCHIVED", [], 2]); // a vistoria não está arquivada
    await eventRefused(ids.tenantA, id, ["deleted", "DRAFT", "ARCHIVED", [], 2]);
    await eventRefused(ids.tenantA, id, ["deleted", "DRAFT", "DRAFT", [], 2]); // a vistoria não está excluída
    await eventRefused(ids.tenantA, id, ["unarchived", null, "DRAFT", [], 2]);
    await eventRefused(ids.tenantA, id, ["updated", "DRAFT", "DRAFT", ["client_name"], 1]);
    await eventRefused(ids.tenantA, id, ["updated", "DRAFT", "DRAFT", ["client_name"], 3]);
    await event(ids.tenantA, id, ["updated", "DRAFT", "DRAFT", ["client_name"], 2]);

    // Vistoria de outra empresa: invisível no contexto A (nenhum evento cruzado).
    const idB = await newDraft(ids.tenantB, ids.adminB);
    await expect(run(ids.tenantA, INSERT_EVENT_SQL, [ids.tenantA, idB, ids.adminA, "updated", "DRAFT", "DRAFT", ["client_name"], 1])).rejects.toMatchObject({
      code: "23514",
    });

    const total = await count(ids.tenantA, "inspection_events");
    expect((await run(ids.tenantA, "UPDATE vistoria.inspection_events SET changed_fields = '{}'")).rowCount).toBe(0);
    expect((await run(ids.tenantA, "DELETE FROM vistoria.inspection_events")).rowCount).toBe(0);
    expect(await count(ids.tenantA, "inspection_events")).toBe(total);
  });

  it("RLS: contexto A não altera nem exclui logicamente vistoria de B; sem contexto nada aparece", async () => {
    const idB = await newDraft(ids.tenantB, ids.adminB);
    expect((await run(ids.tenantA, "UPDATE vistoria.inspections SET client_name = 'Invasão' WHERE id = $1", [idB])).rowCount).toBe(0);
    expect((await run(ids.tenantA, "UPDATE vistoria.inspections SET deleted_at = now(), deleted_by_account_id = $2 WHERE id = $1", [idB, ids.adminA])).rowCount).toBe(0);
    expect(await rowOf(ids.tenantB, idB)).toMatchObject({ client_name: null, deleted_at: null, row_version: 1 });
    for (const table of ["inspections", "inspection_counters", "inspection_events"]) {
      expect((await admin.query(`SELECT count(*)::int AS n FROM vistoria.${table}`)).rows[0], table).toEqual({ n: 0 });
    }
  });

  it("Down: recusada com arquivadas, excluídas e eventos novos; nada muda (políticas, gatilhos e FORCE intactos)", async () => {
    await expect(runMigrations({ config: databaseConfig, direction: "down", count: 1, logger, dir: subset.dir })).rejects.toThrow(
      /Rollback de add-vistoria-inspection-lifecycle interrompido/,
    );
    // Só as três tabelas desta etapa (o catálogo inspection_types, da P1.4.4.2, usa FOR ALL de propósito).
    const policies = await admin.query(
      `SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'vistoria'
        AND tablename IN ('inspections', 'inspection_counters', 'inspection_events') AND cmd IN ('ALL', 'DELETE')`,
    );
    expect(policies.rows[0]).toEqual({ n: 0 });
    const lifecycle = await admin.query("SELECT count(*)::int AS n FROM pg_trigger WHERE tgname IN ('inspections_before_delete', 'inspection_events_before_insert')");
    expect(lifecycle.rows[0]).toEqual({ n: 2 });
    const force = await admin.query(
      `SELECT bool_and(relforcerowsecurity) AS forced FROM pg_class WHERE oid IN
        ('vistoria.inspections'::regclass, 'vistoria.inspection_events'::regclass, 'vistoria.inspection_counters'::regclass)`,
    );
    expect(force.rows[0]).toEqual({ forced: true });
    expect(await count(ids.tenantA, "inspections")).toBeGreaterThan(0);
  });

  it("Down/Up em outro banco temporário só com dados representáveis: restaura o modelo da P1.4.4.3 (dados intactos) e reaplica", async () => {
    const second = await createTemporaryDatabase(requireTestTarget(resolution), "insl");
    const client = new pg.Client(second.clientConfig);
    let connected = false;
    try {
      const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: second.url, DATABASE_TLS: "disable" }).database!;
      await runMigrations({ config, direction: "up", logger, dir: subset.dir });
      await client.connect();
      connected = true;
      await seedIdentity(client, "insl2");
      const inSecond = async (sql: string, params: unknown[]) => {
        await client.query("BEGIN");
        try {
          await client.query(SET_TENANT_CONTEXT_SQL, [ids.tenantA]);
          const result = await client.query(sql, params);
          await client.query("COMMIT");
          return result;
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      };
      const inspectionId = (
        await inSecond(
          "INSERT INTO vistoria.inspections (tenant_id, number, responsible_account_id, created_by_account_id) VALUES ($1, 1, $2, $2) RETURNING id",
          [ids.tenantA, ids.adminA],
        )
      ).rows[0]!.id as string;
      await inSecond(INSERT_EVENT_SQL, [ids.tenantA, inspectionId, ids.adminA, "created", null, "DRAFT", [], 1]);
      await inSecond("UPDATE vistoria.inspections SET client_name = 'Editada' WHERE tenant_id = $1 AND id = $2", [ids.tenantA, inspectionId]);

      await runMigrations({ config, direction: "down", count: 1, logger, dir: subset.dir });
      const policies = await client.query(
        "SELECT tablename, cmd FROM pg_policies WHERE schemaname = 'vistoria' AND tablename IN ('inspection_counters', 'inspections') ORDER BY 1",
      );
      expect(policies.rows).toEqual([
        { tablename: "inspection_counters", cmd: "ALL" },
        { tablename: "inspections", cmd: "ALL" },
      ]);
      const removed = await client.query(
        `SELECT count(*)::int AS n FROM pg_trigger WHERE tgname IN ('inspections_before_delete', 'inspections_before_truncate',
          'inspection_counters_before_truncate', 'inspection_events_before_truncate', 'inspection_events_before_insert')`,
      );
      expect(removed.rows[0]).toEqual({ n: 0 });
      const functions = await client.query(
        "SELECT proname FROM pg_proc WHERE pronamespace = 'vistoria'::regnamespace AND proname IN ('reject_truncate', 'reject_physical_delete', 'inspection_events_before_insert')",
      );
      expect(functions.rowCount).toBe(0);
      const checks = await client.query(
        "SELECT conname, pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname IN ('inspection_events_event_check', 'inspection_events_inspection_version_key') ORDER BY 1",
      );
      expect(checks.rows).toEqual([{ conname: "inspection_events_event_check", def: "CHECK ((event = 'created'::text))" }]);
      const body = await client.query("SELECT prosrc FROM pg_proc WHERE proname = 'inspections_before_update' AND pronamespace = 'vistoria'::regnamespace");
      expect(body.rows[0]!.prosrc).toContain("Conclusão só pela emissão oficial do laudo.");
      expect(body.rows[0]!.prosrc).not.toContain("responsible_account_id");
      const force = await client.query(
        `SELECT bool_and(relforcerowsecurity) AS forced FROM pg_class WHERE oid IN
          ('vistoria.inspections'::regclass, 'vistoria.inspection_events'::regclass, 'vistoria.inspection_counters'::regclass)`,
      );
      expect(force.rows[0]).toEqual({ forced: true });
      expect((await inSecond("SELECT client_name, row_version FROM vistoria.inspections WHERE tenant_id = $1", [ids.tenantA])).rows).toEqual([
        { client_name: "Editada", row_version: 2 },
      ]);
      expect((await inSecond("SELECT count(*)::int AS n FROM vistoria.inspection_events WHERE tenant_id = $1", [ids.tenantA])).rows[0]).toEqual({ n: 1 });

      await runMigrations({ config, direction: "up", logger, dir: subset.dir });
      // Só as três tabelas desta etapa (o catálogo inspection_types, da P1.4.4.2, usa FOR ALL de propósito).
      const reapplied = await client.query(
        `SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'vistoria'
          AND tablename IN ('inspections', 'inspection_counters', 'inspection_events') AND cmd = 'ALL'`,
      );
      expect(reapplied.rows[0]).toEqual({ n: 0 });
      await expect(
        inSecond("UPDATE vistoria.inspections SET responsible_account_id = $3 WHERE tenant_id = $1 AND id = $2", [ids.tenantA, inspectionId, ids.inspectorA]),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      try {
        if (connected) await client.end();
      } finally {
        await second.drop();
      }
    }
  });
});
