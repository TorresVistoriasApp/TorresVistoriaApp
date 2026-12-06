import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.3.4B — verificações ESTÁTICAS da migration de tenants, memberships e
 * platform_admins (texto do SQL; nenhuma conexão é aberta). O comportamento
 * real no PostgreSQL fica em tenancy-migration.integration.test.ts.
 */

const NAME = "create-tenancy-memberships-platform-admins";

/** Remove linhas de comentário `--` (comentários documentam, não executam). */
const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");

/**
 * Comandos separados por `;`. Corpos `$$ ... $$` (função e blocos DO, com `;`
 * internos) viram marcadores `$BODY_n$`; os corpos dos blocos DO vêm à parte.
 */
function splitStatements(sql: string): { statements: string[]; doBlocks: string[] } {
  const bodies: string[] = [];
  const replaced = sql.replace(/\$\$[\s\S]*?\$\$/g, (body) => {
    bodies.push(body);
    return `$BODY_${bodies.length - 1}$`;
  });
  const statements = replaced
    .split(";")
    .map((statement) => statement.replace(/\s+/g, " ").trim())
    .filter(Boolean);
  const doBlocks = statements
    .filter((statement) => statement.startsWith("DO "))
    .map((statement) => bodies[Number(/\$BODY_(\d+)\$/.exec(statement)![1])]!);
  return { statements, doBlocks };
}

/** Valores de um `CHECK (coluna IN (...))` nomeado. */
function checkValues(sql: string, constraint: string): string[] {
  const match = new RegExp(`CONSTRAINT ${constraint} CHECK \\(\\w+ IN \\(([^)]*)\\)\\)`).exec(sql);
  if (!match) throw new Error(`CHECK ${constraint} não encontrado`);
  return match[1]!.split(",").map((value) => value.trim().replace(/^'|'$/g, ""));
}

let up = "";
let down = "";
let upStatements: string[] = [];
let downStatements: string[] = [];
let upDo: string[] = [];
let downDo: string[] = [];

beforeAll(async () => {
  const file = (await listMigrationFiles()).find((name) => name.endsWith(`_${NAME}`));
  expect(file).toBeDefined();
  const sql = await readFile(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8");
  const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
  up = executable(sql.slice(0, downAt));
  down = executable(sql.slice(downAt));
  ({ statements: upStatements, doBlocks: upDo } = splitStatements(up));
  ({ statements: downStatements, doBlocks: downDo } = splitStatements(down));
});

describe("migration tenancy/memberships/platform_admins: ordem e escopo", () => {
  it("vem depois de create-iam-schema e add-session-family", async () => {
    const files = await listMigrationFiles();
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    expect(index(NAME)).toBeGreaterThan(index("add-session-family"));
    expect(index("add-session-family")).toBeGreaterThan(index("create-iam-schema"));
  });

  it("não insere nem altera dados: sem empresa, vínculo ou administrador inicial", () => {
    for (const statement of [...upStatements, ...downStatements]) {
      expect(statement).not.toMatch(/^(INSERT|COPY|UPDATE|DELETE|TRUNCATE|MERGE|WITH)\b/i);
    }
    expect(`${up}\n${down}`).not.toMatch(/\bINSERT\s+INTO\b/i);
    // Os blocos DO só verificam e abortam.
    for (const block of [...upDo, ...downDo]) {
      expect(block).toMatch(/IF EXISTS \(SELECT 1 FROM/);
      expect(block).toMatch(/RAISE EXCEPTION/);
      expect(block).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE)\b/i);
    }
  });

  it("sem GRANT, SECURITY DEFINER, RLS ou CASCADE", () => {
    for (const sql of [up, down]) {
      expect(sql).not.toMatch(/\bGRANT\b|SECURITY DEFINER|ROW LEVEL SECURITY|CREATE POLICY|\bCASCADE\b|SET NULL/i);
    }
  });

  it("não altera colunas nem CHECKs existentes de iam.sessions", () => {
    const sessionChanges = upStatements.filter((statement) => /ALTER TABLE iam\.sessions/.test(statement));
    expect(sessionChanges).toHaveLength(1);
    expect(sessionChanges[0]).toMatch(/^ALTER TABLE iam\.sessions ADD CONSTRAINT sessions_active_membership_fkey FOREIGN KEY/);
    expect(up).not.toMatch(/ALTER COLUMN|SET NOT NULL|DROP CONSTRAINT|sessions_tenant_principal_check/);
  });
});

