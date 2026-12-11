import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";

/**
 * P1.5.2.2 — migration create-iam-mfa pelo TEXTO (sem banco): tabelas, restrições, gatilhos, CHECKs
 * ampliados como superconjuntos, privilégios exatos do papel de execução e Down guardado. O
 * comportamento no PostgreSQL real está em mfa-schema.integration.test.ts.
 */

const NAME = "create-iam-mfa";

const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .replace(/\s+/g, " ");

async function parts(suffix: string) {
  const files = await listMigrationFiles();
  const file = files.find((name) => name.endsWith(`_${suffix}`));
  expect(file, suffix).toBeDefined();
  const sql = readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8");
  const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
  return { files, file: file!, up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
}

/** Valores de `CHECK (<coluna> IN (...))` na ÚLTIMA ocorrência do texto. */
function checkList(sql: string, column: string): string[] {
  const matches = [...sql.matchAll(new RegExp(`CHECK \\(${column} IN \\(([^)]*)\\)\\)`, "g"))];
  expect(matches.length, column).toBeGreaterThan(0);
  return [...matches.at(-1)![1]!.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]!);
}

function runtimeGrants(up: string) {
  return [...up.matchAll(/GRANT ([^;]+?) ON ([^;]+?) TO torres_runtime\b([^;]*);/g)].map((match) => ({
    privileges: match[1]!.trim(),
    target: match[2]!.trim(),
    rest: match[3]!.trim(),
  }));
}

const NEW_TABLES = ["mfa_totp_factors", "mfa_recovery_codes", "mfa_bootstrap_authorizations", "mfa_challenges"];
const NEW_EVENTS = [
  "mfa_enrollment_started",
  "mfa_disabled",
  "mfa_recovery_used",
  "mfa_recovery_regenerated",
  "mfa_bootstrap_issued",
  "mfa_bootstrap_consumed",
  "mfa_bootstrap_revoked",
];

