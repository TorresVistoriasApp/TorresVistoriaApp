import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR } from "../../server/src/infra/database/migrations.ts";
import { CONSUME_BOOTSTRAP_SQL } from "../../server/src/modules/auth/mfa/mfa-bootstrap-enrollment-repository.ts";

/**
 * Migration audit-mfa-bootstrap-consumption pelo TEXTO, sem banco: nenhum privilégio novo, evento gravado só pelo banco,
 * política restrita e Down que recusa perder auditoria. A execução real está em
 * mfa-bootstrap-enrollment.integration.test.ts.
 */

const read = (name: string) => readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8").replaceAll("\r\n", "\n");
const executable = (sql: string) => sql.replace(/--.*$/gm, "").replace(/\s+/g, " ").trim();
const [up, down] = read("20261227090000003_audit-mfa-bootstrap-consumption").split("-- Down Migration").map(executable) as [string, string];
const previous = executable(read("20261215110000000_require-proof-for-bootstrap-revocation").split("-- Down Migration")[0]!);

describe("migration audit-mfa-bootstrap-consumption", () => {
  it("nenhum privilégio, papel, tabela ou coluna novos; sem SECURITY DEFINER; a política dos 14 eventos não muda", () => {
    for (const sql of [up, down]) {
      expect(sql).not.toMatch(/\b(GRANT|REVOKE|SECURITY DEFINER|CREATE ROLE|ALTER ROLE|CREATE TABLE|ADD COLUMN|DROP COLUMN|DROP TABLE|DELETE FROM|TRUNCATE)\b/i);
      expect(sql).not.toContain("auth_events_runtime_insert");
      expect(sql).not.toMatch(/ROW LEVEL SECURITY|DISABLE TRIGGER/i);
    }
    expect(up.match(/CREATE POLICY/g)).toHaveLength(1);
    expect(up.match(/SET search_path = pg_catalog, pg_temp/g)).toHaveLength(up.match(/CREATE FUNCTION/g)!.length);
  });

  it("o evento só nasce dentro do gatilho do consumo, para qualquer papel, com conta e autorização conferidas", () => {
    expect(up).toMatch(/BEFORE INSERT ON iam\.auth_events FOR EACH ROW WHEN \(NEW\.event = 'mfa_bootstrap_consumed'\)/);
    expect(up).toContain("IF pg_trigger_depth() < 2 OR NEW.session_id IS NOT NULL OR NEW.operation_proof_id IS NOT NULL OR NOT EXISTS");
    for (const rule of ["b.id = NEW.bootstrap_authorization_id", "b.account_id = NEW.account_id", "b.consumed_at IS NOT NULL"]) expect(up).toContain(rule);
    expect(up).toMatch(/AFTER UPDATE ON iam\.mfa_bootstrap_authorizations FOR EACH ROW WHEN \(OLD\.consumed_at IS NULL AND NEW\.consumed_at IS NOT NULL\)/);
  });

  it("política: só INSERT, só torres_runtime, só este evento e só consumo desta transação", () => {
    const policy = up.slice(up.indexOf("CREATE POLICY"));
    expect(policy).toContain("FOR INSERT TO torres_runtime WITH CHECK ( event = 'mfa_bootstrap_consumed'");
    for (const rule of ["session_id IS NULL", "operation_proof_id IS NULL", "b.account_id = auth_events.account_id", "b.consumed_at >= now()"]) expect(policy).toContain(rule);
  });

  it("CHECK: mantém a regra da revogação e acrescenta só o consumo, sem prova", () => {
    const revoked = "OR (event = 'mfa_bootstrap_revoked' AND bootstrap_authorization_id IS NOT NULL)";
    expect(previous).toContain("auth_events_bootstrap_revocation_check");
    expect(up).toContain(`${revoked} OR (event = 'mfa_bootstrap_consumed' AND bootstrap_authorization_id IS NOT NULL AND operation_proof_id IS NULL)`);
    expect(down).toContain(`(bootstrap_authorization_id IS NULL AND operation_proof_id IS NULL) ${revoked} )`);
    expect(down).not.toContain("OR (event = 'mfa_bootstrap_consumed'");
  });

  it("Down: recusa antes de mudar qualquer coisa se houver evento identificado, e remove tudo o que o Up criou", () => {
    expect(down.indexOf("RAISE EXCEPTION")).toBeLessThan(down.indexOf("DROP POLICY"));
    const created = [...up.matchAll(/CREATE (FUNCTION|TRIGGER|POLICY) ([\w.]+)/g)].map(([, kind, name]) => `DROP ${kind} ${name}`);
    expect(created).toHaveLength(5);
    for (const drop of created) expect(down).toContain(drop);
  });

  it("a API só aceita o consumo com o gatilho da auditoria presente e ligado", () => {
    expect(up).toContain("CREATE TRIGGER mfa_bootstrap_authorizations_consumption_event");
    expect(CONSUME_BOOTSTRAP_SQL).toContain("t.tgname = 'mfa_bootstrap_authorizations_consumption_event' AND t.tgenabled = 'O'");
  });
});
