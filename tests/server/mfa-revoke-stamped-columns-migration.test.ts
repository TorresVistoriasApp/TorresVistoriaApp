import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.5.2.3 — migration revoke-runtime-mfa-stamped-columns pelo TEXTO (sem banco): retira do papel de
 * execução os UPDATEs por coluna que a API não usa mais. O efeito real (privilégios efetivos, 42501 e os
 * fluxos ainda funcionando) está em mfa-service.integration.test.ts.
 */

const NAME = "revoke-runtime-mfa-stamped-columns";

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

const REVOKES = [
  "REVOKE UPDATE (confirmed_at, last_used_at, disabled_at) ON iam.mfa_totp_factors FROM torres_runtime;",
  "REVOKE UPDATE (revoked_at) ON iam.mfa_recovery_codes FROM torres_runtime;",
];

describe("migration revoke-runtime-mfa-stamped-columns (texto, sem banco)", () => {
  it("existe uma única vez, depois das migrations do MFA", async () => {
    const { files, file } = await parts();
    expect(files.filter((name) => name.endsWith(`_${NAME}`))).toEqual([file]);
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    for (const previous of ["create-iam-mfa", "grant-runtime-mfa-factor-id", "add-mfa-factor-retention-guard"]) {
      expect(index(NAME), previous).toBeGreaterThan(index(previous));
    }
  });

  it("Up: confere torres_runtime e revoga SÓ as quatro colunas carimbadas, sem conceder nada", async () => {
    const { up } = await parts();
    const guard = up.search(/rolname = 'torres_runtime'/);
    expect(guard).toBeGreaterThan(-1);
    for (const revoke of REVOKES) expect(up.indexOf(revoke), revoke).toBeGreaterThan(guard);
    expect([...up.matchAll(/\bREVOKE\b/g)]).toHaveLength(2);
    expect(up).not.toMatch(/\bGRANT\b|\bCASCADE\b|status|last_used_step|used_at\)|SECURITY DEFINER/);
    expect(up).not.toMatch(/\b(CREATE|ALTER|DROP)\s+(TABLE|FUNCTION|TRIGGER|INDEX|ROLE)\b|INSERT INTO|DELETE FROM/i);
  });

  it("Down: devolve exatamente o que o Up revogou", async () => {
    const { down } = await parts();
    expect(down).toBe(REVOKES.map((revoke) => revoke.replace("REVOKE", "GRANT").replace("FROM torres_runtime", "TO torres_runtime")).join(" "));
  });
});
