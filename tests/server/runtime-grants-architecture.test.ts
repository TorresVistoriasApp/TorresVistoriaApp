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
 *
 * ÚNICA exceção (P1.7.4, decisão aprovada): a migration da validação pública do laudo cria UMA função SECURITY
 * DEFINER, transfere-a (OWNER TO) ao grupo torres_laudo_verifier e concede EXECUTE dela a torres_runtime. As regras
 * dessa exceção estão no último `describe` deste arquivo.
 *
 * Segunda exceção (Bloco 3C): enforce-mfa-reset-retention usa SECURITY DEFINER em DUAS funções de gatilho, sem OWNER TO nem
 * EXECUTE para ninguém, para eliminar vencidos sem dar DELETE à API. As regras do corpo delas estão em
 * admin-mfa-reset-migrations.test.ts. Nenhuma outra migration pode usar o mesmo.
 */

/** Tabelas sem nenhum privilégio para a API, de propósito. */
const NOT_GRANTED: Readonly<Record<string, string>> = Object.freeze({
  "iam.admin_operations": "trilha das operações administrativas: só o dono do banco lê e grava",
  "iam.one_time_tokens": "sem uso no código da API; o fluxo que a usar concede o necessário na sua migration",
});

/** P1.7.4: a migration da exceção e o único EXECUTE concedido a torres_runtime. */
const VERIFICATION_MIGRATION = "_create-vistoria-laudo-verification";
/** Bloco 3C: as duas únicas funções de gatilho SECURITY DEFINER, com a assinatura exata. */
const RETENTION_MIGRATION = "_enforce-mfa-reset-retention";
const RETENTION_DEFINERS = ["iam.auth_attempts_expired_purge", "iam.mfa_challenges_expired_purge"].map(
  (name) => `CREATE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp`,
);
const VERIFICATION_FUNCTION = "vistoria.verify_laudo_code(text)";
const isFunctionGrant = (targets: string) => /^FUNCTION\b/i.test(targets);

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
          .filter((grant) => !/^SCHEMA\b/i.test(grant.targets) && !isFunctionGrant(grant.targets))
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
        // Função: só o EXECUTE da validação pública do laudo, só na migration dela (P1.7.4).
        if (isFunctionGrant(grant.targets)) {
          expect(name.endsWith(VERIFICATION_MIGRATION), label).toBe(true);
          expect(`${grant.privileges} ON ${grant.targets}`, label).toBe(`EXECUTE ON FUNCTION ${VERIFICATION_FUNCTION}`);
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
      expect(text, name).not.toMatch(/\b(CREATE|ALTER|DROP)\s+(ROLE|USER|GROUP)\b/i);
      // GRANT de papel (pertencimento): só no provisionamento manual, nunca aqui.
      expect(text, name).not.toMatch(/\bGRANT\s+[a-z_]+\s+TO\s+/i);
      // Exceção única (P1.7.4), com as regras próprias no último describe.
      if (name.endsWith(VERIFICATION_MIGRATION)) continue;
      expect(text, name).not.toMatch(/\bOWNER\s+TO\b/i);
      if (name.endsWith(RETENTION_MIGRATION)) for (const definer of RETENTION_DEFINERS) expect(up.split(definer), definer).toHaveLength(2);
      const rest = name.endsWith(RETENTION_MIGRATION) ? RETENTION_DEFINERS.reduce((sql, definer) => sql.replace(definer, ""), text) : text;
      expect(rest, name).not.toMatch(/\bSECURITY\s+DEFINER\b/i);
      expect(text, name).not.toMatch(/\bSET\s+(LOCAL\s+)?ROLE\b/i);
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

describe("exceção única: validação pública do laudo (P1.7.4, create-vistoria-laudo-verification)", () => {
  const VERIFIER = "torres_laudo_verifier";
  const FUNCTION = VERIFICATION_FUNCTION;
  const VERIFIER_GRANTS = [
    "USAGE ON SCHEMA tenancy, vistoria",
    "SELECT (tenant_id, inspection_id, laudo_number, verification_code, object_key, size_bytes, sha256, issued_at) ON vistoria.inspection_laudos",
    "SELECT (tenant_id, id, inspection_date, deleted_at) ON vistoria.inspections",
    "SELECT (id, display_name) ON tenancy.tenants",
  ];

  async function migration() {
    const all = (await migrations()).filter(({ name }) => name.endsWith(VERIFICATION_MIGRATION));
    expect(all).toHaveLength(1);
    return all[0]!;
  }
  const grantsTo = (sql: string, verb: "GRANT" | "REVOKE", role: string) =>
    [...sql.matchAll(new RegExp(`${verb} ([^;]+?) ON ([^;]+?) ${verb === "GRANT" ? "TO" : "FROM"} ${role};`, "g"))].map((m) => `${m[1]} ON ${m[2]}`);
  const count = (text: string, pattern: RegExp) => [...text.matchAll(new RegExp(pattern.source, "gi"))].length;

  it("confere o papel dono ANTES de qualquer alteração: existe, NOLOGIN, sem atributos, sem pertencimento, assumível pelas migrations", async () => {
    const { up } = await migration();
    const guard = up.search(new RegExp(`rolname = '${VERIFIER}'`));
    expect(guard).toBeGreaterThan(-1);
    for (const statement of [/\bGRANT\b/, /\bCREATE POLICY\b/, /\bCREATE FUNCTION\b/, /\bALTER FUNCTION\b/]) {
      expect(guard, String(statement)).toBeLessThan(up.search(statement));
    }
    for (const attribute of ["rolcanlogin", "rolsuper", "rolbypassrls", "rolcreatedb", "rolcreaterole", "rolreplication"]) {
      expect(up, attribute).toContain(`verifier_role.${attribute}`);
    }
    expect(up).toContain("pg_catalog.pg_auth_members m WHERE m.member = verifier_role.oid");
    expect(up).toContain("pg_catalog.pg_has_role(current_user, verifier_role.oid, 'SET')");
    expect(up).toContain("r.rolname = 'torres_runtime' AND pg_catalog.pg_has_role(r.oid, verifier_role.oid, 'MEMBER')");
  });

  it("uma única função SECURITY DEFINER: só leitura, search_path fixo, igualdade exata, só os campos previstos", async () => {
    const { up } = await migration();
    expect(count(up, /\bSECURITY\s+DEFINER\b/)).toBe(1);
    expect(count(up, /\bCREATE (OR REPLACE )?FUNCTION\b/)).toBe(1);
    const definition = up.slice(up.indexOf("CREATE FUNCTION vistoria.verify_laudo_code(p_code text)"), up.indexOf("COMMENT ON FUNCTION"));
    expect(definition).toMatch(
      /^CREATE FUNCTION vistoria\.verify_laudo_code\(p_code text\) RETURNS TABLE \( laudo_number text, issued_at timestamptz, company_name text, inspection_date date, object_key text, size_bytes integer, sha256 text \) LANGUAGE sql STABLE STRICT SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS \$\$/,
    );
    const body = definition.slice(definition.indexOf("$$") + 2, definition.lastIndexOf("$$"));
    expect(body.trim()).toBe(
      "SELECT l.laudo_number, l.issued_at, t.display_name, i.inspection_date, l.object_key, l.size_bytes, l.sha256 " +
        "FROM vistoria.inspection_laudos l JOIN vistoria.inspections i ON i.tenant_id = l.tenant_id AND i.id = l.inspection_id " +
        "JOIN tenancy.tenants t ON t.id = l.tenant_id WHERE l.verification_code = p_code AND i.deleted_at IS NULL",
    );
    // Nada de SQL dinâmico, escrita ou padrão (LIKE/regex) no corpo.
    expect(body).not.toMatch(/\b(EXECUTE|format|INSERT|UPDATE|DELETE|LIKE|ILIKE|SIMILAR)\b|~/i);
  });

  it("EXECUTE só para torres_runtime (PUBLIC revogado) ANTES da transferência; CREATE no esquema só em volta do OWNER TO", async () => {
    const { up } = await migration();
    const revokePublic = up.indexOf(`REVOKE ALL ON FUNCTION ${FUNCTION} FROM PUBLIC;`);
    const grantRuntime = up.indexOf(`GRANT EXECUTE ON FUNCTION ${FUNCTION} TO torres_runtime;`);
    const transfer = `GRANT CREATE ON SCHEMA vistoria TO ${VERIFIER}; ALTER FUNCTION ${FUNCTION} OWNER TO ${VERIFIER}; REVOKE CREATE ON SCHEMA vistoria FROM ${VERIFIER};`;
    expect(revokePublic).toBeGreaterThan(-1);
    expect(grantRuntime).toBeGreaterThan(revokePublic);
    expect(up.indexOf(transfer)).toBeGreaterThan(grantRuntime);
    expect(count(up, /\bOWNER\s+TO\b/)).toBe(1);
    expect(count(up, /\bGRANT EXECUTE\b/)).toBe(1);
    expect(count(up, /\bGRANT CREATE\b/)).toBe(1);
    // Depois da transferência, mais nada é alterado.
    expect(up.slice(up.indexOf(transfer) + transfer.length).trim()).toBe("");
  });

  it("papel dono: só USAGE e SELECT por coluna (mais o CREATE transitório) e só políticas de leitura exclusivas dele", async () => {
    const { up } = await migration();
    expect(grantsTo(up, "GRANT", VERIFIER)).toEqual([...VERIFIER_GRANTS, "CREATE ON SCHEMA vistoria"]);
    expect(grantsTo(up, "REVOKE", VERIFIER)).toEqual(["CREATE ON SCHEMA vistoria"]);
    const policies = [...up.matchAll(/CREATE POLICY (\w+) ON ([\w.]+) FOR (\w+) TO (\w+) USING/g)].map((m) => m.slice(1).join(" "));
    expect(policies).toEqual([
      `inspection_laudos_verifier_select vistoria.inspection_laudos SELECT ${VERIFIER}`,
      `inspections_verifier_select vistoria.inspections SELECT ${VERIFIER}`,
    ]);
    expect(count(up, /\bCREATE POLICY\b/)).toBe(2);
    // Vistorias: só as que têm laudo.
    expect(up).toContain(
      "USING (EXISTS ( SELECT 1 FROM vistoria.inspection_laudos l WHERE l.tenant_id = inspections.tenant_id AND l.inspection_id = inspections.id ));",
    );
    expect(up).not.toMatch(/ROW LEVEL SECURITY|DISABLE TRIGGER|\bALTER TABLE\b|\bALTER POLICY\b|\bDROP POLICY\b/i);
  });

  it("Down: o dono remove a função; saem as políticas e exatamente os privilégios concedidos; o papel fica", async () => {
    const { up, down } = await migration();
    expect(down.trim()).toMatch(new RegExp(`^SET LOCAL ROLE ${VERIFIER}; DROP FUNCTION vistoria\\.verify_laudo_code\\(text\\); RESET ROLE;`));
    expect(count(down, /\bSET\s+(LOCAL\s+)?ROLE\b/)).toBe(1);
    expect(down).toContain("DROP POLICY inspections_verifier_select ON vistoria.inspections;");
    expect(down).toContain("DROP POLICY inspection_laudos_verifier_select ON vistoria.inspection_laudos;");
    expect(count(down, /\bDROP POLICY\b/)).toBe(2);
    expect(grantsTo(down, "REVOKE", VERIFIER).sort()).toEqual([...VERIFIER_GRANTS].sort());
    expect(grantsTo(down, "GRANT", VERIFIER)).toEqual([]);
    expect(`${up} ${down}`).not.toMatch(/\bCASCADE\b/i);
    expect(down).not.toMatch(/\bSECURITY\s+DEFINER\b|\bOWNER\s+TO\b|\bCREATE\b/i);
  });
});
