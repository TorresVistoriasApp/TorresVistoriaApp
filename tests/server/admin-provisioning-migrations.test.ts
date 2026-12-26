import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { listMigrationFiles, MIGRATIONS_DIR } from "../../server/src/infra/database/migrations.ts";

/** Migrations da auditoria do provisionamento e do papel da limpeza, pelo TEXTO (sem banco). */

const ROLE = "torres_auth_maintenance";
const AUDIT = "add-admin-provisioning-audit";
const CLEANUP = "grant-auth-maintenance-cleanup";
const NEW_EVENTS = ["platform_admin_granted", "platform_admin_revoked", "tenant_provisioned"];

const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();

async function all() {
  return (await listMigrationFiles()).map((name) => {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8");
    const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
    return { name, up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
  });
}
const find = async (suffix: string) => {
  const found = (await all()).filter(({ name }) => name.endsWith(`_${suffix}`));
  expect(found).toHaveLength(1);
  return found[0]!;
};
const between = (text: string, from: string, to: string) => {
  const start = text.indexOf(from);
  expect(start, from).toBeGreaterThan(-1);
  return text.slice(start, text.indexOf(to, start));
};
const events = (text: string) => [...between(text, "ADD CONSTRAINT auth_events_event_check", "))").matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!);

describe(AUDIT, () => {
  it("eventos: superconjunto exato do anterior; Down restaura o anterior", async () => {
    const { up, down } = await find(AUDIT);
    const previous = events((await find("allow-session-management-events")).up);
    expect(events(up)).toEqual([...previous, ...NEW_EVENTS]);
    expect(events(down)).toEqual(previous);
  });

  it("empresa só em tenant_switched (regra intacta) e tenant_provisioned; Down restaura o CHECK original", async () => {
    const { up, down } = await find(AUDIT);
    expect(up).toContain("WHEN 'tenant_switched' THEN session_id IS NOT NULL AND previous_session_id IS NOT NULL AND tenant_id IS NOT NULL");
    expect(up).toContain("WHEN 'tenant_provisioned' THEN tenant_id IS NOT NULL AND previous_tenant_id IS NULL AND session_id IS NULL AND previous_session_id IS NULL");
    expect(up).toContain("ELSE tenant_id IS NULL AND previous_tenant_id IS NULL");
    const original = between((await find("add-tenant-switch-audit")).up, "CASE WHEN event = 'tenant_switched'", "END");
    expect(down).toContain(original);
  });

  it("a API não ganha nada: sem GRANT, sem política; nenhuma migration libera os eventos novos para ela", async () => {
    const { up, down } = await find(AUDIT);
    expect(`${up} ${down}`).not.toMatch(/\bGRANT\b|\bPOLICY\b|SECURITY DEFINER|DISABLE TRIGGER|ROW LEVEL SECURITY|CASCADE/i);
    for (const migration of await all()) {
      for (const [policy] of migration.up.matchAll(/CREATE POLICY [^;]+;/g)) for (const event of NEW_EVENTS) expect(policy, migration.name).not.toContain(event);
    }
  });

  it("quem revogou: coluna opcional, só com a revogação, sem apagar a autoria", async () => {
    const { up } = await find(AUDIT);
    expect(up).toContain("ADD COLUMN revoked_by uuid,");
    expect(up).toContain("FOREIGN KEY (revoked_by) REFERENCES iam.accounts (id) ON DELETE RESTRICT");
    expect(up).toContain("CHECK (revoked_by IS NULL OR status = 'revoked')");
  });

  it("Down: trava, confere e só então desfaz; nunca apaga auditoria", async () => {
    const { down } = await find(AUDIT);
    const guard = down.indexOf("RAISE EXCEPTION");
    expect(down.indexOf("LOCK TABLE iam.auth_events, iam.platform_admins IN ACCESS EXCLUSIVE MODE")).toBe(down.indexOf("LOCK TABLE"));
    expect(down.indexOf("LOCK TABLE")).toBeLessThan(guard);
    expect(guard).toBeLessThan(down.indexOf("ALTER TABLE"));
    for (const event of NEW_EVENTS) expect(down.slice(0, guard)).toContain(`'${event}'`);
    expect(down.slice(0, guard)).toContain("revoked_by IS NOT NULL");
    expect(down).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE)\b/);
  });
});

