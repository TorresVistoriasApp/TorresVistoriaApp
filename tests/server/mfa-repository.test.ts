import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";
import { inspectStatement, inspectTransactionStatement } from "../../server/src/infra/database/sql-guard.ts";
import * as repository from "../../server/src/modules/auth/mfa/mfa-repository.ts";

/**
 * P1.5.2.3 — SQL do repositório do MFA pelo TEXTO, contra os privilégios REAIS das migrations (sem banco):
 * - toda coluna que a API grava (INSERT/UPDATE) foi concedida a torres_runtime;
 * - as instruções ADMINISTRATIVAS (recifragem) gravam colunas que a API NÃO tem (só o papel de migrations);
 * - toda instrução da API filtra pela conta do sujeito;
 * - travas com a força prevista (FOR NO KEY UPDATE), sem NOWAIT/SKIP LOCKED;
 * - tudo passa pela guarda de SQL da transação (e as de autocommit, pela do pool).
 * O comportamento no PostgreSQL real (gatilhos, travas, 42501) está em mfa-service.integration.test.ts.
 */

const SQL = Object.fromEntries(Object.entries(repository).filter(([name, value]) => name.endsWith("_SQL") && typeof value === "string")) as Record<
  string,
  string
>;

const ADMIN = new Set([
  "LOCK_FACTORS_TO_REENCRYPT_SQL",
  "UPDATE_FACTOR_SECRET_SQL",
  "COUNT_FACTORS_BY_KEY_VERSION_SQL",
  "COUNT_USABLE_CODES_BY_KEY_VERSION_SQL",
  // Retenção (M7): limpeza administrativa dos cadastros abandonados.
  "RETIRE_STALE_PENDING_FACTORS_SQL",
  "DELETE_ABANDONED_FACTORS_SQL",
]);

/** Únicas instruções com SKIP LOCKED/FOR UPDATE/DELETE: a manutenção administrativa nunca espera o usuário. */
const MAINTENANCE = new Set(["RETIRE_STALE_PENDING_FACTORS_SQL", "DELETE_ABANDONED_FACTORS_SQL"]);
/** Executadas fora de transação (autocommit no pool). */
const POOL = new Set([
  "COUNT_MFA_ATTEMPTS_SQL",
  // P1.5.2.4: limites lidos antes da transação (e de novo dentro dela).
  "READ_MFA_ATTEMPT_STATE_SQL",
  "RECORD_MFA_EVENT_SQL",
  "GET_MFA_STATUS_SQL",
  "COUNT_FACTORS_BY_KEY_VERSION_SQL",
  "COUNT_USABLE_CODES_BY_KEY_VERSION_SQL",
]);

/**
 * Como cada instrução se restringe à conta do sujeito (decisão obrigatória: instrução nova sem entrada
 * aqui faz o teste falhar). As de fator exigem id E conta.
 */
