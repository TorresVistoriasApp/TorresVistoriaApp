import { readFile } from "node:fs/promises";
import path from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.3.6.1 — verificações ESTÁTICAS da migration de auditoria da troca de
 * empresa (texto do SQL; nenhuma conexão é aberta). O comportamento real no
 * PostgreSQL fica em active-tenant.integration.test.ts.
 */

const NAME = "add-tenant-switch-audit";
const ORIGINAL_EVENTS = [
  "login_succeeded",
  "login_failed",
  "logout",
  "logout_all",
  "session_revoked",
  "password_changed",
  "password_reset_requested",
  "password_reset_completed",
  "email_verification_sent",
  "email_verified",
  "account_locked",
  "account_unlocked",
  "mfa_enrolled",
  "mfa_verified",
  "mfa_failed",
];

const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();

/** Valores do CHECK `auth_events_event_check` (event IN (...)). */
function eventValues(sql: string): string[] {
  const match = /CONSTRAINT auth_events_event_check CHECK \(event IN \(([^)]*)\)\)/.exec(flat(sql));
  if (!match) throw new Error("auth_events_event_check não encontrado");
  return match[1]!.split(",").map((value) => value.trim().replace(/^'|'$/g, ""));
}

let up = "";
let down = "";
let files: string[] = [];

beforeAll(async () => {
  files = await listMigrationFiles();
  const file = files.find((name) => name.endsWith(`_${NAME}`));
  expect(file).toBeDefined();
  const sql = await readFile(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8");
  const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
  up = executable(sql.slice(0, downAt));
  down = executable(sql.slice(downAt));
});

describe("migration add-tenant-switch-audit", () => {
  // P1.4.2.1: deixou de ser a última (add-tenant-display-name vem depois); a ordem relativa é o que importa.
  it("vem depois da migration de tenancy", () => {
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    expect(index(NAME)).toBeGreaterThan(index("create-tenancy-memberships-platform-admins"));
  });

  it("a migration IAM inicial continua com a lista original de eventos (migrations antigas intactas)", async () => {
    const iam = files.find((name) => name.endsWith("_create-iam-schema"))!;
    const sql = executable(await readFile(path.join(MIGRATIONS_DIR, `${iam}.sql`), "utf8"));
    expect(eventValues(sql.slice(0, sql.search(/DROP SCHEMA|$/)))).toEqual(ORIGINAL_EVENTS);
    // Só as anteriores: migrations posteriores que estendem o CHECK repetem a lista inteira (superconjunto).
    const own = files.findIndex((file) => file.endsWith(`_${NAME}`));
    expect(own).toBeGreaterThan(0);
    for (const name of files.slice(0, own)) {
      const content = await readFile(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8");
      expect(content, name).not.toContain("tenant_switched");
    }
  });

  it("Up é aditiva e só toca iam.auth_events", () => {
    const code = flat(up);
    const tables = new Set([...code.matchAll(/ALTER TABLE ([\w.]+)/g)].map((match) => match[1]));
    expect([...tables]).toEqual(["iam.auth_events"]);
    expect(code).not.toMatch(/\b(DROP TABLE|DROP COLUMN|DELETE|UPDATE|TRUNCATE|INSERT|CREATE TABLE|REFERENCES)\b/i);
    for (const column of ["session_id", "previous_session_id", "tenant_id", "previous_tenant_id"]) {
      // Opcionais (sem NOT NULL nem DEFAULT): linhas existentes continuam válidas.
      expect(code).toMatch(new RegExp(`ADD COLUMN ${column} uuid(,|;)`));
    }
  });

  it("Up: lista de eventos = original + tenant_switched (superconjunto)", () => {
    expect(eventValues(up)).toEqual([...ORIGINAL_EVENTS, "tenant_switched"]);
  });

  it("Up: coerência — tenant_switched exige sessões e empresa; nenhum outro evento carrega empresa", () => {
    expect(flat(up)).toContain(
      "ADD CONSTRAINT auth_events_tenant_switch_check CHECK ( CASE WHEN event = 'tenant_switched' " +
        "THEN session_id IS NOT NULL AND previous_session_id IS NOT NULL AND tenant_id IS NOT NULL " +
        "ELSE tenant_id IS NULL AND previous_tenant_id IS NULL END )",
    );
  });

  it("nada sensível: sem colunas de token, hash, senha ou e-mail", () => {
    expect(flat(up)).not.toMatch(/ADD COLUMN \w*(token|hash|password|email|secret)\w*/i);
  });

  it("Down: trava, verifica e só então desfaz; restaura a lista original e remove as colunas", () => {
    const code = flat(down);
    const lock = code.indexOf("LOCK TABLE iam.auth_events IN ACCESS EXCLUSIVE MODE");
    const guard = code.indexOf("IF EXISTS (SELECT 1 FROM iam.auth_events WHERE event = 'tenant_switched') THEN RAISE EXCEPTION");
    const firstAlter = code.indexOf("ALTER TABLE");
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(guard).toBeGreaterThan(lock);
    expect(firstAlter).toBeGreaterThan(guard);
    expect(code).toContain("DROP CONSTRAINT auth_events_tenant_switch_check");
    expect(eventValues(down)).toEqual(ORIGINAL_EVENTS);
    for (const column of ["previous_tenant_id", "tenant_id", "previous_session_id", "session_id"]) {
      expect(code).toContain(`DROP COLUMN ${column}`);
    }
    expect(code).not.toMatch(/\b(DELETE|UPDATE|TRUNCATE|DROP TABLE)\b/);
  });
});