describe("estruturas", () => {
  it("tenancy.tenants: id e status sem default, só status e datas", () => {
    const table = /CREATE TABLE tenancy\.tenants \(([\s\S]*?)\n\);/.exec(up)![1]!;
    const columns = table
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => /^[a-z_]+\s/.test(line))
      .map((line) => line.split(/\s+/)[0]);
    expect(columns).toEqual(["id", "status", "created_at", "updated_at"]);
    expect(table).toMatch(/id\s+uuid\s+PRIMARY KEY,/);
    expect(table).not.toMatch(/id\s+uuid\s+PRIMARY KEY DEFAULT/);
    // Status inicial sempre explícito (P1.3.4B.1): NOT NULL, sem DEFAULT.
    expect(table).toMatch(/\n\s+status\s+text\s+NOT NULL,\n/);
    const statusLine = table.split("\n").find((line) => /^\s+status\s/.test(line))!;
    expect(statusLine).not.toMatch(/DEFAULT/i);
    expect(checkValues(up, "tenants_status_check")).toEqual(["trial", "active", "suspended", "canceled"]);
  });

  it("iam.memberships: papéis, status, unicidade e FKs RESTRICT", () => {
    expect(checkValues(up, "memberships_role_check")).toEqual(["SUPER_ADMIN", "INSPECTOR"]);
    expect(checkValues(up, "memberships_status_check")).toEqual(["active", "suspended", "revoked"]);
    expect(up).toMatch(/CONSTRAINT memberships_account_tenant_key UNIQUE \(account_id, tenant_id\)/);
    expect(up).toMatch(
      /CONSTRAINT memberships_account_id_fkey\s+FOREIGN KEY \(account_id\) REFERENCES iam\.accounts \(id\) ON DELETE RESTRICT/,
    );
    expect(up).toMatch(
      /CONSTRAINT memberships_tenant_id_fkey\s+FOREIGN KEY \(tenant_id\) REFERENCES tenancy\.tenants \(id\) ON DELETE RESTRICT/,
    );
    expect(up).toMatch(/CREATE INDEX memberships_tenant_idx ON iam\.memberships \(tenant_id\)/);
    // Status de acesso sem default: concessão sempre explícita.
    expect(up).toMatch(/\n\s+role\s+text\s+NOT NULL,\n\s+status\s+text\s+NOT NULL,/);
  });

  it("iam.platform_admins: status, revogação consistente, granted_by opcional e sem autoconcessão", () => {
    expect(checkValues(up, "platform_admins_status_check")).toEqual(["active", "revoked"]);
    expect(up).toMatch(/CONSTRAINT platform_admins_revocation_check CHECK \(\(status = 'revoked'\) = \(revoked_at IS NOT NULL\)\)/);
    expect(up).toMatch(/CONSTRAINT platform_admins_not_self_granted_check CHECK \(granted_by IS NULL OR granted_by <> account_id\)/);
    expect(up).toMatch(/account_id uuid\s+PRIMARY KEY,/);
    expect(up).toMatch(/granted_by uuid,/);
    for (const fk of ["platform_admins_account_id_fkey", "platform_admins_granted_by_fkey"]) {
      expect(up).toMatch(new RegExp(`CONSTRAINT ${fk}\\s+FOREIGN KEY \\(\\w+\\) REFERENCES iam\\.accounts \\(id\\) ON DELETE RESTRICT`));
    }
  });

  it("todas as FKs criadas são ON DELETE RESTRICT", () => {
    const foreignKeys = up.match(/FOREIGN KEY[\s\S]*?(?=,\n|;)/g) ?? [];
    expect(foreignKeys).toHaveLength(5);
    for (const fk of foreignKeys) expect(fk, fk).toMatch(/ON DELETE RESTRICT$/);
  });

  it("FK composta de sessões: (account_id, active_tenant_id) → memberships (account_id, tenant_id), precedida de trava e verificação", () => {
    expect(up).toMatch(
      /FOREIGN KEY \(account_id, active_tenant_id\)\s+REFERENCES iam\.memberships \(account_id, tenant_id\)\s+ON DELETE RESTRICT/,
    );
    // Sem MATCH FULL: active_tenant_id NULL continua aceito.
    expect(up).not.toMatch(/MATCH FULL/);
    const lockAt = upStatements.findIndex((s) => s === "LOCK TABLE iam.sessions IN SHARE ROW EXCLUSIVE MODE");
    const checkAt = upStatements.findIndex((s) => s.startsWith("DO "));
    const fkAt = upStatements.findIndex((s) => s.includes("sessions_active_membership_fkey FOREIGN KEY"));
    expect(lockAt).toBeGreaterThan(-1);
    expect(checkAt).toBeGreaterThan(lockAt);
    expect(fkAt).toBeGreaterThan(checkAt);
    expect(upDo[0]).toMatch(/FROM iam\.sessions WHERE active_tenant_id IS NOT NULL/);
  });
});

