import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.5.2.3 (M7) — migration add-mfa-factor-retention-guard pelo TEXTO (sem banco): gatilho que só deixa
 * excluir cadastro TOTP abandonado (desativado e nunca confirmado), exceto pela cascata da conta, e índice
 * parcial para a limpeza administrativa. Nenhum privilégio novo. O efeito real está em
 * mfa-service.integration.test.ts ("retenção").
 */

const NAME = "add-mfa-factor-retention-guard";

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

describe("migration add-mfa-factor-retention-guard (texto, sem banco)", () => {
  it("existe uma única vez, depois de create-iam-mfa e de grant-runtime-mfa-factor-id", async () => {
    const { files, file } = await parts();
    expect(files.filter((name) => name.endsWith(`_${NAME}`))).toEqual([file]);
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    expect(index(NAME)).toBeGreaterThan(index("create-iam-mfa"));
    expect(index(NAME)).toBeGreaterThan(index("grant-runtime-mfa-factor-id"));
  });

  it("Up: uma função de guarda (plpgsql, search_path fixo, sem SECURITY DEFINER), um gatilho BEFORE DELETE e um índice parcial", async () => {
    const { up } = await parts();
    expect([...up.matchAll(/CREATE FUNCTION (\S+)\(\)/g)].map((match) => match[1])).toEqual(["iam.mfa_totp_factors_delete_guard"]);
    expect(up).toContain("CREATE FUNCTION iam.mfa_totp_factors_delete_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS");
    expect(up).toContain(
      "CREATE TRIGGER mfa_totp_factors_delete_guard BEFORE DELETE ON iam.mfa_totp_factors FOR EACH ROW EXECUTE FUNCTION iam.mfa_totp_factors_delete_guard();",
    );
    expect([...up.matchAll(/CREATE TRIGGER/g)]).toHaveLength(1);
    expect(up).toContain(
      "CREATE INDEX mfa_totp_factors_abandoned_idx ON iam.mfa_totp_factors (created_at) WHERE status = 'disabled' AND confirmed_at IS NULL;",
    );
    expect(up).not.toMatch(/SECURITY DEFINER|\bGRANT\b|\bREVOKE\b|\bALTER TABLE\b|\bDROP\b|INSERT INTO|DELETE FROM|UPDATE /i);
  });

  it("a regra: cascata da conta passa; fora dela, só o desativado e nunca confirmado", async () => {
    const { up } = await parts();
    const body = up.slice(up.indexOf("AS $$"), up.lastIndexOf("$$;"));
    expect(body).toContain("IF pg_trigger_depth() > 1 THEN RETURN OLD;");
    expect(body).toContain("IF OLD.status IS DISTINCT FROM 'disabled' OR OLD.confirmed_at IS NOT NULL THEN RAISE EXCEPTION");
    expect(body).toContain("USING ERRCODE = 'check_violation'");
    // A cascata é verificada ANTES da regra; a regra recusa (nunca ignora em silêncio).
    expect(body.indexOf("pg_trigger_depth()")).toBeLessThan(body.indexOf("OLD.status"));
    expect(body).not.toMatch(/RETURN NULL/);
  });

  it("Down: remove exatamente o índice, o gatilho e a função, nessa ordem, sem CASCADE", async () => {
    const { down } = await parts();
    expect(down).toBe(
      "DROP INDEX iam.mfa_totp_factors_abandoned_idx; DROP TRIGGER mfa_totp_factors_delete_guard ON iam.mfa_totp_factors; DROP FUNCTION iam.mfa_totp_factors_delete_guard();",
    );
    expect(down).not.toMatch(/\bCASCADE\b/i);
  });
});