describe("migration create-iam-mfa (texto, sem banco)", () => {
  it("existe uma única vez, depois dos privilégios de execução (P1.5.1) e de toda migration de iam", async () => {
    const { files, file } = await parts(NAME);
    expect(files.filter((name) => name.endsWith(`_${NAME}`))).toEqual([file]);
    const index = (suffix: string) => files.findIndex((name) => name.endsWith(`_${suffix}`));
    for (const previous of ["create-iam-schema", "add-session-family", "add-tenant-switch-audit", "grant-runtime-role-privileges"]) {
      expect(index(NAME), previous).toBeGreaterThan(index(previous));
    }
  });

  it("confere torres_runtime ANTES de criar qualquer coisa", async () => {
    const { up } = await parts(NAME);
    const guard = up.search(/rolname = 'torres_runtime'/);
    expect(guard).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(up.search(/CREATE TABLE/));
  });

  it("cria exatamente as quatro tabelas em iam, as seis funções de guarda e os seis gatilhos, sem SECURITY DEFINER", async () => {
    const { up } = await parts(NAME);
    expect([...up.matchAll(/CREATE TABLE (\w+)\.(\w+)/g)].map((match) => `${match[1]}.${match[2]}`)).toEqual(
      ["iam.mfa_totp_factors", "iam.mfa_recovery_codes", "iam.mfa_bootstrap_authorizations", "iam.mfa_challenges"],
    );
    expect([...up.matchAll(/CREATE FUNCTION iam\.(\w+)\(\)/g)].map((match) => match[1])).toEqual([
      "mfa_totp_factors_guard",
      "mfa_totp_factors_step_guard",
      "mfa_recovery_codes_guard",
      "mfa_bootstrap_authorizations_guard",
      "mfa_challenges_guard",
      "mfa_challenges_attempt_guard",
    ]);
    // Todas: plpgsql com search_path fixo.
    expect([...up.matchAll(/CREATE FUNCTION iam\.\w+\(\) RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS/g)]).toHaveLength(6);
    for (const table of NEW_TABLES) {
      expect(up, table).toContain(`CREATE TRIGGER ${table}_guard BEFORE INSERT OR UPDATE ON iam.${table} FOR EACH ROW EXECUTE FUNCTION iam.${table}_guard();`);
    }
    // Gatilhos por COLUNA: disparam sempre que a instrução inclui a coluna no SET, mesmo sem mudar o valor.
    expect(up).toContain(
      "CREATE TRIGGER mfa_totp_factors_step_guard BEFORE UPDATE OF last_used_step ON iam.mfa_totp_factors FOR EACH ROW EXECUTE FUNCTION iam.mfa_totp_factors_step_guard();",
    );
    expect(up).toContain(
      "CREATE TRIGGER mfa_challenges_attempt_guard BEFORE UPDATE OF attempt_count ON iam.mfa_challenges FOR EACH ROW EXECUTE FUNCTION iam.mfa_challenges_attempt_guard();",
    );
    expect([...up.matchAll(/CREATE TRIGGER/g)]).toHaveLength(6);
    expect(up).not.toMatch(/SECURITY DEFINER/i);
    expect(up).not.toMatch(/\b(INSERT INTO|COPY)\s+iam\./i);
  });

  it("horários: gatilhos usam o relógio do banco no momento da alteração (clock_timestamp), nunca now(); índices sem tempo no predicado", async () => {
    const { up } = await parts(NAME);
    const bodies = [...up.matchAll(/CREATE FUNCTION iam\.(\w+)\(\)[\s\S]*?AS \$\$([\s\S]*?)\$\$;/g)].map((match) => ({ name: match[1]!, body: match[2]! }));
    expect(bodies).toHaveLength(6);
    for (const { name, body } of bodies) expect(body, name).not.toMatch(/\bnow\(\)|current_timestamp|statement_timestamp/i);
    for (const table of NEW_TABLES) {
      const body = bodies.find((entry) => entry.name === `${table}_guard`)!.body;
      expect(body, table).toContain("ts timestamptz := clock_timestamp();");
      expect(body, table).toContain("NEW.created_at > ts");
    }
    const stamps = bodies.map((entry) => entry.body).join(" ");
    for (const column of ["confirmed_at", "last_used_at", "disabled_at", "used_at", "revoked_at", "consumed_at", "closed_at"]) {
      expect(stamps, column).toContain(`NEW.${column} := ts;`);
    }
    for (const index of up.matchAll(/CREATE (?:UNIQUE )?INDEX (\w+) ON [^;]*;/g)) {
      expect(index[0], index[1]).not.toMatch(/now\(\)|clock_timestamp|current_|statement_timestamp/i);
    }
  });

  it("fatores: segredo só cifrado (ciphertext + nonce de 12 bytes + versão), um ativo e um pendente por conta, pendente de 15 min", async () => {
    const { up } = await parts(NAME);
    const table = up.slice(up.indexOf("CREATE TABLE iam.mfa_totp_factors"), up.indexOf("COMMENT ON TABLE iam.mfa_totp_factors"));
    expect(table).toContain("secret_ciphertext bytea NOT NULL");
    expect(table).toContain("secret_nonce bytea NOT NULL");
    expect(table).toContain("key_version smallint NOT NULL");
    expect(table).not.toMatch(/\bsecret (text|bytea)\b/);
    expect(table).toContain("REFERENCES iam.accounts (id) ON DELETE CASCADE");
    expect(table).toContain("CHECK (octet_length(secret_nonce) = 12)");
    expect(table).toContain("CHECK (octet_length(secret_ciphertext) BETWEEN 32 AND 80)");
    expect(table).toContain("pending_expires_at <= created_at + interval '15 minutes'");
    expect(table).toContain("CHECK (status IN ('pending', 'active', 'disabled'))");
    expect(table).toMatch(/ELSE false END, false \)/);
    expect(up).toContain("CREATE UNIQUE INDEX mfa_totp_factors_one_active_idx ON iam.mfa_totp_factors (account_id) WHERE status = 'active';");
    expect(up).toContain("CREATE UNIQUE INDEX mfa_totp_factors_one_pending_idx ON iam.mfa_totp_factors (account_id) WHERE status = 'pending';");
  });

  it("gatilhos dos fatores: nasce pendente, transições fechadas, desativação preserva a história, passo só avança, recifragem em qualquer status", async () => {
    const { up } = await parts(NAME);
    const guard = up.slice(up.indexOf("CREATE FUNCTION iam.mfa_totp_factors_guard"), up.indexOf("CREATE TRIGGER mfa_totp_factors_guard"));
    expect(guard).toContain("NEW.status IS DISTINCT FROM 'pending'");
    expect(guard).toContain("ts > OLD.pending_expires_at");
    expect(guard).toContain("NEW.last_used_step IS NULL OR NEW.disabled_at IS NOT NULL");
    expect(guard).toContain(
      "(NEW.confirmed_at, NEW.last_used_step, NEW.last_used_at) IS DISTINCT FROM (OLD.confirmed_at, OLD.last_used_step, OLD.last_used_at)",
    );
    expect(guard).toContain("NEW.last_used_step IS NULL OR NEW.last_used_step <= OLD.last_used_step");
    expect(guard).toContain("NEW.key_version = OLD.key_version OR NEW.secret_nonce = OLD.secret_nonce OR NEW.secret_ciphertext = OLD.secret_ciphertext");
    // Recifragem ANTES do bloqueio do desativado (M4): a versão antiga da chave pode ser retirada.
    expect(guard.indexOf("NEW.key_version = OLD.key_version")).toBeLessThan(guard.indexOf("OLD.status = 'disabled'"));
    const step = up.slice(up.indexOf("CREATE FUNCTION iam.mfa_totp_factors_step_guard"), up.indexOf("CREATE TRIGGER mfa_totp_factors_step_guard"));
    expect(step).toContain("NEW.last_used_step IS NULL OR NEW.last_used_step <= OLD.last_used_step");
    // Desativado sem confirmação nunca tem uso registrado.
    expect(up).toContain("WHEN 'disabled' THEN disabled_at IS NOT NULL AND (confirmed_at IS NOT NULL OR last_used_step IS NULL)");
    expect(up).toContain("CREATE INDEX mfa_totp_factors_key_version_idx ON iam.mfa_totp_factors (key_version);");
  });

  it("códigos: hash de 32 bytes com a sua versão; FK composta conta+fator; uso/revogação únicos; só com fator ativo", async () => {
    const { up } = await parts(NAME);
    expect(up).toContain("FOREIGN KEY (account_id, factor_id) REFERENCES iam.mfa_totp_factors (account_id, id) ON DELETE CASCADE");
    expect(up).toContain("CONSTRAINT mfa_totp_factors_account_id_id_key UNIQUE (account_id, id)");
    expect(up).toContain("CONSTRAINT mfa_recovery_codes_hash_key UNIQUE (account_id, key_version, code_hash)");
    expect(up).toContain("CHECK (octet_length(code_hash) = 32)");
    expect(up).toContain("CHECK (used_at IS NULL OR revoked_at IS NULL)");
    const guard = up.slice(up.indexOf("CREATE FUNCTION iam.mfa_recovery_codes_guard"), up.indexOf("CREATE TRIGGER mfa_recovery_codes_guard"));
    expect(guard).toContain("OLD.used_at IS NOT NULL OR OLD.revoked_at IS NOT NULL");
    expect(guard).toContain("factor_status IS DISTINCT FROM 'active'");
    // Leitura do fator com trava (corrida uso × desativação).
    expect(guard).toContain("WHERE f.account_id = NEW.account_id AND f.id = NEW.factor_id FOR SHARE;");
  });

  it("desafios: só o hash do token, 5 min, tentativas uma a uma, consumo único; 'enroll' ⇔ bootstrap da mesma conta, UM desafio válido por autorização", async () => {
    const { up } = await parts(NAME);
    expect(up).toContain("CONSTRAINT mfa_challenges_token_hash_key UNIQUE (token_hash)");
    expect(up).toContain("expires_at <= created_at + interval '5 minutes'");
    expect(up).toContain("CHECK (attempt_count BETWEEN 0 AND 5)");
    expect(up).toContain("CHECK ((purpose = 'enroll') = (bootstrap_id IS NOT NULL))");
    expect(up).toContain("FOREIGN KEY (account_id, bootstrap_id) REFERENCES iam.mfa_bootstrap_authorizations (account_id, id)");
    expect(up).toContain("CHECK (closed_at IS NULL OR (consumed_at IS NULL AND closed_at > expires_at))");
    // Decisão (a): vários desafios por autorização ao longo do tempo, no máximo um não consumido e não encerrado.
    expect(up).not.toContain("UNIQUE (bootstrap_id)");
    expect(up).toContain(
      "CREATE UNIQUE INDEX mfa_challenges_one_open_per_bootstrap_idx ON iam.mfa_challenges (bootstrap_id) WHERE consumed_at IS NULL AND closed_at IS NULL;",
    );
    expect(up).toContain("CREATE INDEX mfa_challenges_bootstrap_idx ON iam.mfa_challenges (bootstrap_id) WHERE bootstrap_id IS NOT NULL;");
    expect(up).toContain("CREATE INDEX mfa_challenges_expires_at_idx ON iam.mfa_challenges (expires_at);");
    const guard = up.slice(up.indexOf("CREATE FUNCTION iam.mfa_challenges_guard"), up.indexOf("CREATE TRIGGER mfa_challenges_guard"));
    expect(guard).toContain("OLD.consumed_at IS NOT NULL OR OLD.closed_at IS NOT NULL");
    expect(guard).toContain("ts > OLD.expires_at");
    expect(guard).toContain("ts <= OLD.expires_at OR NEW.consumed_at IS NOT NULL OR NEW.attempt_count <> OLD.attempt_count");
    expect(guard).toContain("NEW.attempt_count NOT IN (OLD.attempt_count, OLD.attempt_count + 1)");
    expect(guard).toContain("b.consumed_at IS NULL AND b.revoked_at IS NULL AND ts <= b.expires_at");
    expect(guard).toContain("WHERE b.account_id = NEW.account_id AND b.id = NEW.bootstrap_id FOR SHARE;");
    expect(guard).toContain(
      "UPDATE iam.mfa_challenges c SET closed_at = ts WHERE c.bootstrap_id = NEW.bootstrap_id AND c.consumed_at IS NULL AND c.closed_at IS NULL AND c.expires_at < ts;",
    );
    const attempt = up.slice(up.indexOf("CREATE FUNCTION iam.mfa_challenges_attempt_guard"), up.indexOf("CREATE TRIGGER mfa_challenges_attempt_guard"));
    expect(attempt).toContain("NEW.attempt_count IS DISTINCT FROM OLD.attempt_count + 1");
  });

  it("bootstrap: só o hash, até 24 h, uma pendente por conta, consumo/revogação únicos, sem expirar ao consumir", async () => {
    const { up } = await parts(NAME);
    expect(up).toContain("CONSTRAINT mfa_bootstrap_authorizations_token_hash_key UNIQUE (token_hash)");
    expect(up).toContain("expires_at <= created_at + interval '24 hours'");
    expect(up).toContain(
      "CREATE UNIQUE INDEX mfa_bootstrap_authorizations_one_open_idx ON iam.mfa_bootstrap_authorizations (account_id) WHERE consumed_at IS NULL AND revoked_at IS NULL;",
    );
    expect(up).toContain("CHECK (consumed_at IS NULL OR revoked_at IS NULL)");
    const guard = up.slice(up.indexOf("CREATE FUNCTION iam.mfa_bootstrap_authorizations_guard"), up.indexOf("CREATE TRIGGER mfa_bootstrap_authorizations_guard"));
    expect(guard).toContain("ts > OLD.expires_at");
    expect(guard).toContain("não muda mais");
  });

  it("CHECKs ampliados são SUPERCONJUNTOS exatos das listas atuais; o Down restaura as listas atuais", async () => {
    const mfa = await parts(NAME);
    const events = checkList((await parts("add-tenant-switch-audit")).up, "event");
    const scopes = checkList((await parts("create-iam-schema")).up, "scope");
    const reasons = checkList((await parts("add-session-family")).up, "revoked_reason");

    expect(checkList(mfa.up, "event")).toEqual([...events, ...NEW_EVENTS]);
    expect(checkList(mfa.up, "scope")).toEqual([...scopes, "mfa_account", "mfa_ip"]);
    expect(checkList(mfa.up, "revoked_reason")).toEqual([...reasons, "mfa_changed"]);

    expect(checkList(mfa.down, "event")).toEqual(events);
    expect(checkList(mfa.down, "scope")).toEqual(scopes);
    expect(checkList(mfa.down, "revoked_reason")).toEqual(reasons);
  });

  it("privilégios EXATOS do papel de execução: por coluna, sem DELETE/TRUNCATE/REFERENCES/TRIGGER, sem gravar segredo, hash ou token", async () => {
    const { up } = await parts(NAME);
    expect(runtimeGrants(up).map((grant) => `${grant.privileges} ON ${grant.target}`)).toEqual([
      "SELECT (id, account_id, status, secret_ciphertext, secret_nonce, key_version, created_at, pending_expires_at, confirmed_at, last_used_step, last_used_at, disabled_at) ON iam.mfa_totp_factors",
      "INSERT (account_id, secret_ciphertext, secret_nonce, key_version) ON iam.mfa_totp_factors",
      "UPDATE (status, confirmed_at, last_used_step, last_used_at, disabled_at) ON iam.mfa_totp_factors",
      "SELECT (id, account_id, factor_id, code_hash, key_version, created_at, used_at, revoked_at) ON iam.mfa_recovery_codes",
      "INSERT (account_id, factor_id, code_hash, key_version) ON iam.mfa_recovery_codes",
      "UPDATE (used_at, revoked_at) ON iam.mfa_recovery_codes",
      "SELECT (id, account_id, purpose, token_hash, bootstrap_id, created_at, expires_at, attempt_count, consumed_at, closed_at) ON iam.mfa_challenges",
      "INSERT (account_id, purpose, token_hash, bootstrap_id, expires_at, ip_hash, user_agent_hash) ON iam.mfa_challenges",
      "UPDATE (attempt_count, consumed_at, closed_at) ON iam.mfa_challenges",
      "SELECT (id, account_id, token_hash, created_at, expires_at, consumed_at, revoked_at) ON iam.mfa_bootstrap_authorizations",
      "UPDATE (consumed_at) ON iam.mfa_bootstrap_authorizations",
    ]);
    for (const grant of runtimeGrants(up)) expect(grant.rest, grant.target).toBe("");
    const updates = runtimeGrants(up).filter((grant) => grant.privileges.startsWith("UPDATE")).map((grant) => grant.privileges).join(" ");
    for (const column of ["secret_ciphertext", "secret_nonce", "key_version", "code_hash", "token_hash", "account_id", "factor_id", "expires_at", "purpose", "bootstrap_id"]) {
      expect(updates, column).not.toContain(column);
    }
    // No bootstrap, a API só consome: revogar é administrativo.
    expect(runtimeGrants(up).find((grant) => grant.target === "iam.mfa_bootstrap_authorizations" && grant.privileges.startsWith("UPDATE"))!.privileges).toBe(
      "UPDATE (consumed_at)",
    );
    // A API não EMITE autorização de bootstrap (administrativo): nenhum INSERT nessa tabela.
    expect(runtimeGrants(up).some((grant) => grant.target === "iam.mfa_bootstrap_authorizations" && grant.privileges.startsWith("INSERT"))).toBe(false);
    expect(up).not.toMatch(/\bGRANT\s+(ALL|DELETE|TRUNCATE|REFERENCES|TRIGGER)\b/i);
    expect(up).not.toMatch(/WITH GRANT OPTION|OWNER TO|TO PUBLIC/i);
    // Nenhuma tabela existente ganha privilégio novo.
    for (const grant of runtimeGrants(up)) expect(NEW_TABLES.map((table) => `iam.${table}`), grant.target).toContain(grant.target);
  });

  it("Down: trava, verifica TODOS os dados de MFA antes de alterar, restaura CHECKs e remove sem CASCADE na ordem das dependências", async () => {
    const { down } = await parts(NAME);
    const lock = down.indexOf("LOCK TABLE iam.mfa_challenges, iam.mfa_recovery_codes, iam.mfa_totp_factors, iam.mfa_bootstrap_authorizations, iam.auth_events, iam.auth_attempts, iam.sessions IN ACCESS EXCLUSIVE MODE;");
    const guard = down.indexOf("RAISE EXCEPTION 'Rollback de create-iam-mfa interrompido");
    const firstChange = down.search(/ALTER TABLE|DROP /);
    expect(lock).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(lock);
    expect(firstChange).toBeGreaterThan(guard);
    for (const table of NEW_TABLES) expect(down, table).toContain(`EXISTS (SELECT 1 FROM iam.${table})`);
    for (const event of NEW_EVENTS) expect(down, event).toContain(`'${event}'`);
    expect(down).toContain("scope IN ('mfa_account', 'mfa_ip')");
    expect(down).toContain("revoked_reason = 'mfa_changed'");
    expect(down).not.toMatch(/\bCASCADE\b/i);
    expect(down).not.toMatch(/\b(DELETE FROM|TRUNCATE|DROP ROLE|REVOKE)\b/i);
    const drops = [...down.matchAll(/DROP (TABLE|FUNCTION) iam\.(\w+)/g)].map((match) => `${match[1]} ${match[2]}`);
    expect(drops).toEqual([
      "TABLE mfa_challenges",
      "FUNCTION mfa_challenges_guard",
      "FUNCTION mfa_challenges_attempt_guard",
      "TABLE mfa_recovery_codes",
      "FUNCTION mfa_recovery_codes_guard",
      "TABLE mfa_totp_factors",
      "FUNCTION mfa_totp_factors_guard",
      "FUNCTION mfa_totp_factors_step_guard",
      "TABLE mfa_bootstrap_authorizations",
      "FUNCTION mfa_bootstrap_authorizations_guard",
    ]);
  });
});
