import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SessionConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { DatabaseQueryError } from "../../server/src/infra/database/postgres.ts";
import { MIGRATIONS_DIR, listMigrationFiles } from "../../server/src/infra/database/migrations.ts";
import {
  MFA_CHALLENGE_COOKIE_PATH,
  mfaChallengeCookieProfile,
  readMfaChallengeCookie,
  serializeExpiredMfaChallengeCookie,
  serializeMfaChallengeCookie,
} from "../../server/src/modules/auth/http/mfa-challenge-cookie.ts";
import {
  BOOTSTRAP_ISSUER_SQL,
  ISSUE_BOOTSTRAP_SQL,
  LOCK_BOOTSTRAP_TARGET_SQL,
  type MfaBootstrapError,
  REVOKE_BOOTSTRAP_SQL,
  issueMfaBootstrapAuthorization,
  revokeMfaBootstrapAuthorization,
} from "../../server/src/modules/auth/mfa/mfa-bootstrap.ts";
import { LOCK_REVOCATION_ACCOUNTS_SQL } from "../../server/src/modules/auth/mfa/mfa-bootstrap-revocation-repository.ts";
import {
  CONSUME_LOGIN_CHALLENGE_SQL,
  COUNT_MFA_ATTEMPT_SQL,
  DELETE_EXPIRED_CHALLENGES_SQL,
  FIND_LOGIN_CHALLENGE_SQL,
  INCREMENT_CHALLENGE_ATTEMPT_SQL,
  ISSUE_LOGIN_CHALLENGE_SQL,
  LOCK_LOGIN_CHALLENGE_SQL,
  MFA_CHALLENGE_MAX_ATTEMPTS,
} from "../../server/src/modules/auth/mfa/mfa-challenge-repository.ts";
import { COUNT_MFA_ATTEMPTS_SQL, READ_MFA_ATTEMPT_STATE_SQL } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import { MFA_LOCKOUT_POLICY, lockedUntilMs, lockoutDurationMs } from "../../server/src/modules/auth/mfa/mfa-lockout.ts";
import { MFA_CHALLENGE_TTL_MS } from "../../server/src/modules/auth/mfa/mfa-login-service.ts";
import {
  MFA_CHALLENGE_MIN_RETENTION_DAYS,
  MFA_CHALLENGE_RETENTION_DAYS,
  purgeExpiredChallenges,
} from "../../server/src/modules/auth/mfa/mfa-retention.ts";

/**
 * P1.5.2.4 — partes sem banco do endurecimento e do desafio de MFA no login: texto das três migrations (M5
 * RLS de auth_events, M6 elegibilidade do bootstrap, guarda de retenção dos desafios), SQL do desafio, conta
 * do bloqueio progressivo, cookie do desafio, limpeza em lotes e validação do bootstrap administrativo. O
 * efeito real (privilégios, gatilhos, corridas) está em mfa-login.integration.test.ts.
 */

const DAY_MS = 24 * 60 * 60_000;
const MIN = 60_000;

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
  const index = (suffix: string) => files.findIndex((file) => file.endsWith(`_${suffix}`));
  return { index, at: index(name), up: executable(sql.slice(0, downAt)), down: executable(sql.slice(downAt)) };
}

const API_EVENTS = [
  "login_succeeded",
  "login_failed",
  "logout",
  "tenant_switched",
  "mfa_enrollment_started",
  "mfa_enrolled",
  "mfa_verified",
  "mfa_failed",
  "mfa_recovery_used",
  "mfa_challenge_issued",
  "mfa_lockout",
];

const quotedList = (text: string) => [...text.matchAll(/'([a-z_]+)'/g)].map((match) => match[1]);

const P1524 = [
  "20261214120100000_restrict-runtime-auth-events",
  "20261214120200000_harden-mfa-bootstrap-authorization",
  "20261214120300000_add-mfa-challenge-retention-guard",
  "20261214120400000_harden-mfa-bootstrap-issuer-and-revoker",
  "20261214120500000_add-mfa-bootstrap-origin",
];

describe("migrations da P1.5.2.4: identificadores e ordem", () => {
  it("são cinco, em sequência, logo depois da P1.5.2.3, sem colisão de carimbo nem data futura", async () => {
    const files = await listMigrationFiles();
    // Contíguas (etapas posteriores vêm depois delas): a posição é relativa à primeira.
    const first = files.indexOf(P1524[0]!);
    expect(first).toBeGreaterThan(0);
    expect(files.slice(first, first + 5)).toEqual(P1524);
    expect(files[first - 1]).toBe("20261214120000000_revoke-runtime-mfa-stamped-columns");
    const stamps = files.map((file) => file.slice(0, file.indexOf("_")));
    expect(new Set(stamps).size).toBe(stamps.length);
    expect([...stamps].sort()).toEqual(stamps);
    for (const name of P1524) {
      const stamp = name.slice(0, 17);
      const at = Date.UTC(Number(stamp.slice(0, 4)), Number(stamp.slice(4, 6)) - 1, Number(stamp.slice(6, 8)), Number(stamp.slice(8, 10)), Number(stamp.slice(10, 12)));
      expect(at, name).toBeLessThanOrEqual(Date.now());
    }
  });
});