describe(CLEANUP, () => {
  const grants = (sql: string, verb: "GRANT" | "REVOKE") =>
    [...sql.matchAll(new RegExp(`${verb} ([^;]+?) ON ([^;]+?) ${verb === "GRANT" ? "TO" : "FROM"} ${ROLE};`, "g"))].map((match) => `${match[1]} ON ${match[2]}`);

  it("só ela concede ao papel, e exatamente o mínimo; Down revoga o mesmo", async () => {
    const { name, up, down } = await find(CLEANUP);
    expect((await all()).filter((migration) => migration.up.includes(`TO ${ROLE}`)).map((migration) => migration.name)).toEqual([name]);
    expect(grants(up, "GRANT")).toEqual([
      "USAGE ON SCHEMA iam",
      "SELECT (scope, key_hash, window_start, expires_at) ON iam.auth_attempts",
      "DELETE ON iam.auth_attempts",
      "SELECT (id, expires_at) ON iam.mfa_challenges",
      "UPDATE (id) ON iam.mfa_challenges",
      "DELETE ON iam.mfa_challenges",
      "SELECT (id, status, created_at, confirmed_at) ON iam.mfa_totp_factors",
      "UPDATE (status) ON iam.mfa_totp_factors",
      "DELETE ON iam.mfa_totp_factors",
      "SELECT (mfa_challenge_id) ON iam.sessions",
      "SELECT (login_challenge_id) ON iam.session_mfa_elevations",
    ]);
    expect(up.match(/\bGRANT\b/g)).toHaveLength(11);
    expect(grants(down, "REVOKE").sort()).toEqual(grants(up, "GRANT").sort());
  });

  it("confere o papel antes de qualquer alteração e nunca cria nem altera papéis", async () => {
    const { up, down } = await find(CLEANUP);
    const guard = up.indexOf(`rolname = '${ROLE}'`);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(up.indexOf("CREATE FUNCTION"));
    for (const attribute of ["rolcanlogin", "rolsuper", "rolbypassrls", "rolcreatedb", "rolcreaterole", "rolreplication"]) expect(up).toContain(`cleanup_role.${attribute}`);
    expect(up).toContain("m.member = cleanup_role.oid");
    expect(`${up} ${down}`).not.toMatch(/\b(CREATE|ALTER|DROP) (ROLE|USER)\b|SECURITY DEFINER|CASCADE|ROW LEVEL SECURITY/i);
  });

  it("limites no banco só para este papel: tentativas de login vencidas, desafio vencido há 1 dia, cadastro com 7 dias", async () => {
    const { up } = await find(CLEANUP);
    expect(up).toContain("SELECT NOT me.rolsuper AND pg_has_role(me.oid, grp.oid, 'USAGE') INTO restricted");
    expect(up).toContain("OLD.scope IN ('login_email', 'login_ip') AND OLD.expires_at < clock_timestamp()");
    expect(up).toContain("OLD.expires_at < clock_timestamp() - interval '1 day'");
    expect(up).toContain("OLD.status = 'pending' AND NEW.status = 'disabled' AND OLD.created_at < clock_timestamp() - interval '7 days'");
    expect([...up.matchAll(/CREATE TRIGGER \w+ (BEFORE [A-Za-z ]+ ON iam\.\w+)/g)].map((match) => match[1])).toEqual([
      "BEFORE DELETE ON iam.auth_attempts",
      "BEFORE DELETE ON iam.mfa_challenges",
      "BEFORE UPDATE OF status OR DELETE ON iam.mfa_totp_factors",
    ]);
  });
});
