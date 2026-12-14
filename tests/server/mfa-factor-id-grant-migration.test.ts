import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.5.2.3 — migration grant-runtime-mfa-factor-id pelo TEXTO (sem banco): concede ao papel de execução
 * SÓ o INSERT da coluna `id` de iam.mfa_totp_factors (a API precisa do id do fator antes de cifrar o
 * segredo, cujo AAD inclui o fator). O efeito real no PostgreSQL é verificado em
 * mfa-service.integration.test.ts.
 */

const NAME = "grant-runtime-mfa-factor-id";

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

describe("migration grant-runtime-mfa-factor-id (texto, sem banco)", () => {
  it("existe uma única vez, depois de create-iam-mfa", async () => {
    const { files, file } = await parts();
    expect(files.filter((name) => name.endsWith(`_${NAME}`))).toEqual([file]);
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    expect(index(NAME)).toBeGreaterThan(index("create-iam-mfa"));
    expect(index("create-iam-mfa")).toBeGreaterThan(-1);
  });

  it("Up: confere torres_runtime antes de conceder e concede SÓ INSERT (id) em iam.mfa_totp_factors", async () => {
    const { up } = await parts();
    const guard = up.search(/rolname = 'torres_runtime'/);
    const grant = up.indexOf("GRANT INSERT (id) ON iam.mfa_totp_factors TO torres_runtime;");
    expect(guard).toBeGreaterThan(-1);
    expect(grant).toBeGreaterThan(guard);
    // Nenhuma outra concessão, estrutura ou dado.
    expect([...up.matchAll(/\bGRANT\b/g)]).toHaveLength(1);
    expect(up).not.toMatch(/\b(UPDATE|DELETE|TRUNCATE|REFERENCES|TRIGGER|ALL)\b[^;]*\bON\b/i);
    expect(up).not.toMatch(/\b(CREATE|ALTER|DROP)\s+(TABLE|FUNCTION|TRIGGER|INDEX|ROLE)\b/i);
    expect(up).not.toMatch(/\b(INSERT INTO|DELETE FROM|SECURITY DEFINER|TO PUBLIC|WITH GRANT OPTION)\b/i);
  });

  it("Down: revoga exatamente o que o Up concedeu, sem CASCADE", async () => {
    const { down } = await parts();
    expect(down).toBe("REVOKE INSERT (id) ON iam.mfa_totp_factors FROM torres_runtime;");
    expect(down).not.toMatch(/\bCASCADE\b/i);
  });
});
