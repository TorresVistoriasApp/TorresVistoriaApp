import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";
import { SESSION_REVOKED_REASONS } from "../../server/src/modules/auth/session/session-repository.ts";

/**
 * P1.5.2.5.2 — migrations da elevação MFA e do gerenciamento de sessões, pelo TEXTO (sem banco):
 * A (create-session-mfa-elevations), B (allow-session-management-events), C (add-session-client-label).
 * O efeito real (gatilhos, privilégios, concorrência, rollback) está em session-elevation.integration.test.ts
 * e session-schema.integration.test.ts.
 */

const P15252 = [
  "20261214170000000_create-session-mfa-elevations",
  "20261214170100000_allow-session-management-events",
  "20261214170200000_add-session-client-label",
  "20261214180000000_bind-session-mfa-elevation-proofs",
];

/** Todas as migrations ANTERIORES à P1.5.2.5.2 (até a última da P1.5.2.4), conteúdo com fim de linha LF. */
const PREVIOUS_COUNT = 18;
const PREVIOUS_SHA256 = "8b01a6d4e4edab936643a2ed062623b0a261e039d9d39f0950f35d2ba2df7b90";

const executable = (sql: string) =>
  sql
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n")
    .replace(/\s+/g, " ")
    .trim();

async function migration(name: string) {
  const files = await listMigrationFiles();
  const matches = files.filter((file) => file.endsWith(`_${name}`));
  expect(matches).toHaveLength(1);
  const sql = readFileSync(path.join(MIGRATIONS_DIR, `${matches[0]}.sql`), "utf8");
  const downAt = sql.search(/^\s*--[\s-]*down\s+migration/im);
  expect(downAt).toBeGreaterThan(0);
  return { up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
}

const quoted = (text: string) => [...text.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);

describe("migrations da P1.5.2.5.2: identificadores, ordem e anteriores intactas", () => {
  it("são quatro em sequência, logo depois da P1.5.2.4, sem colisão de carimbo nem data futura", async () => {
    const files = await listMigrationFiles();
    const first = files.indexOf(P15252[0]!);
    expect(files.slice(first, first + 4)).toEqual(P15252);
    expect(files[first - 1]).toBe("20261214120500000_add-mfa-bootstrap-origin");
    const stamps = files.map((file) => file.slice(0, file.indexOf("_")));
    expect(new Set(stamps).size).toBe(stamps.length);
    expect([...stamps].sort()).toEqual(stamps);
    for (const name of P15252) {
      const s = name.slice(0, 17);
      const at = Date.UTC(Number(s.slice(0, 4)), Number(s.slice(4, 6)) - 1, Number(s.slice(6, 8)), Number(s.slice(8, 10)), Number(s.slice(10, 12)));
      expect(at, name).toBeLessThanOrEqual(Date.now());
    }
  });

  it("as migrations anteriores não foram alteradas (hash fixado do conteúdo, fim de linha normalizado)", async () => {
    const files = (await listMigrationFiles()).filter((file) => file < "20261214170000000");
    expect(files).toHaveLength(PREVIOUS_COUNT);
    const hash = createHash("sha256");
    for (const file of files) {
      hash.update(`${file}.sql\n`);
      hash.update(readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8").replace(/\r\n/g, "\n"));
      hash.update("\n");
    }
    expect(hash.digest("hex")).toBe(PREVIOUS_SHA256);
  });
});

describe("migration bind-session-mfa-elevation-proofs (texto)", () => {
  it("chaves únicas compostas novas em códigos e desafios; nenhuma ação em cascata; TODAS as FKs de prova verificadas no COMMIT", async () => {
    const { up } = await migration("bind-session-mfa-elevation-proofs");
    expect(up).toContain("ALTER TABLE iam.mfa_recovery_codes ADD CONSTRAINT mfa_recovery_codes_account_id_id_key UNIQUE (account_id, id);");
    expect(up).toContain("ALTER TABLE iam.mfa_challenges ADD CONSTRAINT mfa_challenges_account_id_id_key UNIQUE (account_id, id);");
    expect(up).not.toMatch(/ON DELETE (CASCADE|SET NULL|RESTRICT)/);
    const fks = [...up.matchAll(/FOREIGN KEY \(([^)]+)\) REFERENCES (iam\.[a-z_]+) \(account_id, id\)( DEFERRABLE INITIALLY DEFERRED)?/g)].map((m) => [m[1], m[2], Boolean(m[3])]);
    expect(fks).toEqual([
      ["account_id, mfa_challenge_id", "iam.mfa_challenges", true],
      ["account_id, mfa_factor_id", "iam.mfa_totp_factors", true],
      ["account_id, mfa_recovery_code_id", "iam.mfa_recovery_codes", true],
      ["account_id, factor_id", "iam.mfa_totp_factors", true],
      ["account_id, recovery_code_id", "iam.mfa_recovery_codes", true],
      ["account_id, login_challenge_id", "iam.mfa_challenges", true],
    ]);
  });

  it("sessão: prova completa ou nenhuma (com mfa_verified_at), uso único do desafio, do passo e do código", async () => {
    const { up } = await migration("bind-session-mfa-elevation-proofs");
    expect(up).toContain(
      "CHECK ( (mfa_challenge_id IS NULL AND mfa_factor_id IS NULL AND mfa_totp_step IS NULL AND mfa_recovery_code_id IS NULL) OR (mfa_challenge_id IS NOT NULL AND mfa_factor_id IS NOT NULL AND mfa_verified_at IS NOT NULL AND ((mfa_totp_step IS NULL) <> (mfa_recovery_code_id IS NULL))) )",
    );
    expect(up).toContain("ADD CONSTRAINT sessions_mfa_challenge_key UNIQUE (mfa_challenge_id)");
    expect(up).toContain("ADD CONSTRAINT sessions_mfa_totp_step_key UNIQUE (mfa_factor_id, mfa_totp_step)");
    expect(up).toContain("ADD CONSTRAINT sessions_mfa_recovery_code_key UNIQUE (mfa_recovery_code_id);");
  });

  it("gatilho da sessão: fator ativo, prova gravada nesta transação e há até 30 s, e a criação CONSOME o desafio de login da conta", async () => {
    const { up } = await migration("bind-session-mfa-elevation-proofs");
    const body = up.slice(up.indexOf("CREATE FUNCTION iam.sessions_mfa_proof()"), up.indexOf("CREATE TRIGGER sessions_mfa_proof"));
    expect(body).toContain("LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS");
    expect(body).toContain("started timestamptz := now(); recent timestamptz := clock_timestamp() - interval '30 seconds';");
    expect(body).toContain("WHERE f.account_id = NEW.account_id AND f.id = NEW.mfa_factor_id AND f.status = 'active'");
    expect(body).toContain("AND f.last_used_step = NEW.mfa_totp_step AND f.last_used_at >= started AND f.last_used_at >= recent");
    expect(body).toContain(
      "WHERE c.account_id = NEW.account_id AND c.id = NEW.mfa_recovery_code_id AND c.factor_id = NEW.mfa_factor_id AND c.used_at IS NOT NULL AND c.revoked_at IS NULL AND c.used_at >= started AND c.used_at >= recent",
    );
    expect(body).toContain(
      "UPDATE iam.mfa_challenges c SET consumed_at = now() WHERE c.account_id = NEW.account_id AND c.id = NEW.mfa_challenge_id AND c.purpose = 'login' AND c.consumed_at IS NULL AND c.closed_at IS NULL;",
    );
    expect(body).toContain("IF consumed <> 1 THEN RAISE EXCEPTION");
    expect(body).toContain(
      "IF (NEW.mfa_challenge_id, NEW.mfa_factor_id, NEW.mfa_totp_step, NEW.mfa_recovery_code_id) IS DISTINCT FROM (OLD.mfa_challenge_id, OLD.mfa_factor_id, OLD.mfa_totp_step, OLD.mfa_recovery_code_id) THEN RAISE EXCEPTION",
    );
    expect(up).toContain(
      "CREATE TRIGGER sessions_mfa_proof BEFORE INSERT OR UPDATE OF mfa_challenge_id, mfa_factor_id, mfa_totp_step, mfa_recovery_code_id ON iam.sessions FOR EACH ROW EXECUTE FUNCTION iam.sessions_mfa_proof();",
    );
  });

  it("elevação: CHECK por fonte, uso único, recência de 30 s e, na fonte login, IGUALDADE exata com a prova da sessão (sem comparação de horários de criação)", async () => {
    const { up } = await migration("bind-session-mfa-elevation-proofs");
    expect(up).toContain(
      "WHEN 'totp' THEN totp_step IS NOT NULL AND recovery_code_id IS NULL AND login_challenge_id IS NULL WHEN 'recovery_code' THEN recovery_code_id IS NOT NULL AND totp_step IS NULL AND login_challenge_id IS NULL WHEN 'login' THEN login_challenge_id IS NOT NULL AND ((totp_step IS NULL) <> (recovery_code_id IS NULL)) ELSE false",
    );
    expect(up).toContain("ADD CONSTRAINT session_mfa_elevations_totp_step_key UNIQUE (factor_id, totp_step)");
    expect(up).toContain("ADD CONSTRAINT session_mfa_elevations_recovery_code_key UNIQUE (recovery_code_id)");
    expect(up).toContain("ADD CONSTRAINT session_mfa_elevations_login_challenge_key UNIQUE (login_challenge_id);");
    const body = up.slice(up.indexOf("CREATE FUNCTION iam.session_mfa_elevations_proof()"), up.indexOf("CREATE TRIGGER session_mfa_elevations_proof"));
    expect(body).toContain("AND f.last_used_step = NEW.totp_step AND f.last_used_at >= recent");
    expect(body).toContain(
      "WHERE c.account_id = NEW.account_id AND c.id = NEW.recovery_code_id AND c.factor_id = NEW.factor_id AND c.used_at IS NOT NULL AND c.revoked_at IS NULL AND c.used_at >= recent",
    );
    expect(body).toContain(
      "AND s.mfa_verified_at IS NOT NULL AND s.mfa_challenge_id = NEW.login_challenge_id AND s.mfa_factor_id = NEW.factor_id AND s.mfa_totp_step IS NOT DISTINCT FROM NEW.totp_step AND s.mfa_recovery_code_id IS NOT DISTINCT FROM NEW.recovery_code_id AND c.consumed_at IS NOT NULL AND c.consumed_at >= recent",
    );
    expect(body).not.toMatch(/created_at/);
    expect(up).not.toMatch(/SECURITY DEFINER/);
    expect("session_mfa_elevations_guard" < "session_mfa_elevations_proof").toBe(true);
  });

  it("privilégios: só INSERT nas quatro colunas da prova da elevação (sessões já têm INSERT na tabela); Up e Down recusam com dados", async () => {
    const { up, down } = await migration("bind-session-mfa-elevation-proofs");
    const grants = [...up.matchAll(/GRANT ([^;]+?) ON ([^;]+?) TO ([a-z_]+);/g)].map((m) => `${m[1]} ON ${m[2]} TO ${m[3]}`);
    expect(grants).toEqual(["INSERT (factor_id, totp_step, recovery_code_id, login_challenge_id) ON iam.session_mfa_elevations TO torres_runtime"]);
    expect(up.indexOf("IF EXISTS (SELECT 1 FROM iam.session_mfa_elevations) THEN RAISE EXCEPTION")).toBeLessThan(up.indexOf("ALTER TABLE"));
    expect(down.indexOf("LOCK TABLE iam.sessions, iam.session_mfa_elevations IN ACCESS EXCLUSIVE MODE;")).toBe(0);
    expect(down).toContain(
      "IF EXISTS (SELECT 1 FROM iam.session_mfa_elevations) OR EXISTS (SELECT 1 FROM iam.sessions WHERE mfa_challenge_id IS NOT NULL) THEN RAISE EXCEPTION",
    );
    expect(down).toContain("REVOKE INSERT (factor_id, totp_step, recovery_code_id, login_challenge_id) ON iam.session_mfa_elevations FROM torres_runtime;");
    for (const column of ["mfa_challenge_id", "mfa_factor_id", "mfa_totp_step", "mfa_recovery_code_id"]) expect(down).toContain(`DROP COLUMN ${column}`);
    expect(down).toContain("ALTER TABLE iam.mfa_challenges DROP CONSTRAINT mfa_challenges_account_id_id_key;");
    expect(down).toContain("ALTER TABLE iam.mfa_recovery_codes DROP CONSTRAINT mfa_recovery_codes_account_id_id_key;");
  });
});

describe("migration A — create-session-mfa-elevations (texto)", () => {
  it("tabela com FK composta para a sessão e a conta, fontes fechadas, teto de 15 min e chave única composta em iam.sessions", async () => {
    const { up } = await migration("create-session-mfa-elevations");
    expect(up).toContain("ALTER TABLE iam.sessions ADD CONSTRAINT sessions_id_account_id_key UNIQUE (id, account_id);");
    expect(up).not.toMatch(/ALTER TABLE iam\.sessions DROP|DROP CONSTRAINT/);
    expect(up).toContain(
      "CONSTRAINT session_mfa_elevations_session_fkey FOREIGN KEY (session_id, account_id) REFERENCES iam.sessions (id, account_id) ON DELETE CASCADE",
    );
    expect(up).toContain("CHECK (source IN ('login', 'totp', 'recovery_code'))");
    expect(up).toContain("CHECK (expires_at > created_at AND expires_at <= created_at + interval '15 minutes')");
    expect(up).toContain(
      "CREATE INDEX session_mfa_elevations_open_idx ON iam.session_mfa_elevations (session_id, expires_at) WHERE revoked_at IS NULL;",
    );
  });

  it("gatilhos plpgsql com search_path fixo, sem SECURITY DEFINER; sessão ativa da mesma conta travada FOR SHARE; TOTP ativo; imutável; revogação única", async () => {
    const { up } = await migration("create-session-mfa-elevations");
    expect(up).not.toMatch(/SECURITY DEFINER/);
    expect([...up.matchAll(/CREATE FUNCTION (\S+)\(\) RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS/g)].map((m) => m[1])).toEqual([
      "iam.session_mfa_elevations_guard",
      "iam.sessions_revoke_mfa_elevations",
    ]);
    const guard = up.slice(up.indexOf("CREATE FUNCTION iam.session_mfa_elevations_guard()"), up.indexOf("CREATE TRIGGER session_mfa_elevations_guard"));
    expect(guard).toContain("NEW.created_at := ts;");
    expect(guard).toContain(
      "WHERE s.id = NEW.session_id AND s.account_id = NEW.account_id AND s.revoked_at IS NULL AND s.idle_expires_at > ts AND s.absolute_expires_at > ts AND a.status = 'active' FOR SHARE OF s;",
    );
    expect(guard).toContain("SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = NEW.account_id AND f.status = 'active'");
    expect(guard).toContain(
      "IF (NEW.id, NEW.session_id, NEW.account_id, NEW.source, NEW.created_at, NEW.expires_at) IS DISTINCT FROM (OLD.id, OLD.session_id, OLD.account_id, OLD.source, OLD.created_at, OLD.expires_at) THEN RAISE EXCEPTION",
    );
    expect(guard).toContain("IF OLD.revoked_at IS NOT NULL THEN IF NEW.revoked_at IS DISTINCT FROM OLD.revoked_at THEN RAISE EXCEPTION");
    expect(up).toContain(
      "CREATE TRIGGER sessions_revoke_mfa_elevations AFTER UPDATE OF revoked_at ON iam.sessions FOR EACH ROW EXECUTE FUNCTION iam.sessions_revoke_mfa_elevations();",
    );
  });

  it("privilégios mínimos do papel de execução: SELECT, INSERT por coluna, UPDATE só de revoked_at; nada mais", async () => {
    const { up, down } = await migration("create-session-mfa-elevations");
    const grants = [...up.matchAll(/GRANT ([^;]+?) ON ([^;]+?) TO ([a-z_]+);/g)].map((m) => `${m[1]} ON ${m[2]} TO ${m[3]}`);
    expect(grants).toEqual([
      "SELECT ON iam.session_mfa_elevations TO torres_runtime",
      "INSERT (session_id, account_id, source, expires_at) ON iam.session_mfa_elevations TO torres_runtime",
      "UPDATE (revoked_at) ON iam.session_mfa_elevations TO torres_runtime",
    ]);
    expect(up).not.toMatch(/GRANT [^;]*\b(DELETE|TRUNCATE|TRIGGER|REFERENCES)\b|GRANT OPTION|TO PUBLIC|TO torres_app/);
    expect(down).toContain("IF EXISTS (SELECT 1 FROM iam.session_mfa_elevations) THEN RAISE EXCEPTION");
    expect(down).toContain("REVOKE ALL ON iam.session_mfa_elevations FROM torres_runtime;");
    expect(down).toContain("ALTER TABLE iam.sessions DROP CONSTRAINT sessions_id_account_id_key;");
  });
});

describe("migration B — allow-session-management-events (texto)", () => {
  const checkOf = (text: string) => {
    const at = text.indexOf("ADD CONSTRAINT auth_events_event_check");
    return quoted(text.slice(at, text.indexOf("));", at)));
  };
  const policyOf = (text: string) => {
    const at = text.indexOf("CREATE POLICY auth_events_runtime_insert");
    return quoted(text.slice(at, text.indexOf("));", at)));
  };
  const reasonsOf = (text: string) => {
    const at = text.indexOf("ADD CONSTRAINT sessions_revoked_reason_check");
    return quoted(text.slice(at, text.indexOf("));", at)));
  };

  it("B4: SESSION_REVOKED_REASONS tem exatamente os motivos do CHECK vigente (última migration que o define)", async () => {
    const ups = (await listMigrationFiles()).map((file) => executable(readFileSync(path.join(MIGRATIONS_DIR, `${file}.sql`), "utf8").split(/^\s*--[\s-]*down\s+migration/im)[0]!));
    const latest = ups.filter((up) => up.includes("ADD CONSTRAINT sessions_revoked_reason_check")).at(-1)!;
    expect([...SESSION_REVOKED_REASONS].sort()).toEqual(reasonsOf(latest).sort());
  });

  it("CHECK e política são superconjuntos do M5; Down restaura exatamente os anteriores", async () => {
    const { up, down } = await migration("allow-session-management-events");
    const m5 = await migration("restrict-runtime-auth-events");
    expect(checkOf(up)).toEqual([...checkOf(m5.up), "mfa_elevated"]);
    expect(policyOf(up)).toEqual([...policyOf(m5.up), "mfa_elevated", "session_revoked", "logout_all"]);
    expect(checkOf(down)).toEqual(checkOf(m5.up));
    expect(policyOf(down)).toEqual(policyOf(m5.up));
    expect(up).not.toMatch(/\bGRANT\b|SECURITY DEFINER|FORCE ROW LEVEL SECURITY/);
    expect(down).toContain("IF EXISTS (SELECT 1 FROM iam.auth_events WHERE event = 'mfa_elevated') OR EXISTS (SELECT 1 FROM iam.sessions WHERE revoked_reason = 'user_revoked') THEN RAISE EXCEPTION");
  });

  it("motivos de revogação: + user_revoked, nenhum existente removido; Down restaura a lista da P1.5.2.2", async () => {
    const { up, down } = await migration("allow-session-management-events");
    const before = [
      "logout",
      "logout_all",
      "password_changed",
      "password_reset",
      "account_disabled",
      "account_deleted",
      "role_changed",
      "tenant_changed",
      "mfa_elevated",
      "rotated",
      "admin",
      "token_reuse",
      "mfa_changed",
    ];
    expect(reasonsOf(up)).toEqual([...before, "user_revoked"]);
    expect(reasonsOf(down)).toEqual(before);
  });
});

describe("migration C — add-session-client-label (texto)", () => {
  it("coluna opcional de até 64 caracteres sem controle; sem privilégio novo; Down recusa com rótulos gravados", async () => {
    const { up, down } = await migration("add-session-client-label");
    expect(up).toContain("ADD COLUMN client_label text");
    expect(up).toContain("CHECK (client_label IS NULL OR (char_length(client_label) BETWEEN 1 AND 64 AND client_label !~ '[[:cntrl:]]'))");
    expect(up).not.toMatch(/\bGRANT\b|\bREVOKE\b|NOT NULL/);
    expect(down).toContain("IF EXISTS (SELECT 1 FROM iam.sessions WHERE client_label IS NOT NULL) THEN RAISE EXCEPTION");
    expect(down).toContain("DROP COLUMN client_label;");
  });
});
