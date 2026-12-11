import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.5.1 — privilégios do papel de execução (`torres_runtime`) pelo TEXTO das migrations, sem banco.
 *
 * Regras cobradas de TODA migration (atuais e futuras):
 * - toda tabela criada nos esquemas da aplicação recebe GRANT explícito para torres_runtime, salvo as
 *   exceções listadas e justificadas abaixo (uma tabela nova sem decisão faz este teste falhar);
 * - nada de ALL PRIVILEGES, DELETE, TRUNCATE, REFERENCES, TRIGGER, CREATE, GRANT OPTION, ALTER DEFAULT
 *   PRIVILEGES, OWNER TO, nem GRANT de papel (membership) para torres_runtime;
 * - nenhum GRANT para PUBLIC e nenhuma criação/alteração de papel (CREATE/ALTER/DROP ROLE): papéis são
 *   provisionados fora das migrations.
 */

/** Tabelas sem nenhum privilégio para a API, de propósito. */
const NOT_GRANTED: Readonly<Record<string, string>> = Object.freeze({
  "iam.one_time_tokens": "sem uso no código da API; o fluxo que a usar concede o necessário na sua migration",
});

const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .replace(/\s+/g, " ");

async function migrations() {
  const files = await listMigrationFiles();
  return files.map((name) => {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8");
    const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
    return { name, up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
  });
}

/** GRANTs (não de papel) para torres_runtime: privilégios e alvos. */
function runtimeGrants(up: string) {
  return [...up.matchAll(/GRANT ([^;]+?) ON ([^;]+?) TO torres_runtime\b([^;]*);/gi)].map((match) => ({
    privileges: match[1]!.trim(),
    targets: match[2]!.trim(),
    rest: match[3]!.trim(),
  }));
}

describe("privilégios do papel de execução (torres_runtime) nas migrations", () => {
  it("existe a migration de privilégios, depois de todas as que criam as tabelas atuais", async () => {
    const files = await listMigrationFiles();
    const grants = files.findIndex((name) => name.endsWith("_grant-runtime-role-privileges"));
    expect(grants).toBeGreaterThan(-1);
    expect(files.findIndex((name) => name.endsWith("_add-vistoria-inspection-lifecycle"))).toBeLessThan(grants);
  });

  it("toda tabela da aplicação recebe GRANT explícito (ou está na lista de exceções justificadas)", async () => {
    const all = await migrations();
    const created = new Set(
      all.flatMap(({ up }) => [...up.matchAll(/CREATE TABLE (iam|tenancy|vistoria)\.([a-z_]+)/gi)].map((m) => `${m[1]}.${m[2]}`.toLowerCase())),
    );
    const granted = new Set(
      all.flatMap(({ up }) =>
        runtimeGrants(up)
          .filter((grant) => !/^SCHEMA\b/i.test(grant.targets))
          .flatMap((grant) => grant.targets.replace(/^TABLE\s+/i, "").split(",").map((target) => target.trim().toLowerCase())),
      ),
    );
    expect(created.size).toBeGreaterThan(0);
    const missing = [...created].filter((table) => !granted.has(table) && !(table in NOT_GRANTED));
    expect(missing, "tabela nova sem decisão de privilégio para torres_runtime").toEqual([]);
    for (const table of Object.keys(NOT_GRANTED)) {
      expect(created.has(table), table).toBe(true);
      expect(granted.has(table), `${table} está nas exceções mas recebeu GRANT`).toBe(false);
    }
    for (const table of granted) expect(created.has(table), `GRANT para tabela desconhecida: ${table}`).toBe(true);
  });

  it("só SELECT, INSERT, UPDATE (inclusive por coluna) e USAGE de esquema; sem GRANT OPTION", async () => {
    for (const { name, up } of await migrations()) {
      for (const grant of runtimeGrants(up)) {
        const label = `${name}: GRANT ${grant.privileges} ON ${grant.targets}`;
        expect(grant.rest, label).toBe("");
        if (/^SCHEMA\b/i.test(grant.targets)) {
          expect(grant.privileges, label).toBe("USAGE");
          continue;
        }
        const privileges = grant.privileges.replace(/\([^)]*\)/g, "").split(",").map((item) => item.trim().toUpperCase());
        for (const privilege of privileges) expect(["SELECT", "INSERT", "UPDATE"], label).toContain(privilege);
      }
    }
  });

  it("nada administrativo, amplo ou para PUBLIC; papéis nunca são criados ou alterados por migration", async () => {
    for (const { name, up, down } of await migrations()) {
      const text = `${up} ${down}`;
      expect(text, name).not.toMatch(/\bGRANT\s+ALL\b/i);
      expect(text, name).not.toMatch(/\bTO\s+PUBLIC\b/i);
      expect(text, name).not.toMatch(/\bWITH\s+GRANT\s+OPTION\b/i);
      expect(text, name).not.toMatch(/\bALTER\s+DEFAULT\s+PRIVILEGES\b/i);
      expect(text, name).not.toMatch(/\bOWNER\s+TO\b/i);
      expect(text, name).not.toMatch(/\b(CREATE|ALTER|DROP)\s+(ROLE|USER|GROUP)\b/i);
      expect(text, name).not.toMatch(/\bSECURITY\s+DEFINER\b/i);
      // GRANT de papel (pertencimento): só no provisionamento manual, nunca aqui.
      expect(text, name).not.toMatch(/\bGRANT\s+[a-z_]+\s+TO\s+/i);
    }
  });

  it("Up confere o papel ANTES de conceder; Down revoga exatamente as mesmas tabelas e não remove o papel", async () => {
    const migration = (await migrations()).find(({ name }) => name.endsWith("_grant-runtime-role-privileges"))!;
    const firstGrant = migration.up.search(/\bGRANT\b/);
    const guard = migration.up.search(/rolname = 'torres_runtime'/);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(firstGrant);
    for (const attribute of ["rolcanlogin", "rolsuper", "rolbypassrls", "rolcreatedb", "rolcreaterole", "rolreplication"]) {
      expect(migration.up, attribute).toContain(`runtime_role.${attribute}`);
    }
    expect(migration.up).toContain("pg_catalog.pg_auth_members m WHERE m.member = runtime_role.oid");

    const grantedTables = new Set(
      runtimeGrants(migration.up)
        .filter((grant) => !/^SCHEMA\b/i.test(grant.targets))
        .map((grant) => grant.targets.toLowerCase()),
    );
    const revokedTables = new Set([...migration.down.matchAll(/REVOKE ALL ON ([a-z_]+\.[a-z_]+) FROM torres_runtime;/gi)].map((m) => m[1]!.toLowerCase()));
    expect(revokedTables).toEqual(grantedTables);
    expect(migration.down).toContain("REVOKE USAGE ON SCHEMA iam, tenancy, vistoria FROM torres_runtime;");
    expect(migration.down).not.toMatch(/\bCASCADE\b/i);
  });

  it("privilégios exatos da API (levantados das consultas atuais em server/src)", async () => {
    const migration = (await migrations()).find(({ name }) => name.endsWith("_grant-runtime-role-privileges"))!;
    const grants = runtimeGrants(migration.up).map((grant) => `${grant.privileges} ON ${grant.targets}`);
    expect(grants).toEqual([
      "USAGE ON SCHEMA iam, tenancy, vistoria",
      "SELECT ON iam.accounts",
      "UPDATE (password_hash, password_algo) ON iam.accounts",
      "SELECT, INSERT ON iam.sessions",
      "UPDATE (last_seen_at, idle_expires_at, revoked_at, revoked_reason) ON iam.sessions",
      "SELECT ON iam.memberships",
      "SELECT ON iam.platform_admins",
      "INSERT ON iam.auth_events",
      "SELECT (id) ON iam.auth_events",
      "SELECT, INSERT ON iam.auth_attempts",
      "UPDATE (attempt_count, last_attempt_at) ON iam.auth_attempts",
      "SELECT ON tenancy.tenants",
      "SELECT ON vistoria.inspection_types",
      "SELECT, INSERT ON vistoria.inspection_counters",
      "UPDATE (last_number, updated_at) ON vistoria.inspection_counters",
      "SELECT, INSERT, UPDATE ON vistoria.inspections",
      "INSERT ON vistoria.inspection_events",
    ]);
  });
});
