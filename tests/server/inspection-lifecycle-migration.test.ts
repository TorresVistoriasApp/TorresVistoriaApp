import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.4.4.4 (etapa 1) — testes ESTÁTICOS (texto do SQL, sem banco) da migration
 * add-vistoria-inspection-lifecycle. O comportamento real no PostgreSQL está em
 * inspection-lifecycle.integration.test.ts (banco temporário).
 */

const NAME = "add-vistoria-inspection-lifecycle";
const TENANT = "tenant_id = (SELECT vistoria.current_tenant_id())";

/** SQL executável: sem linhas de comentário, espaços colapsados. */
const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .replace(/\s+/g, " ");

async function parts() {
  const files = await listMigrationFiles();
  const file = files.find((name) => name.endsWith(`_${NAME}`));
  expect(file).toBeDefined();
  const sql = readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8");
  const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
  expect(downAt).toBeGreaterThan(0);
  return { files, file: file!, up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
}

/** Corpo ($$ ... $$) da função de UPDATE em um trecho. */
function updateFunctionBody(section: string): string {
  const start = section.indexOf("CREATE OR REPLACE FUNCTION vistoria.inspections_before_update()");
  expect(start).toBeGreaterThanOrEqual(0);
  const open = section.indexOf("$$", start);
  const close = section.indexOf("$$", open + 2);
  return section.slice(open + 2, close);
}

describe(`migration ${NAME} (texto do SQL, sem banco)`, () => {
  it("existe uma única vez, depois da migration das vistorias; não altera a migration da P1.4.4.3", async () => {
    const { files, file } = await parts();
    expect(files.filter((name) => name.endsWith(`_${NAME}`))).toEqual([file]);
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    expect(index("create-vistoria-inspections")).toBeGreaterThanOrEqual(0);
    expect(index(NAME)).toBeGreaterThan(index("create-vistoria-inspections"));
  });

  it("UPDATE: identidade, empresa, número, criador, created_at e responsável imutáveis; excluída é terminal", async () => {
    const body = updateFunctionBody((await parts()).up);
    for (const column of ["id", "tenant_id", "number", "created_by_account_id", "created_at", "responsible_account_id"]) {
      expect(body, column).toContain(`NEW.${column} IS DISTINCT FROM OLD.${column}`);
    }
    // A verificação de excluída vem antes de qualquer classificação da operação.
    const deleted = body.indexOf("IF OLD.deleted_at IS NOT NULL THEN RAISE EXCEPTION");
    expect(deleted).toBeGreaterThan(0);
    expect(deleted).toBeLessThan(body.indexOf("content_changed :="));
  });

  it("UPDATE: conteúdo só em DRAFT; arquivar com o status anterior REAL; desarquivar restaura exatamente; uma operação por instrução", async () => {
    const body = updateFunctionBody((await parts()).up);
    // Os 20 campos de conteúdo entram na comparação.
    for (const column of [
      "inspection_type_id", "inspection_date", "inspection_time", "location", "client_name", "client_document", "client_phone",
      "client_email", "plate", "chassis", "renavam", "brand", "model", "version", "color", "fuel", "manufacture_year",
      "model_year", "mileage", "situation",
    ]) {
      expect(body, column).toContain(`NEW.${column}`);
      expect(body, column).toContain(`OLD.${column}`);
    }
    expect(body).toContain("IF OLD.status IS DISTINCT FROM 'DRAFT' THEN RAISE EXCEPTION 'Só rascunho (DRAFT) pode ser editado.'");
    expect(body).toContain("IF NEW.status = 'ARCHIVED' AND OLD.status IN ('DRAFT', 'COMPLETED') THEN");
    expect(body).toContain("IF NEW.status_before_archive IS DISTINCT FROM OLD.status OR NEW.archived_at IS NULL THEN");
    expect(body).toContain("NEW.archived_at := now();");
    expect(body).toContain(
      "IF NEW.status IS DISTINCT FROM OLD.status_before_archive OR NEW.status_before_archive IS NOT NULL OR NEW.archived_at IS NOT NULL THEN",
    );
    expect(body).toContain("IF content_changed THEN RAISE EXCEPTION 'Mudança de status não pode alterar o conteúdo.'");
    expect(body).toContain("RAISE EXCEPTION 'Metadados de arquivamento só mudam ao arquivar ou desarquivar.'");
    expect(body).toContain("RAISE EXCEPTION 'Transição de status não permitida.'");
    expect(body).toContain("RAISE EXCEPTION 'Atualização sem alteração.'");
    expect(body).toContain("NEW.row_version := OLD.row_version + 1;");
    // Nenhum caminho direto para COMPLETED: a única atribuição de status vem do desarquivamento (comparação, não atribuição).
    expect(body).not.toMatch(/NEW\.status\s*:=/);
  });

  it("UPDATE: exclusão lógica só nos estados aprovados, sem mudar status/arquivamento/conteúdo", async () => {
    const body = updateFunctionBody((await parts()).up);
    expect(body).toContain(
      "IF content_changed OR status_changed OR archive_changed OR NEW.deleted_at IS NULL OR NEW.deleted_by_account_id IS NULL " +
        "OR NOT (OLD.status = 'DRAFT' OR (OLD.status = 'ARCHIVED' AND OLD.status_before_archive = 'DRAFT')) THEN",
    );
    expect(body).toContain("NEW.deleted_at := now();");
  });

  it("DELETE físico recusado por gatilho; TRUNCATE recusado nas três tabelas", async () => {
    const { up } = await parts();
    expect(up).toContain("CREATE TRIGGER inspections_before_delete BEFORE DELETE ON vistoria.inspections FOR EACH ROW EXECUTE FUNCTION vistoria.reject_physical_delete();");
    expect(up).toMatch(/CREATE FUNCTION vistoria\.reject_physical_delete\(\)[^$]*\$\$ BEGIN RAISE EXCEPTION '[^']+' USING ERRCODE = 'restrict_violation'; END; \$\$/);
    for (const table of ["inspections", "inspection_counters", "inspection_events"]) {
      expect(up, table).toContain(
        `CREATE TRIGGER ${table}_before_truncate BEFORE TRUNCATE ON vistoria.${table} FOR EACH STATEMENT EXECUTE FUNCTION vistoria.reject_truncate();`,
      );
    }
  });

  it("RLS: sem FOR ALL e sem DELETE; SELECT/INSERT/UPDATE por empresa em vistorias e contador; ENABLE/FORCE não são desligados", async () => {
    const { up } = await parts();
    expect(up).not.toMatch(/FOR ALL/i);
    expect(up).not.toMatch(/FOR DELETE/i);
    for (const table of ["inspections", "inspection_counters"]) {
      expect(up, table).toContain(`DROP POLICY ${table}_tenant_isolation ON vistoria.${table};`);
      expect(up, table).toContain(`CREATE POLICY ${table}_tenant_select ON vistoria.${table} FOR SELECT USING (${TENANT});`);
      expect(up, table).toContain(`CREATE POLICY ${table}_tenant_insert ON vistoria.${table} FOR INSERT WITH CHECK (${TENANT});`);
      expect(up, table).toContain(`CREATE POLICY ${table}_tenant_update ON vistoria.${table} FOR UPDATE USING (${TENANT}) WITH CHECK (${TENANT});`);
    }
    const commands = [...up.matchAll(/CREATE POLICY \w+ ON vistoria\.\w+ FOR (\w+)/g)].map((match) => match[1]);
    expect(commands.sort()).toEqual(["INSERT", "INSERT", "SELECT", "SELECT", "UPDATE", "UPDATE"]);
    expect(up).not.toMatch(/NO FORCE ROW LEVEL SECURITY|DISABLE ROW LEVEL SECURITY|DISABLE TRIGGER/i);
    expect(up).not.toMatch(/USING \(true\)|BYPASSRLS|SECURITY DEFINER/i);
    // Eventos continuam só com SELECT e INSERT (nenhuma política nova para eles).
    expect(up).not.toMatch(/CREATE POLICY \w+ ON vistoria\.inspection_events/);
  });

  it("eventos: cinco tipos; CHECK de formato com ELSE false e COALESCE; um evento por versão; coerência por gatilho", async () => {
    const { up } = await parts();
    expect(up).toContain("ADD CONSTRAINT inspection_events_event_check CHECK (event IN ('created', 'updated', 'archived', 'unarchived', 'deleted'))");
    const shape = up.slice(up.indexOf("ADD CONSTRAINT inspection_events_shape_check"), up.indexOf("ADD CONSTRAINT inspection_events_inspection_version_key"));
    expect(shape).toMatch(/CHECK \( COALESCE\( CASE event /);
    expect(shape).toMatch(/ELSE false END, false \) \)/);
    expect(shape).toContain("WHEN 'created' THEN from_status IS NULL AND to_status = 'DRAFT' AND row_version = 1");
    expect(shape).toContain("WHEN 'updated' THEN from_status = 'DRAFT' AND to_status = 'DRAFT' AND cardinality(changed_fields) > 0 AND row_version > 1");
    expect(shape).toContain(
      "WHEN 'archived' THEN from_status IN ('DRAFT', 'COMPLETED') AND to_status = 'ARCHIVED' AND cardinality(changed_fields) = 0 AND row_version > 1",
    );
    expect(shape).toContain(
      "WHEN 'unarchived' THEN from_status = 'ARCHIVED' AND to_status IN ('DRAFT', 'COMPLETED') AND cardinality(changed_fields) = 0 AND row_version > 1",
    );
    expect(shape).toContain(
      "WHEN 'deleted' THEN from_status IN ('DRAFT', 'ARCHIVED') AND to_status = from_status AND cardinality(changed_fields) = 0 AND row_version > 1",
    );
    expect(up).toContain("ADD CONSTRAINT inspection_events_inspection_version_key UNIQUE (tenant_id, inspection_id, row_version)");
    expect(up).toContain("CREATE TRIGGER inspection_events_before_insert BEFORE INSERT ON vistoria.inspection_events FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_events_before_insert();");
    expect(up).toContain("NEW.row_version IS DISTINCT FROM current_version");
    expect(up).toContain("NEW.to_status IS DISTINCT FROM current_status");
    expect(up).toContain("(NEW.event = 'deleted') IS DISTINCT FROM is_deleted");
    // A lista fechada de nomes de campos (changed_fields) da P1.4.4.3 continua: nada de valores nos eventos.
    expect(up).not.toMatch(/inspection_events_changed_fields_check/);
    expect(up).not.toMatch(/ADD COLUMN/i);
  });

  it("Up: nenhum comando de dados, nada de CASCADE, migration da P1.4.4.3 não é recriada", async () => {
    const { up } = await parts();
    expect(up).not.toMatch(/\bINSERT INTO\b|\bUPDATE\s+(vistoria|tenancy|iam)\.|\bDELETE FROM\b|\bTRUNCATE\s+(TABLE\s+)?(vistoria|tenancy|iam)\.|\bCOPY\b/i);
    expect(up).not.toMatch(/CASCADE/i);
    expect(up).not.toMatch(/CREATE TABLE|DROP TABLE/i);
  });

  it("Down: NO FORCE só para a verificação, guarda antes de qualquer mudança, FORCE restaurado; nada de dados nem CASCADE", async () => {
    const { down } = await parts();
    const guard = down.indexOf("DO $$ BEGIN IF EXISTS (SELECT 1 FROM vistoria.inspection_events WHERE event <> 'created')");
    expect(guard).toBeGreaterThan(0);
    expect(down).toContain("OR EXISTS (SELECT 1 FROM vistoria.inspections WHERE status = 'ARCHIVED' OR deleted_at IS NOT NULL) THEN RAISE EXCEPTION");
    for (const table of ["inspection_events", "inspections"]) {
      const noForce = down.indexOf(`ALTER TABLE vistoria.${table} NO FORCE ROW LEVEL SECURITY;`);
      const force = down.indexOf(`ALTER TABLE vistoria.${table} FORCE ROW LEVEL SECURITY;`);
      expect(noForce, table).toBeGreaterThanOrEqual(0);
      expect(guard, table).toBeGreaterThan(noForce);
      expect(force, table).toBeGreaterThan(guard);
    }
    // Toda mudança de estrutura vem depois da guarda.
    const firstChange = Math.min(
      ...["DROP TRIGGER", "DROP FUNCTION", "DROP POLICY", "DROP CONSTRAINT", "CREATE POLICY", "CREATE OR REPLACE FUNCTION"].map((text) => down.indexOf(text)),
    );
    expect(firstChange).toBeGreaterThan(guard);
    expect(down).not.toMatch(/CASCADE/i);
    expect(down).not.toMatch(/\bINSERT INTO\b|\bUPDATE\s+(vistoria|tenancy|iam)\.|\bDELETE FROM\b|\bTRUNCATE\b|\bCOPY\b/i);
  });

  it("Down: restaura políticas FOR ALL, CHECKs de eventos e o corpo da função da P1.4.4.3; remove gatilhos e funções novos", async () => {
    const { down } = await parts();
    for (const table of ["inspections", "inspection_counters"]) {
      for (const command of ["select", "insert", "update"]) {
        expect(down, `${table} ${command}`).toContain(`DROP POLICY ${table}_tenant_${command} ON vistoria.${table};`);
      }
      expect(down, table).toContain(`CREATE POLICY ${table}_tenant_isolation ON vistoria.${table} FOR ALL USING (${TENANT}) WITH CHECK (${TENANT});`);
    }
    expect(down).toContain("ADD CONSTRAINT inspection_events_event_check CHECK (event IN ('created'))");
    expect(down).toContain(
      "ADD CONSTRAINT inspection_events_shape_check CHECK ( CASE event WHEN 'created' THEN from_status IS NULL AND to_status = 'DRAFT' AND row_version = 1 END );",
    );
    expect(down).toContain("DROP CONSTRAINT inspection_events_inspection_version_key");
    for (const trigger of [
      "inspection_events_before_insert ON vistoria.inspection_events",
      "inspection_events_before_truncate ON vistoria.inspection_events",
      "inspection_counters_before_truncate ON vistoria.inspection_counters",
      "inspections_before_truncate ON vistoria.inspections",
      "inspections_before_delete ON vistoria.inspections",
    ]) {
      expect(down, trigger).toContain(`DROP TRIGGER ${trigger};`);
    }
    for (const fn of ["inspection_events_before_insert", "reject_truncate", "reject_physical_delete"]) {
      expect(down, fn).toContain(`DROP FUNCTION vistoria.${fn}();`);
    }

    // O corpo restaurado é IDÊNTICO ao da migration da P1.4.4.3.
    const files = await listMigrationFiles();
    const original = files.find((name) => name.endsWith("_create-vistoria-inspections"))!;
    const originalUp = executable(readFileSync(path.join(MIGRATIONS_DIR, `${original}.sql`), "utf8").split(/^\s*--[\s-]*down\s+migration/im)[0]!);
    const originalStart = originalUp.indexOf("CREATE FUNCTION vistoria.inspections_before_update()");
    const originalOpen = originalUp.indexOf("$$", originalStart);
    const originalBody = originalUp.slice(originalOpen + 2, originalUp.indexOf("$$", originalOpen + 2));
    expect(updateFunctionBody(down)).toBe(originalBody);
  });
});
