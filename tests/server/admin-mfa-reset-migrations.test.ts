import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listMigrationFiles, MIGRATIONS_DIR } from "../../server/src/infra/database/migrations.ts";
import { AUTH_CLEANUP_RETENTION, MFA_RESET_ATTEMPT_RETENTION_DAYS } from "../../server/src/modules/auth/cleanup/auth-cleanup.ts";
import { MFA_CHALLENGE_MIN_RETENTION_DAYS } from "../../server/src/modules/auth/mfa/mfa-retention.ts";

/**
 * Migrations da recuperação administrativa do MFA e da retenção de mfa_*, reset_* e desafios, pelo TEXTO (sem banco). O
 * comportamento está em admin-mfa-reset.integration.test.ts e auth-cleanup.integration.test.ts.
 */

const RESET = "add-admin-operations-mfa-reset";
const RETENTION = "enforce-mfa-reset-retention";

const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .map((line) => line.replace(/\s--\s.*$/, ""))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();
async function find(suffix: string) {
  const files = await listMigrationFiles();
  const names = files.filter((name) => name.endsWith(`_${suffix}`));
  expect(names).toHaveLength(1);
  const sql = readFileSync(path.join(MIGRATIONS_DIR, `${names[0]}.sql`), "utf8");
  const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
  return { files, name: names[0]!, up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
}
/** Definição de uma função, até o fim do corpo. */
const functionOf = (sql: string, name: string) => {
  const start = sql.search(new RegExp(`CREATE (OR REPLACE )?FUNCTION ${name.replace(".", "\\.")}\\(`));
  expect(start, name).toBeGreaterThan(-1);
  return sql.slice(sql.indexOf("(", start), sql.indexOf("$$;", start));
};

describe(RESET, () => {
  it("nenhum privilégio, papel, política ou SECURITY DEFINER; toda função com search_path fixo", async () => {
    const { up, down } = await find(RESET);
    expect(`${up} ${down}`).not.toMatch(/\bGRANT\b|\bREVOKE\b|\bPOLICY\b|SECURITY DEFINER|DISABLE TRIGGER|\bCASCADE\b|\b(CREATE|ALTER|DROP) (ROLE|USER)\b/i);
    const functions = up.match(/CREATE (OR REPLACE )?FUNCTION/g)!.length;
    expect(up.match(/SET search_path = pg_catalog, pg_temp/g)).toHaveLength(functions);
  });

  it("trilha: só acréscimo, e 'completed' conferido na gravação e no COMMIT", async () => {
    const { up } = await find(RESET);
    expect(up).toContain("BEFORE UPDATE OR DELETE ON iam.admin_operations");
    expect(up).toContain("BEFORE TRUNCATE ON iam.admin_operations");
    expect(up).toContain("CREATE CONSTRAINT TRIGGER admin_operations_effects AFTER INSERT ON iam.admin_operations DEFERRABLE INITIALLY DEFERRED");
    const guard = functionOf(up, "iam.admin_operations_guard");
    expect(guard).toContain("NEW.transaction_id := pg_current_xact_id()");
    expect(guard).toContain("f.last_used_transaction_id = pg_current_xact_id()");
    expect(up).toContain("issued_by_account_id <> target_account_id");
    // Sem FK: a trilha sobrevive à conta.
    expect(up.slice(up.indexOf("CREATE TABLE"), up.indexOf("COMMENT ON TABLE"))).not.toMatch(/REFERENCES|password|token|secret|email/i);
  });

  it.each(["iam.mfa_challenges_guard", "iam.mfa_bootstrap_authorizations_revoker"])("%s: só a condição da recuperação muda; o Down devolve a versão anterior", async (name) => {
    const { files, name: own, up, down } = await find(RESET);
    let previous: string | undefined;
    for (const file of files.slice(0, files.indexOf(own))) {
      const sql = readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8");
      const text = executable(sql.slice(0, sql.search(/^\s*--[\s-]*down\s+migration/im)));
      if (new RegExp(`FUNCTION ${name.replace(".", "\\.")}\\(`).test(text)) previous = functionOf(text, name);
    }
    expect(previous).toBeDefined();
    expect(functionOf(down, name)).toBe(previous);
    const current = functionOf(up, name)
      .replace("(ts <= OLD.expires_at AND NOT iam.mfa_reset_in_progress(OLD.account_id))", "ts <= OLD.expires_at")
      .replace(" AND NOT iam.mfa_reset_in_progress(OLD.account_id, 'emergency')", "");
    expect(current).toBe(previous);
  });

  it("Down: confere antes de desfazer e nunca apaga a trilha", async () => {
    const { down } = await find(RESET);
    expect(down.indexOf("EXISTS (SELECT 1 FROM iam.admin_operations)")).toBeLessThan(down.indexOf("RAISE EXCEPTION"));
    expect(down.indexOf("RAISE EXCEPTION")).toBeLessThan(down.indexOf("CREATE OR REPLACE"));
    expect(down).not.toMatch(/\bDELETE FROM\b|\bTRUNCATE\b/);
  });
});

describe(RETENTION, () => {
  it("mínimo de 48 h para qualquer papel, fora do ramo do papel de limpeza; a API não ganha DELETE", async () => {
    const { up, down } = await find(RETENTION);
    const limits = functionOf(up, "iam.auth_maintenance_limits");
    const everyone = limits.slice(limits.lastIndexOf("END IF; END IF; IF TG_TABLE_NAME = 'auth_attempts'"));
    expect(everyone).toContain("OLD.scope NOT IN ('login_email', 'login_ip') AND OLD.expires_at >= clock_timestamp() - interval '48 hours'");
    expect(everyone).toContain("pg_trigger_depth() = 1 AND OLD.expires_at >= clock_timestamp() - interval '48 hours'");
    expect(`${up} ${down}`).not.toMatch(/\bGRANT\b|\bPOLICY\b|\bCASCADE\b/);
    expect(MFA_CHALLENGE_MIN_RETENTION_DAYS * 24).toBe(48);
  });

  it("eliminação automática: 7 dias, como na rotina, em lotes curtos, sem esperar trava e sem tocar em login, sessão ou auditoria", async () => {
    const { up } = await find(RETENTION);
    expect(MFA_RESET_ATTEMPT_RETENTION_DAYS).toBe(7);
    expect(AUTH_CLEANUP_RETENTION.mfa_challenges).toBe(7);
    for (const name of ["iam.auth_attempts_expired_purge", "iam.mfa_challenges_expired_purge"]) {
      const body = functionOf(up, name);
      expect(body).toMatch(/^\(\) RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp/);
      expect(body).toContain("expires_at < clock_timestamp() - interval '7 days'");
      expect(body).toContain("LIMIT 20 FOR UPDATE SKIP LOCKED");
      expect(body).not.toMatch(/login_email|login_ip|auth_events|EXECUTE|DELETE FROM iam\.sessions/);
      expect(up).toContain(`REVOKE ALL ON FUNCTION ${name}() FROM PUBLIC;`);
    }
    expect(functionOf(up, "iam.mfa_challenges_expired_purge")).toContain("iam.sessions s WHERE s.mfa_challenge_id = x.id");
    expect(up.match(/SECURITY DEFINER/g)).toHaveLength(2);
  });

  it("Down devolve os limites da migration do papel de limpeza", async () => {
    const original = functionOf((await find("grant-auth-maintenance-cleanup")).up, "iam.auth_maintenance_limits");
    expect(functionOf((await find(RETENTION)).down, "iam.auth_maintenance_limits")).toBe(original);
  });
});