const ACCOUNT_SCOPE: Readonly<Record<string, string | null>> = Object.freeze({
  LOCK_MFA_ACCOUNT_SQL: "WHERE a.id = $1",
  LOCK_MFA_FACTOR_SQL: "WHERE f.account_id = $1 AND f.status = $2",
  DESCRIBE_INACTIVE_FACTORS_SQL: "WHERE f.account_id = $1",
  HAS_ACTIVE_FACTOR_SQL: "WHERE f.account_id = $1 AND f.status = 'active'",
  DISABLE_PENDING_FACTORS_SQL: "WHERE f.account_id = $1 AND f.status = 'pending'",
  COUNT_RECENT_ABANDONED_ENROLLMENTS_SQL: "WHERE f.account_id = $1 AND f.status = 'disabled' AND f.confirmed_at IS NULL",
  INSERT_PENDING_FACTOR_SQL: "(id, account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, $4, $5)",
  ACTIVATE_FACTOR_SQL: "WHERE f.id = $1 AND f.account_id = $2 AND f.status = 'pending'",
  RECORD_TOTP_STEP_SQL: "WHERE f.id = $1 AND f.account_id = $2 AND f.status = 'active'",
  INSERT_RECOVERY_CODES_SQL: "SELECT $1::uuid, $2::uuid, h.code_hash",
  CONSUME_RECOVERY_CODE_SQL: "WHERE c.account_id = $1 AND c.factor_id = $2",
  FIND_RECOVERY_CODE_STATE_SQL: "WHERE c.account_id = $1 AND c.factor_id = $2",
  COUNT_USABLE_RECOVERY_CODES_SQL: "WHERE c.account_id = $1 AND c.factor_id = $2",
  RECORD_MFA_EVENT_SQL: "(account_id, event, ip_hash, session_id) VALUES ($1, $2, $3, $4)",
  GET_MFA_STATUS_SQL: "WHERE f.account_id = $1",
  UPDATE_FACTOR_SECRET_SQL: "WHERE f.id = $1 AND f.account_id = $2 AND f.key_version = $6",
  // Sem conta, de propósito: relógio do banco; contadores (chaves HMAC por conta e IP); administrativas de lote.
  DATABASE_NOW_SQL: null,
  COUNT_MFA_ATTEMPTS_SQL: null,
  READ_MFA_ATTEMPT_STATE_SQL: null,
  LOCK_FACTORS_TO_REENCRYPT_SQL: null,
  COUNT_FACTORS_BY_KEY_VERSION_SQL: null,
  COUNT_USABLE_CODES_BY_KEY_VERSION_SQL: null,
  RETIRE_STALE_PENDING_FACTORS_SQL: null,
  DELETE_ABANDONED_FACTORS_SQL: null,
});

const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();

/**
 * Colunas EFETIVAMENTE concedidas a torres_runtime por privilégio e tabela: os GRANTs e os REVOKEs do Up
 * de TODAS as migrations, na ordem em que rodam.
 */
async function runtimeColumnGrants(): Promise<Map<string, Set<string>>> {
  const grants = new Map<string, Set<string>>();
  for (const name of await listMigrationFiles()) {
    const sql = readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8");
    const up = flat(sql.slice(0, sql.search(/^\s*--[\s-]*down\s+migration/im)).split("\n").filter((line) => !line.trim().startsWith("--")).join("\n"));
    for (const match of up.matchAll(/\b(GRANT|REVOKE) ([^;]+?) ON ([a-z_.]+) (?:TO|FROM) torres_runtime;/g)) {
      const [, verb, privileges, table] = match;
      for (const part of privileges!.split(/,(?![^(]*\))/)) {
        const privilege = part.trim().match(/^(SELECT|INSERT|UPDATE)(?: \(([^)]*)\))?$/);
        if (!privilege) continue;
        const key = `${privilege[1]} ${table}`;
        const columns = privilege[2] ? privilege[2].split(",").map((column) => column.trim()) : ["*"];
        const current = new Set(grants.get(key) ?? []);
        for (const column of columns) {
          if (verb === "GRANT") current.add(column);
          else current.delete(column);
        }
        grants.set(key, current);
      }
    }
  }
  return grants;
}

const allowed = (grants: Map<string, Set<string>>, privilege: string, table: string, column: string) => {
  const set = grants.get(`${privilege} ${table}`);
  return set !== undefined && (set.has("*") || set.has(column));
};

/** Colunas gravadas por um INSERT (lista entre parênteses) ou UPDATE (alvos do SET). */
function writtenColumns(sql: string): { privilege: "INSERT" | "UPDATE"; table: string; columns: string[] } | null {
  const text = flat(sql);
  const insert = text.match(/INSERT INTO ([a-z_.]+)(?: AS \w+)? \(([^)]*)\)/);
  if (insert) return { privilege: "INSERT", table: insert[1]!, columns: insert[2]!.split(",").map((column) => column.trim()) };
  const update = text.match(/UPDATE ([a-z_.]+)(?: AS \w+)? SET (.+?) (?:FROM|WHERE) /);
  if (update) {
    return { privilege: "UPDATE", table: update[1]!, columns: update[2]!.split(",").map((assignment) => assignment.split("=")[0]!.trim()) };
  }
  return null;
}