describe("migration restrict-runtime-auth-events (M5, texto)", () => {
  it("vem depois de create-iam-mfa e da revogação das colunas carimbadas", async () => {
    const { index, at } = await migration("restrict-runtime-auth-events");
    expect(at).toBeGreaterThan(index("create-iam-mfa"));
    expect(at).toBeGreaterThan(index("revoke-runtime-mfa-stamped-columns"));
  });

  it("Up: RLS sem FORCE, INSERT só da lista fechada de eventos da API e SELECT só para o RETURNING", async () => {
    const { up } = await migration("restrict-runtime-auth-events");
    expect(up).toContain("ALTER TABLE iam.auth_events ENABLE ROW LEVEL SECURITY;");
    expect(up).not.toMatch(/FORCE ROW LEVEL SECURITY|\bGRANT\b|SECURITY DEFINER|\bTO PUBLIC\b|\bTO torres_app\b/i);
    const insert = up.slice(up.indexOf("CREATE POLICY auth_events_runtime_insert"), up.indexOf("CREATE POLICY auth_events_runtime_returning"));
    expect(insert).toMatch(/^CREATE POLICY auth_events_runtime_insert ON iam\.auth_events FOR INSERT TO torres_runtime WITH CHECK \(event IN \(/);
    expect(quotedList(insert).sort()).toEqual([...API_EVENTS].sort());
    // Nunca os administrativos nem os sem uso.
    for (const event of ["mfa_bootstrap_issued", "mfa_bootstrap_consumed", "mfa_bootstrap_revoked", "mfa_disabled", "password_reset_completed", "account_unlocked"]) {
      expect(insert).not.toContain(`'${event}'`);
    }
    expect(up).toContain("CREATE POLICY auth_events_runtime_returning ON iam.auth_events FOR SELECT TO torres_runtime USING (true);");
    expect([...up.matchAll(/CREATE POLICY/g)]).toHaveLength(2);
  });

  it("Up: o CHECK é superconjunto do anterior (+ mfa_challenge_issued, mfa_lockout); Down o restaura exatamente", async () => {
    const { up, down } = await migration("restrict-runtime-auth-events");
    const checkOf = (text: string) => quotedList(text.slice(text.indexOf("ADD CONSTRAINT auth_events_event_check"), text.indexOf("));", text.indexOf("ADD CONSTRAINT auth_events_event_check"))));
    const after = checkOf(up);
    const before = checkOf(down);
    expect(before).toHaveLength(23);
    expect(after).toEqual([...before, "mfa_challenge_issued", "mfa_lockout"]);
    for (const event of API_EVENTS) expect(after).toContain(event);
  });

  it("Down: trava, recusa se já há eventos novos, remove as políticas e desliga a RLS", async () => {
    const { down } = await migration("restrict-runtime-auth-events");
    expect(down.indexOf("LOCK TABLE iam.auth_events IN ACCESS EXCLUSIVE MODE;")).toBe(0);
    expect(down).toContain("IF EXISTS (SELECT 1 FROM iam.auth_events WHERE event IN ('mfa_challenge_issued', 'mfa_lockout')) THEN RAISE EXCEPTION");
    expect(down).toContain("DROP POLICY auth_events_runtime_returning ON iam.auth_events;");
    expect(down).toContain("DROP POLICY auth_events_runtime_insert ON iam.auth_events;");
    expect(down).toContain("ALTER TABLE iam.auth_events DISABLE ROW LEVEL SECURITY;");
    expect(down.indexOf("RAISE EXCEPTION")).toBeLessThan(down.indexOf("DROP POLICY"));
  });
});

describe("migration harden-mfa-bootstrap-authorization (M6, texto)", () => {
  it("um gatilho BEFORE INSERT OR UPDATE OF consumed_at, função plpgsql com search_path fixo, sem SECURITY DEFINER nem privilégio novo", async () => {
    const { up, down, index, at } = await migration("harden-mfa-bootstrap-authorization");
    expect(at).toBeGreaterThan(index("restrict-runtime-auth-events"));
    expect(up).toContain(
      "CREATE FUNCTION iam.mfa_bootstrap_authorizations_eligibility() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS",
    );
    expect(up).toContain(
      "CREATE TRIGGER mfa_bootstrap_authorizations_eligibility BEFORE INSERT OR UPDATE OF consumed_at ON iam.mfa_bootstrap_authorizations FOR EACH ROW EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_eligibility();",
    );
    expect(up).not.toMatch(/SECURITY DEFINER|\bGRANT\b|\bREVOKE\b|\bALTER TABLE\b|\bDROP\b/i);
    expect(down).toBe(
      "DROP TRIGGER mfa_bootstrap_authorizations_eligibility ON iam.mfa_bootstrap_authorizations; DROP FUNCTION iam.mfa_bootstrap_authorizations_eligibility();",
    );
  });

  it("regra: alvo ativo, administrador (plataforma OU SUPER_ADMIN de empresa trial/active) e sem MFA; emissor só administrador da PLATAFORMA", async () => {
    const { up } = await migration("harden-mfa-bootstrap-authorization");
    expect(up).toContain("SELECT a.status = 'active' AND ( EXISTS (SELECT 1 FROM iam.platform_admins pa WHERE pa.account_id = a.id AND pa.status = 'active')");
    expect(up).toContain("m.status = 'active' AND m.role = 'SUPER_ADMIN' AND t.status IN ('trial', 'active')");
    expect(up).toContain("AND NOT EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active')");
    expect(up).toContain("IF target_ok IS DISTINCT FROM true THEN RAISE EXCEPTION");
    // Emissor: conta ativa E administrador ativo da plataforma (membership de empresa não conta).
    const issuer = up.slice(up.indexOf("IF TG_OP = 'INSERT' THEN"), up.indexOf("RETURN NEW; END IF;", up.indexOf("IF TG_OP = 'INSERT' THEN")));
    expect(issuer).toContain("SELECT 1 FROM iam.accounts a JOIN iam.platform_admins pa ON pa.account_id = a.id WHERE a.id = NEW.issued_by_account_id AND a.status = 'active' AND pa.status = 'active'");
    expect(issuer).not.toContain("memberships");
    // Consumo: só junto com o desafio de cadastro concluído desta autorização e desta conta.
    expect(up).toContain(
      "SELECT 1 FROM iam.mfa_challenges c WHERE c.bootstrap_id = OLD.id AND c.account_id = OLD.account_id AND c.purpose = 'enroll' AND c.consumed_at IS NOT NULL",
    );
    expect(up).toContain("IF TG_OP = 'UPDATE' AND NOT (OLD.consumed_at IS NULL AND NEW.consumed_at IS NOT NULL) THEN RETURN NEW;");
    expect([...up.matchAll(/USING ERRCODE = 'check_violation'/g)]).toHaveLength(3);
  });
});

describe("migration add-mfa-challenge-retention-guard (texto)", () => {
  it("BEFORE DELETE: cascata passa; desafio ainda válido é recusado; nenhum privilégio novo", async () => {
    const { up, down, index, at } = await migration("add-mfa-challenge-retention-guard");
    expect(at).toBeGreaterThan(index("harden-mfa-bootstrap-authorization"));
    expect(up).toContain("CREATE FUNCTION iam.mfa_challenges_delete_guard() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS");
    expect(up).toContain("IF pg_trigger_depth() > 1 THEN RETURN OLD;");
    expect(up).toContain(
      "IF OLD.consumed_at IS NULL AND OLD.closed_at IS NULL AND clock_timestamp() <= OLD.expires_at THEN RAISE EXCEPTION 'Desafio de MFA ainda válido não pode ser excluído.' USING ERRCODE = 'check_violation';",
    );
    expect(up).toContain("CREATE TRIGGER mfa_challenges_delete_guard BEFORE DELETE ON iam.mfa_challenges FOR EACH ROW EXECUTE FUNCTION iam.mfa_challenges_delete_guard();");
    expect(up).not.toMatch(/SECURITY DEFINER|\bGRANT\b|\bREVOKE\b|\bALTER TABLE\b|\bDROP\b/i);
    expect(down).toBe("DROP TRIGGER mfa_challenges_delete_guard ON iam.mfa_challenges; DROP FUNCTION iam.mfa_challenges_delete_guard();");
  });
});

describe("migration harden-mfa-bootstrap-issuer-and-revoker (texto)", () => {
  it("Up: coluna do autor da revogação com FK e CHECKs; elegibilidade com emissor exigindo TOTP ativo; gatilho do autor", async () => {
    const { up, down } = await migration("harden-mfa-bootstrap-issuer-and-revoker");
    expect(up).toContain("ADD COLUMN revoked_by_account_id uuid REFERENCES iam.accounts (id) ON DELETE SET NULL");
    expect(up).toContain("CHECK (revoked_by_account_id IS NULL OR revoked_at IS NOT NULL)");
    expect(up).toContain("CHECK (revoked_by_account_id IS NULL OR revoked_by_account_id <> account_id)");
    expect(up).toContain("CREATE OR REPLACE FUNCTION iam.mfa_bootstrap_authorizations_eligibility()");
    expect(up).toContain(
      "WHERE a.id = NEW.issued_by_account_id AND a.status = 'active' AND pa.status = 'active' AND EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active')",
    );
    expect(up).toContain(
      "CREATE TRIGGER mfa_bootstrap_authorizations_revoker BEFORE INSERT OR UPDATE OF revoked_at, revoked_by_account_id ON iam.mfa_bootstrap_authorizations FOR EACH ROW EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_revoker();",
    );
    expect(up).toContain("IF OLD.issued_by_account_id IS NOT NULL THEN RAISE EXCEPTION 'Revogação de autorização emitida por administrador exige o autor.'");
    expect(up).toContain("AND NOT (NEW.revoked_by_account_id IS NULL AND pg_trigger_depth() > 1) THEN RAISE EXCEPTION");
    expect(up).not.toMatch(/SECURITY DEFINER|\bGRANT\b|\bREVOKE\b/);
    // Down: recusa com autoria gravada; restaura a função de M6 (sem a exigência de TOTP do emissor).
    expect(down.indexOf("LOCK TABLE iam.mfa_bootstrap_authorizations IN ACCESS EXCLUSIVE MODE;")).toBe(0);
    expect(down).toContain("IF EXISTS (SELECT 1 FROM iam.mfa_bootstrap_authorizations WHERE revoked_by_account_id IS NOT NULL) THEN RAISE EXCEPTION");
    expect(down).toContain("DROP COLUMN revoked_by_account_id;");
    const restored = down.slice(down.indexOf("CREATE OR REPLACE FUNCTION iam.mfa_bootstrap_authorizations_eligibility()"));
    const m6 = (await migration("harden-mfa-bootstrap-authorization")).up;
    const original = m6.slice(m6.indexOf("CREATE FUNCTION iam.mfa_bootstrap_authorizations_eligibility()"), m6.indexOf("CREATE TRIGGER"));
    expect(restored.trim()).toBe(original.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION").trim());
  });
});

describe("migration add-mfa-bootstrap-origin (texto)", () => {
  it("Up: coluna origin NOT NULL com backfill pelo emissor, CHECKs de domínio e coerência, gatilho de origem, sem privilégio novo", async () => {
    const { up } = await migration("add-mfa-bootstrap-origin");
    expect(up).toContain("ALTER TABLE iam.mfa_bootstrap_authorizations ADD COLUMN origin text;");
    expect(up).toContain(
      "UPDATE iam.mfa_bootstrap_authorizations SET origin = CASE WHEN issued_by_account_id IS NULL THEN 'emergency' ELSE 'administrator' END;",
    );
    expect(up).toContain("ALTER COLUMN origin SET NOT NULL");
    expect(up).toContain("CHECK (origin IN ('administrator', 'emergency'))");
    expect(up).toContain("CHECK (origin = 'administrator' OR issued_by_account_id IS NULL)");
    expect(up).toContain(
      "CREATE FUNCTION iam.mfa_bootstrap_authorizations_origin() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS",
    );
    expect(up).toContain(
      "CREATE TRIGGER mfa_bootstrap_authorizations_origin BEFORE INSERT OR UPDATE OF origin, issued_by_account_id ON iam.mfa_bootstrap_authorizations FOR EACH ROW EXECUTE FUNCTION iam.mfa_bootstrap_authorizations_origin();",
    );
    expect(up).not.toMatch(/SECURITY DEFINER|\bGRANT\b|\bREVOKE\b/);
  });

  it("gatilho de origem: deriva na emissão, recusa origem incoerente, origem imutável, emissor só vira NULL pela FK (aninhada e conta já excluída)", async () => {
    const { up } = await migration("add-mfa-bootstrap-origin");
    const body = up.slice(up.indexOf("CREATE FUNCTION iam.mfa_bootstrap_authorizations_origin()"), up.indexOf("CREATE TRIGGER mfa_bootstrap_authorizations_origin"));
    expect(body).toContain("derived := CASE WHEN NEW.issued_by_account_id IS NULL THEN 'emergency' ELSE 'administrator' END;");
    expect(body).toContain("IF NEW.origin IS NOT NULL AND NEW.origin IS DISTINCT FROM derived THEN RAISE EXCEPTION");
    expect(body).toContain("NEW.origin := derived;");
    expect(body).toContain("IF NEW.origin IS DISTINCT FROM OLD.origin THEN RAISE EXCEPTION");
    expect(body).toContain(
      "NEW.issued_by_account_id IS NULL AND pg_trigger_depth() > 1 AND NOT EXISTS (SELECT 1 FROM iam.accounts a WHERE a.id = OLD.issued_by_account_id)",
    );
    expect([...body.matchAll(/USING ERRCODE = 'check_violation'/g)]).toHaveLength(3);
  });

  it("revogação sem autor só para origem emergencial; Down recusa com administrativa sem emissor e restaura a função anterior", async () => {
    const { up, down } = await migration("add-mfa-bootstrap-origin");
    expect(up).toContain("CREATE OR REPLACE FUNCTION iam.mfa_bootstrap_authorizations_revoker()");
    expect(up).toContain("IF OLD.origin IS DISTINCT FROM 'emergency' THEN RAISE EXCEPTION 'Revogação de autorização emitida por administrador exige o autor.'");
    expect(up).not.toContain("IF OLD.issued_by_account_id IS NOT NULL THEN");
    expect(down.indexOf("LOCK TABLE iam.mfa_bootstrap_authorizations IN ACCESS EXCLUSIVE MODE;")).toBe(0);
    expect(down).toContain(
      "IF EXISTS (SELECT 1 FROM iam.mfa_bootstrap_authorizations WHERE origin = 'administrator' AND issued_by_account_id IS NULL) THEN RAISE EXCEPTION",
    );
    expect(down).toContain("DROP COLUMN origin;");
    const previous = (await migration("harden-mfa-bootstrap-issuer-and-revoker")).up;
    const original = previous.slice(previous.indexOf("CREATE FUNCTION iam.mfa_bootstrap_authorizations_revoker()"), previous.indexOf("CREATE TRIGGER mfa_bootstrap_authorizations_revoker"));
    const restored = down.slice(down.indexOf("CREATE OR REPLACE FUNCTION iam.mfa_bootstrap_authorizations_revoker()"), down.indexOf("DROP TRIGGER mfa_bootstrap_authorizations_origin"));
    expect(restored.trim()).toBe(original.replace("CREATE FUNCTION", "CREATE OR REPLACE FUNCTION").trim());
  });
});

describe("SQL do desafio de login (texto)", () => {
  it("emissão: só hash do token, prazo pelo relógio do banco, propósito login, auditoria na mesma instrução", () => {
    const sql = executable(ISSUE_LOGIN_CHALLENGE_SQL);
    expect(sql).toContain("INSERT INTO iam.mfa_challenges");
    expect(sql).toContain("'login'");
    expect(sql).toContain("now() +");
    expect(sql).toContain("'mfa_challenge_issued'");
    expect(sql).not.toMatch(/\btoken\b(?!_hash)/);
  });

  it("leitura: utilizável = não consumido, não encerrado, não expirado e abaixo do limite de tentativas; a trava é FOR NO KEY UPDATE", () => {
    for (const text of [FIND_LOGIN_CHALLENGE_SQL, LOCK_LOGIN_CHALLENGE_SQL]) {
      const sql = executable(text);
      expect(sql).toContain("purpose = 'login'");
      expect(sql).toMatch(/consumed_at IS NULL/);
      expect(sql).toMatch(/closed_at IS NULL/);
      expect(sql).toMatch(/expires_at/);
      expect(sql).toContain(`attempt_count < ${MFA_CHALLENGE_MAX_ATTEMPTS}`);
    }
    expect(executable(LOCK_LOGIN_CHALLENGE_SQL)).toMatch(/FOR NO KEY UPDATE$/);
    expect(executable(FIND_LOGIN_CHALLENGE_SQL)).not.toMatch(/FOR (NO KEY )?UPDATE/);
  });

  it("consumo e tentativa só alteram desafio ainda aberto; contagem de tokens inválidos em iam.auth_attempts", () => {
    expect(executable(CONSUME_LOGIN_CHALLENGE_SQL)).toMatch(/consumed_at IS NULL/);
    expect(executable(INCREMENT_CHALLENGE_ATTEMPT_SQL)).toContain("attempt_count = c.attempt_count + 1");
    expect(executable(COUNT_MFA_ATTEMPT_SQL)).toContain("iam.auth_attempts");
  });

  it("limites por FALHAS: janela excedida = attempt_count >= máximo; leitura sem escrita; incremento com IP opcional", () => {
    const state = executable(READ_MFA_ATTEMPT_STATE_SQL);
    expect(state).toMatch(/^SELECT /);
    expect(state).not.toMatch(/INSERT|UPDATE|DELETE|FOR (NO KEY )?UPDATE/);
    expect(state.match(/aa\.attempt_count >= \$3/g)).toHaveLength(2);
    expect(state).toContain("aa.scope = 'mfa_account' AND aa.key_hash = $1");
    expect(state).toContain("aa.scope = 'mfa_ip' AND aa.key_hash = $2::bytea");
    expect(executable(COUNT_MFA_ATTEMPTS_SQL)).toContain("WHERE v.key_hash IS NOT NULL ON CONFLICT");
  });

  it("limpeza: só expirados há mais que a retenção, em lotes, sem esperar travas", () => {
    const sql = executable(DELETE_EXPIRED_CHALLENGES_SQL);
    expect(sql).toContain("DELETE FROM iam.mfa_challenges");
    expect(sql).toContain("expires_at < clock_timestamp() -");
    expect(sql).toContain("FOR UPDATE SKIP LOCKED");
    expect(sql).toMatch(/LIMIT \$2/);
    // P1.5.2.5.2: desafio que é prova de uma sessão ou de uma elevação de login fica (FKs verificadas no COMMIT).
    expect(sql).toContain("AND NOT EXISTS (SELECT 1 FROM iam.sessions s WHERE s.mfa_challenge_id = x.id)");
    expect(sql).toContain("AND NOT EXISTS (SELECT 1 FROM iam.session_mfa_elevations e WHERE e.login_challenge_id = x.id)");
  });

  it("prazo do desafio: 5 minutos, igual ao teto do cookie", () => {
    expect(MFA_CHALLENGE_TTL_MS).toBe(5 * MIN);
    expect(MFA_CHALLENGE_MAX_ATTEMPTS).toBe(5);
  });
});

describe("bloqueio progressivo (conta pura)", () => {
  it("15 min, 30 min, 1 h, … e teto de 24 h; 0 janelas = sem bloqueio", () => {
    expect(MFA_LOCKOUT_POLICY).toEqual({ baseMs: 15 * MIN, maxMs: DAY_MS, horizonMs: DAY_MS });
    expect([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 50, 10_000].map((n) => lockoutDurationMs(n) / MIN)).toEqual([
      0, 15, 30, 60, 120, 240, 480, 960, 1440, 1440, 1440, 1440,
    ]);
    for (const invalid of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) expect(lockoutDurationMs(invalid)).toBe(0);
  });

  it("bloqueado até a última janela excedida + duração; depois disso, livre", () => {
    const last = 1_000_000_000;
    expect(lockedUntilMs({ exceededWindows: 0, lastExceededAtMs: last, nowMs: last })).toBeNull();
    expect(lockedUntilMs({ exceededWindows: 3, lastExceededAtMs: null, nowMs: last })).toBeNull();
    expect(lockedUntilMs({ exceededWindows: 1, lastExceededAtMs: last, nowMs: last + MIN })).toBe(last + 15 * MIN);
    expect(lockedUntilMs({ exceededWindows: 1, lastExceededAtMs: last, nowMs: last + 15 * MIN })).toBeNull();
    expect(lockedUntilMs({ exceededWindows: 3, lastExceededAtMs: last, nowMs: last + 59 * MIN })).toBe(last + 60 * MIN);
    expect(lockedUntilMs({ exceededWindows: 20, lastExceededAtMs: last, nowMs: last + DAY_MS - 1 })).toBe(last + DAY_MS);
    expect(lockedUntilMs({ exceededWindows: 20, lastExceededAtMs: last, nowMs: last + DAY_MS })).toBeNull();
  });
});

describe("cookie do desafio de MFA", () => {
  const config = { cookieSecure: true } as SessionConfig;
  const token = "A".repeat(43);

  it("nome por produto, Path restrito à verificação, HttpOnly, SameSite=Strict, Secure conforme a configuração", () => {
    const profile = mfaChallengeCookieProfile(config, "vistoria");
    expect(profile).toEqual({ name: "torres_vistoria_mfa", path: MFA_CHALLENGE_COOKIE_PATH, secure: true });
    expect(serializeMfaChallengeCookie(profile, new Secret(token), 300)).toBe(
      `torres_vistoria_mfa=${token}; Path=/api/v1/vistoria/auth/mfa; HttpOnly; SameSite=Strict; Secure; Max-Age=300`,
    );
    const insecure = mfaChallengeCookieProfile({ cookieSecure: false } as SessionConfig, "vistoria");
    expect(serializeMfaChallengeCookie(insecure, new Secret(token), 10)).not.toContain("Secure");
    expect(serializeExpiredMfaChallengeCookie(profile)).toBe(
      "torres_vistoria_mfa=; Path=/api/v1/vistoria/auth/mfa; HttpOnly; SameSite=Strict; Secure; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
  });

  it("recusa token malformado e prazo fora de 1–300 s", () => {
    const profile = mfaChallengeCookieProfile(config, "vistoria");
    expect(() => serializeMfaChallengeCookie(profile, new Secret("curto"), 60)).toThrow(TypeError);
    expect(() => serializeMfaChallengeCookie(profile, new Secret(`${token};x=1`), 60)).toThrow(TypeError);
    for (const seconds of [0, 301, 1.5, -1]) expect(() => serializeMfaChallengeCookie(profile, new Secret(token), seconds)).toThrow(RangeError);
  });

  it("leitura: só o cookie do desafio, nunca o de sessão", () => {
    const profile = mfaChallengeCookieProfile(config, "vistoria");
    expect(readMfaChallengeCookie(`torres_vistoria_sid=${"B".repeat(43)}; torres_vistoria_mfa=${token}`, profile)).toMatchObject({ token });
    expect(readMfaChallengeCookie(`torres_vistoria_sid=${"B".repeat(43)}`, profile)).not.toMatchObject({ token: expect.any(String) });
  });
});

describe("purgeExpiredChallenges (lotes, sem banco)", () => {
  const fakeDb = () => {
    const transaction = vi.fn(async <T>(fn: (tx: never) => Promise<T>) => fn({} as never));
    return { db: { transaction } as never, transaction };
  };

  it("repete lotes até um lote vazio; usa a retenção em ms e o tamanho do lote", async () => {
    const { db, transaction } = fakeDb();
    const batches = [500, 500, 37, 0];
    const deleteBatch = vi.fn(async () => batches.shift()!);
    expect(await purgeExpiredChallenges({ db, deleteBatch })).toEqual({ retentionDays: MFA_CHALLENGE_RETENTION_DAYS, deleted: 1037 });
    expect(transaction).toHaveBeenCalledTimes(4);
    expect(deleteBatch).toHaveBeenCalledWith(expect.anything(), { retentionMs: 7 * DAY_MS, limit: 500 });
  });

  it("falha num lote: interrompe e propaga (os lotes anteriores já foram confirmados; o atual volta)", async () => {
    const { db } = fakeDb();
    let call = 0;
    const deleteBatch = vi.fn(async () => {
      call += 1;
      if (call === 2) throw new Error("falha simulada");
      return 10;
    });
    await expect(purgeExpiredChallenges({ db, deleteBatch, batchSize: 10 })).rejects.toThrow("falha simulada");
    expect(deleteBatch).toHaveBeenCalledTimes(2);
  });

  it("valida retenção (mínimo 2 dias, as 48 h do banco) e lote (1 a 1000) antes de tocar no banco", async () => {
    const { db, transaction } = fakeDb();
    expect(MFA_CHALLENGE_MIN_RETENTION_DAYS).toBe(2);
    for (const retentionDays of [0, -1, 1, 1.5, 2.5, 100_000]) await expect(purgeExpiredChallenges({ db, retentionDays })).rejects.toThrow(RangeError);
    for (const batchSize of [0, 1001, 2.5]) await expect(purgeExpiredChallenges({ db, batchSize })).rejects.toThrow(RangeError);
    expect(transaction).not.toHaveBeenCalled();
    const deleteBatch = vi.fn(async () => 0);
    expect(await purgeExpiredChallenges({ db, retentionDays: 2, batchSize: 1, deleteBatch })).toEqual({ retentionDays: 2, deleted: 0 });
    expect(deleteBatch).toHaveBeenCalledWith(expect.anything(), { retentionMs: 2 * DAY_MS, limit: 1 });
  });
});

describe("bootstrap administrativo do MFA (sem banco)", () => {
  const TARGET = "00000000-0000-4000-8000-0000000000a1";
  const ISSUER = "00000000-0000-4000-8000-0000000000b2";

  function scripted(target: Record<string, boolean> | undefined, issuer: boolean | "missing" = true, failIssue?: Error, failRevoke?: Error) {
    const queries: string[] = [];
    const tx = {
      query: vi.fn(async (text: string, _values?: unknown[]) => {
        queries.push(text);
        if (text === LOCK_BOOTSTRAP_TARGET_SQL) return { rows: target ? [target] : [], rowCount: target ? 1 : 0 };
        if (text === BOOTSTRAP_ISSUER_SQL) return { rows: issuer === "missing" ? [] : [{ authorized: issuer }], rowCount: 1 };
        if (text === ISSUE_BOOTSTRAP_SQL) {
          if (failIssue) throw failIssue;
          return { rows: [{ expires_at: new Date("2026-12-15T12:00:00Z"), audit_count: 1 }], rowCount: 1 };
        }
        if (text === LOCK_REVOCATION_ACCOUNTS_SQL) return { rows: [], rowCount: 0 };
        if (text === REVOKE_BOOTSTRAP_SQL) {
          if (failRevoke) throw failRevoke;
          return { rows: [{ revoked: 1 }], rowCount: 1 };
        }
        throw new Error(`SQL inesperado: ${text}`);
      }),
    };
    const transaction = vi.fn(async <T>(fn: (q: typeof tx) => Promise<T>) => fn(tx));
    return { db: { transaction } as never, transaction, tx, queries };
  }
  const ELIGIBLE = { active: true, administrator: true, has_mfa: false, has_open: false };

  it("entrada inválida e auto-emissão são recusadas antes do banco", async () => {
    const s = scripted(ELIGIBLE);
    const reasonOf = async (options: Record<string, unknown>) =>
      issueMfaBootstrapAuthorization({ db: s.db, accountId: TARGET, ...options } as never).then(
        () => "ok",
        (error: MfaBootstrapError) => error.reason,
      );
    expect(await reasonOf({ accountId: "nao-uuid" })).toBe("invalid_input");
    expect(await reasonOf({ issuedByAccountId: "x" })).toBe("invalid_input");
    for (const ttlMs of [5 * MIN - 1, DAY_MS + 1, 1.5]) expect(await reasonOf({ ttlMs })).toBe("invalid_input");
    expect(await reasonOf({ issuedByAccountId: TARGET.toUpperCase() })).toBe("issuer_not_authorized");
    expect(s.transaction).not.toHaveBeenCalled();
    await expect(revokeMfaBootstrapAuthorization({ db: s.db, accountId: "x", revokedByAccountId: ISSUER })).rejects.toMatchObject({ reason: "invalid_input" });
    await expect(revokeMfaBootstrapAuthorization({ db: s.db, accountId: TARGET, revokedByAccountId: "x" })).rejects.toMatchObject({ reason: "invalid_input" });
    await expect(revokeMfaBootstrapAuthorization({ db: s.db, accountId: TARGET } as never)).rejects.toMatchObject({ reason: "invalid_input" });
    await expect(revokeMfaBootstrapAuthorization({ db: s.db, accountId: TARGET, revokedByAccountId: TARGET })).rejects.toMatchObject({
      reason: "revoker_not_authorized",
    });
  });

  it.each([
    ["conta inexistente", undefined, "target_not_eligible"],
    ["conta inativa", { ...ELIGIBLE, active: false }, "target_not_eligible"],
    ["não administrador (INSPECTOR, ADMIN de empresa)", { ...ELIGIBLE, administrator: false }, "target_not_eligible"],
    ["já tem MFA ativo", { ...ELIGIBLE, has_mfa: true }, "target_not_eligible"],
    ["já há autorização aberta", { ...ELIGIBLE, has_open: true }, "already_open"],
  ])("alvo: %s → %s, sem gravar", async (_label, target, reason) => {
    const s = scripted(target);
    await expect(issueMfaBootstrapAuthorization({ db: s.db, accountId: TARGET, issuedByAccountId: ISSUER })).rejects.toMatchObject({ reason });
    expect(s.queries).not.toContain(ISSUE_BOOTSTRAP_SQL);
  });

  it.each([
    ["não é administrador da plataforma (ex.: SUPER_ADMIN de empresa)", false],
    ["conta do emissor inexistente", "missing" as const],
  ])("emissor: %s → issuer_not_authorized", async (_label, issuer) => {
    const s = scripted(ELIGIBLE, issuer);
    await expect(issueMfaBootstrapAuthorization({ db: s.db, accountId: TARGET, issuedByAccountId: ISSUER })).rejects.toMatchObject({
      reason: "issuer_not_authorized",
    });
    expect(s.queries).not.toContain(ISSUE_BOOTSTRAP_SQL);
  });

  it("corrida com outra emissão (23505 do índice único) → already_open; outro erro propaga", async () => {
    await expect(
      issueMfaBootstrapAuthorization({ db: scripted(ELIGIBLE, true, new DatabaseQueryError("23505")).db, accountId: TARGET }),
    ).rejects.toMatchObject({ reason: "already_open" });
    await expect(issueMfaBootstrapAuthorization({ db: scripted(ELIGIBLE, true, new DatabaseQueryError("23514")).db, accountId: TARGET })).rejects.toMatchObject({
      code: "PG_23514",
    });
  });

  it("sucesso: token em Secret (nunca o hash), só o hash vai ao banco, sem emissor = procedimento de banco", async () => {
    const s = scripted(ELIGIBLE);
    const issued = await issueMfaBootstrapAuthorization({ db: s.db, accountId: TARGET });
    expect(issued.token).toBeInstanceOf(Secret);
    expect(issued.token.reveal()).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(s.queries).not.toContain(BOOTSTRAP_ISSUER_SQL);
    const values = s.tx.query.mock.calls.find(([text]) => text === ISSUE_BOOTSTRAP_SQL)![1]!;
    expect(values[0]).toBe(TARGET);
    expect(Buffer.isBuffer(values[1])).toBe(true);
    expect(JSON.stringify(values)).not.toContain(issued.token.reveal());
    expect(values.slice(2)).toEqual([null, 60 * MIN]);
    expect(await revokeMfaBootstrapAuthorization({ db: s.db, accountId: TARGET, revokedByAccountId: ISSUER })).toBe(1);
    const revokeValues = s.tx.query.mock.calls.find(([text]) => text === REVOKE_BOOTSTRAP_SQL)![1]!;
    expect(revokeValues).toEqual([TARGET, ISSUER]); // o autor vai para revoked_by_account_id
  });

  it("revogação: autor precisa ser administrador da plataforma com MFA; sem autor só no procedimento emergencial; recusa do gatilho sem autor → revoker_not_authorized", async () => {
    const refused = scripted(ELIGIBLE, false);
    await expect(revokeMfaBootstrapAuthorization({ db: refused.db, accountId: TARGET, revokedByAccountId: ISSUER })).rejects.toMatchObject({
      reason: "revoker_not_authorized",
    });
    expect(refused.queries).not.toContain(REVOKE_BOOTSTRAP_SQL);
    const emergency = scripted(ELIGIBLE);
    expect(await revokeMfaBootstrapAuthorization({ db: emergency.db, accountId: TARGET, revokedByAccountId: null })).toBe(1);
    expect(emergency.queries).not.toContain(BOOTSTRAP_ISSUER_SQL);
    const trigger = scripted(ELIGIBLE, true, undefined, new DatabaseQueryError("23514"));
    await expect(revokeMfaBootstrapAuthorization({ db: trigger.db, accountId: TARGET, revokedByAccountId: null })).rejects.toMatchObject({
      reason: "revoker_not_authorized",
    });
  });

  it("revogação: 23514 com autor já conferido NÃO culpa o autor (B2) → revocation_refused; outro erro propaga", async () => {
    const refused = scripted(ELIGIBLE, true, undefined, new DatabaseQueryError("23514"));
    await expect(revokeMfaBootstrapAuthorization({ db: refused.db, accountId: TARGET, revokedByAccountId: ISSUER })).rejects.toMatchObject({
      reason: "revocation_refused",
    });
    const other = scripted(ELIGIBLE, true, undefined, new DatabaseQueryError("42501"));
    await expect(revokeMfaBootstrapAuthorization({ db: other.db, accountId: TARGET, revokedByAccountId: ISSUER })).rejects.toMatchObject({ code: "PG_42501" });
  });

  it("revogação: trava as contas (alvo e autor) ANTES de tudo, para não formar deadlock com a exclusão delas (B1)", async () => {
    const s = scripted(ELIGIBLE);
    await revokeMfaBootstrapAuthorization({ db: s.db, accountId: TARGET, revokedByAccountId: ISSUER });
    expect(s.queries).toEqual([LOCK_REVOCATION_ACCOUNTS_SQL, BOOTSTRAP_ISSUER_SQL, REVOKE_BOOTSTRAP_SQL]);
    expect(s.tx.query.mock.calls[0]![1]).toEqual([[TARGET, ISSUER]]);
    const emergency = scripted(ELIGIBLE);
    await revokeMfaBootstrapAuthorization({ db: emergency.db, accountId: TARGET, revokedByAccountId: null });
    expect(emergency.tx.query.mock.calls[0]![1]).toEqual([[TARGET]]);
  });

  it("emissor e autor da revogação: a conferência exige conta ativa, administrador ativo da plataforma E fator TOTP ativo", () => {
    const sql = executable(BOOTSTRAP_ISSUER_SQL);
    expect(sql).toContain("a.status = 'active' AND pa.status = 'active' AND EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active')");
    expect(executable(REVOKE_BOOTSTRAP_SQL)).toContain("SET revoked_at = now(), revoked_by_account_id = $2");
  });
});