describe("Down", () => {
  it("trava as quatro tabelas e verifica dados ANTES de qualquer alteração", () => {
    expect(downStatements[0]).toBe(
      "LOCK TABLE iam.sessions, iam.platform_admins, iam.memberships, tenancy.tenants IN ACCESS EXCLUSIVE MODE",
    );
    expect(downStatements[1]).toMatch(/^DO \$BODY_\d+\$$/);
    for (const table of ["tenancy.tenants", "iam.memberships", "iam.platform_admins"]) {
      expect(downDo[0]).toContain(`EXISTS (SELECT 1 FROM ${table})`);
    }
    expect(downDo[0]).toMatch(/Rollback de create-tenancy-memberships-platform-admins interrompido: .*Decisão manual necessária/);
  });

  it("remove exatamente o que o Up criou, em ordem de dependência", () => {
    expect(downStatements.slice(2)).toEqual([
      "COMMENT ON COLUMN iam.sessions.active_tenant_id IS NULL",
      "DROP INDEX iam.sessions_account_tenant_idx",
      "ALTER TABLE iam.sessions DROP CONSTRAINT sessions_active_membership_fkey",
      "DROP TABLE iam.platform_admins",
      "DROP TABLE iam.memberships",
      "DROP TABLE tenancy.tenants",
      "DROP FUNCTION tenancy.set_updated_at()",
      "DROP SCHEMA tenancy",
    ]);
  });

  it("cada objeto criado no Up tem remoção correspondente no Down", () => {
    const created = [
      ...[...up.matchAll(/CREATE TABLE (\S+)/g)].map((m) => `DROP TABLE ${m[1]}`),
      ...[...up.matchAll(/CREATE SCHEMA (\w+)/g)].map((m) => `DROP SCHEMA ${m[1]}`),
      ...[...up.matchAll(/CREATE FUNCTION (\S+)\(\)/g)].map((m) => `DROP FUNCTION ${m[1]}()`),
      ...[...up.matchAll(/CREATE INDEX (\w+)\s+ON (\w+)\./g)]
        // Índices de tabelas criadas aqui somem com a tabela; só os de tabelas existentes precisam de DROP.
        .filter((m) => m[2] === "iam" && /^sessions_/.test(m[1]!))
        .map((m) => `DROP INDEX iam.${m[1]}`),
    ];
    // 3 tabelas + esquema + função + índice em iam.sessions (a FK é verificada no teste anterior).
    expect(created).toHaveLength(6);
    for (const statement of created) expect(downStatements, statement).toContain(statement);
  });
});