describe("repositório do MFA (texto do SQL × privilégios das migrations)", () => {
  it("existem as instruções esperadas (lista exata em ACCOUNT_SCOPE)", () => {
    expect(Object.keys(SQL)).toHaveLength(Object.keys(ACCOUNT_SCOPE).length);
    expect(Object.keys(SQL).length).toBeGreaterThan(0);
  });

  it("a API só grava colunas concedidas a torres_runtime (INSERT inclui o id do fator, grant-runtime-mfa-factor-id)", async () => {
    const grants = await runtimeColumnGrants();
    expect(allowed(grants, "INSERT", "iam.mfa_totp_factors", "id")).toBe(true);
    for (const [name, sql] of Object.entries(SQL)) {
      if (ADMIN.has(name)) continue;
      const written = writtenColumns(sql);
      if (!written) continue;
      for (const column of written.columns) {
        expect(allowed(grants, written.privilege, written.table, column), `${name}: ${written.privilege} (${column}) ON ${written.table}`).toBe(true);
      }
    }
    // Upsert do contador: ON CONFLICT DO UPDATE grava attempt_count e last_attempt_at.
    for (const column of ["attempt_count", "last_attempt_at"]) expect(allowed(grants, "UPDATE", "iam.auth_attempts", column)).toBe(true);
  });

  it("menor privilégio (revoke-runtime-mfa-stamped-columns): colunas carimbadas pelo banco não são graváveis pela API", async () => {
    const grants = await runtimeColumnGrants();
    for (const column of ["confirmed_at", "last_used_at", "disabled_at"]) {
      expect(allowed(grants, "UPDATE", "iam.mfa_totp_factors", column), column).toBe(false);
    }
    expect(allowed(grants, "UPDATE", "iam.mfa_recovery_codes", "revoked_at")).toBe(false);
    // O que o serviço usa continua concedido.
    expect([...grants.get("UPDATE iam.mfa_totp_factors")!].sort()).toEqual(["last_used_step", "status"]);
    expect([...grants.get("UPDATE iam.mfa_recovery_codes")!]).toEqual(["used_at"]);
    // Nenhuma instrução do repositório nomeia essas colunas num SET.
    for (const [name, sql] of Object.entries(SQL)) {
      expect(flat(sql), name).not.toMatch(/\b(confirmed_at|last_used_at|disabled_at|revoked_at) =/);
    }
  });

  it("a recifragem grava colunas que a API NÃO tem: só roda com o papel de migrations", async () => {
    const grants = await runtimeColumnGrants();
    const written = writtenColumns(SQL.UPDATE_FACTOR_SECRET_SQL!)!;
    expect(written.columns.sort()).toEqual(["key_version", "secret_ciphertext", "secret_nonce"]);
    for (const column of written.columns) expect(allowed(grants, "UPDATE", "iam.mfa_totp_factors", column), column).toBe(false);
  });

  it("toda instrução tem decisão de escopo; as da API se restringem à conta do sujeito (fator: id E conta)", () => {
    expect(Object.keys(SQL).sort()).toEqual(Object.keys(ACCOUNT_SCOPE).sort());
    for (const [name, scope] of Object.entries(ACCOUNT_SCOPE)) {
      if (scope === null) continue;
      expect(flat(SQL[name]!), name).toContain(scope);
    }
    for (const name of Object.keys(ACCOUNT_SCOPE).filter((key) => ACCOUNT_SCOPE[key] === null)) {
      expect(ADMIN.has(name) || name === "DATABASE_NOW_SQL" || name === "COUNT_MFA_ATTEMPTS_SQL" || name === "READ_MFA_ATTEMPT_STATE_SQL", name).toBe(true);
    }
  });

  it("travas: conta e fator com FOR NO KEY UPDATE; SKIP LOCKED/FOR UPDATE só na manutenção administrativa; nada de NOWAIT", () => {
    expect(flat(SQL.LOCK_MFA_ACCOUNT_SQL!)).toMatch(/FOR NO KEY UPDATE$/);
    expect(flat(SQL.LOCK_MFA_FACTOR_SQL!)).toMatch(/FOR NO KEY UPDATE$/);
    expect(flat(SQL.LOCK_FACTORS_TO_REENCRYPT_SQL!)).toMatch(/FOR NO KEY UPDATE$/);
    for (const [name, sql] of Object.entries(SQL)) {
      expect(sql, name).not.toMatch(/\bNOWAIT\b|\bFOR SHARE\b/);
      if (!MAINTENANCE.has(name)) expect(sql, name).not.toMatch(/\bSKIP LOCKED\b|\bFOR UPDATE\b/);
    }
    expect(flat(SQL.RETIRE_STALE_PENDING_FACTORS_SQL!)).toContain("FOR NO KEY UPDATE SKIP LOCKED");
    expect(flat(SQL.DELETE_ABANDONED_FACTORS_SQL!)).toContain("FOR UPDATE SKIP LOCKED");
    // Consumo de código: uma instrução, só código utilizável.
    expect(flat(SQL.CONSUME_RECOVERY_CODE_SQL!)).toContain("AND c.used_at IS NULL AND c.revoked_at IS NULL RETURNING c.id");
    // Reuso de TOTP: o passo só avança.
    expect(flat(SQL.RECORD_TOTP_STEP_SQL!)).toContain("AND f.last_used_step < $3::bigint");
  });

  it("nada de DDL, TRUNCATE, SECURITY DEFINER ou mudança de papel; DELETE só na limpeza administrativa; tudo passa pela guarda de SQL", () => {
    for (const [name, sql] of Object.entries(SQL)) {
      expect(sql, name).not.toMatch(/\b(CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE)\b|SECURITY DEFINER|SET ROLE|set_config/i);
      if (name !== "DELETE_ABANDONED_FACTORS_SQL") expect(sql, name).not.toMatch(/\bDELETE\b/i);
      expect(inspectTransactionStatement(sql), name).toBeNull();
      if (POOL.has(name)) expect(inspectStatement(sql, "pool"), name).toBeNull();
    }
  });

  it("retenção (M7): a limpeza só alcança abandonados antigos e pendentes antigos; nenhuma migration dá DELETE à API", async () => {
    const remove = flat(SQL.DELETE_ABANDONED_FACTORS_SQL!);
    expect(remove).toContain("WHERE a.status = 'disabled' AND a.confirmed_at IS NULL AND a.created_at < clock_timestamp() -");
    // Reconferido no DELETE externo (defesa além da subconsulta).
    expect(remove).toContain(") AND f.status = 'disabled' AND f.confirmed_at IS NULL RETURNING f.id");
    const retire = flat(SQL.RETIRE_STALE_PENDING_FACTORS_SQL!);
    expect(retire).toContain("WHERE s.status = 'pending' AND s.created_at < clock_timestamp() -");
    expect(retire).toContain("SET status = 'disabled'");
    for (const name of await listMigrationFiles()) {
      const sql = flat(readFileSync(path.join(MIGRATIONS_DIR, `${name}.sql`), "utf8"));
      expect(sql, name).not.toMatch(/GRANT[^;]*\bDELETE\b[^;]*TO torres_runtime/i);
    }
  });

  it("os eventos gravados pelo serviço estão no CHECK ampliado por create-iam-mfa", async () => {
    const files = await listMigrationFiles();
    const file = files.find((name) => name.endsWith("_create-iam-mfa"))!;
    const sql = flat(readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8"));
    const events = [...sql.matchAll(/'(mfa_[a-z_]+)'/g)].map((match) => match[1]);
    for (const event of ["mfa_enrollment_started", "mfa_enrolled", "mfa_verified", "mfa_failed", "mfa_disabled", "mfa_recovery_used"]) {
      expect(events, event).toContain(event);
    }
    expect(sql).toContain("'mfa_changed'");
  });
});
