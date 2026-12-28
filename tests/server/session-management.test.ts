import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import type { Database, DatabaseTransaction } from "../../server/src/infra/database/postgres.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { COUNT_LOGIN_ATTEMPTS_SQL, FIND_REAUTH_ACCOUNT_SQL } from "../../server/src/modules/auth/login/login-repository.ts";
import { createPasswordReauthenticator, type PasswordReauthenticator, type PasswordReauthResult } from "../../server/src/modules/auth/login/password-reauth.ts";
import type { MfaElevationService } from "../../server/src/modules/auth/mfa/mfa-elevation-service.ts";
import { HAS_ACTIVE_FACTOR_SQL } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import type { PasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import type { PrincipalLoader } from "../../server/src/modules/auth/principal/load-principal.ts";
import { SWITCH_ACTIVE_TENANT_SQL } from "../../server/src/modules/auth/session/active-tenant-repository.ts";
import { LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, READ_RECENT_MFA_STATE_SQL, RECHECK_LOCKED_MFA_ELEVATION_SQL } from "../../server/src/modules/auth/session/session-elevation-repository.ts";
import {
  LIST_ACCOUNT_SESSIONS_SQL,
  LOCK_MANAGING_ACCOUNT_SQL,
  REVOKE_ACCOUNT_SESSION_SQL,
  REVOKE_OTHER_ACCOUNT_SESSIONS_SQL,
} from "../../server/src/modules/auth/session/session-management-repository.ts";
import {
  createSessionManagementService,
  type SessionManagementService,
} from "../../server/src/modules/auth/session/session-management-service.ts";
import {
  MFA_ELEVATION_URL,
  REVOKE_OTHER_SESSIONS_URL,
  SESSIONS_URL,
} from "../../server/src/modules/auth/session/session-management.routes.ts";
import { LOCKED_SESSION_ACCOUNT_SQL, ROTATE_SESSION_SQL } from "../../server/src/modules/auth/session/session-repository.ts";
import { createSessionService, type IssuedSession, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.5.2.5.3 — gerenciamento de sessões (bloco D) e preservação do client_label (bloco E), sem banco real.
 * - serviço: N4 (conta com MFA) × senha (conta sem MFA), decisão reconferida NA transação, ordem de travas,
 *   isolamento por conta e pela sessão atual, idempotência e auditoria;
 * - rotas: contratos, respostas genéricas, nada sensível na resposta nem no log;
 * - reautenticação: limites do login (e-mail + IP) antes do Argon2id;
 * - SQL: isolamento por conta, sessão atual nunca alvo, motivo user_revoked, eventos, client_label copiado sem
 *   prova MFA.
 * A semântica real (travas, concorrência, gatilhos, RLS) está em session-elevation.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const writeHeaders = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";
const CURRENT = "00000000-0000-4000-8000-0000000000c1";
const OTHER = "00000000-0000-4000-8000-0000000000c2";
const FUTURE = new Date(Date.now() + 5 * 60_000);
const ATTEMPT_KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-p15253-sessoes-00001")));
const SESSION = { sessionId: CURRENT, accountId: ACCOUNT, product: "vistoria" } as SessionPrincipal;
const PASSWORD = "senha-correta-ficticia-123";

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

describe("SQL do gerenciamento de sessões", () => {
  it("toda instrução é da conta da sessão e do produto; a sessão atual nunca é alvo; motivo user_revoked", () => {
    expect(LIST_ACCOUNT_SESSIONS_SQL).toContain("WHERE s.account_id = $1::uuid");
    expect(LIST_ACCOUNT_SESSIONS_SQL).toContain("s.principal_type = ANY ($3::text[])");
    for (const sql of [REVOKE_ACCOUNT_SESSION_SQL, REVOKE_OTHER_ACCOUNT_SESSIONS_SQL]) {
      expect(sql).toContain("SET revoked_at = clock_timestamp(), revoked_reason = 'user_revoked'");
      expect(sql).toMatch(/s\.account_id = \$[12]::uuid/);
      expect(sql).toMatch(/s\.id <> \$[23]::uuid/);
      expect(sql).toContain("s.principal_type = ANY");
      expect(sql).toContain("s.revoked_at IS NULL");
    }
    expect(REVOKE_ACCOUNT_SESSION_SQL).toContain("'session_revoked'");
    expect(REVOKE_OTHER_ACCOUNT_SESSIONS_SQL).toContain("'logout_all'");
    expect(REVOKE_OTHER_ACCOUNT_SESSIONS_SQL).toContain("WHERE EXISTS (SELECT 1 FROM revoked)");
  });

  it("listagem não lê token, hash, IP, User-Agent, família nem prova MFA", () => {
    for (const column of ["token_hash", "ip_hash", "user_agent_hash", "family_id", "mfa_challenge_id", "mfa_factor_id", "mfa_totp_step", "mfa_recovery_code_id"]) {
      expect(LIST_ACCOUNT_SESSIONS_SQL, column).not.toContain(column);
    }
  });

  it("travas: conta FOR NO KEY UPDATE (serializa revogações da conta); sessão atual FOR SHARE com o relógio do banco", () => {
    expect(LOCK_MANAGING_ACCOUNT_SQL).toMatch(/a\.status = 'active'\s+FOR NO KEY UPDATE OF a$/);
    expect(LOCK_ACTIVE_SESSION_SQL).toMatch(/clock_timestamp\(\)[\s\S]*FOR SHARE OF s$/);
  });

  it("M2: a instrução que espera a trava da conta NÃO lê o fator (snapshot anterior à espera)", () => {
    expect(LOCK_MANAGING_ACCOUNT_SQL).not.toMatch(/mfa_totp_factors|factor_active/);
    expect(HAS_ACTIVE_FACTOR_SQL).not.toMatch(/FOR (NO KEY UPDATE|UPDATE|SHARE)/);
  });

  it("A1: rotação e troca travam a conta FOR SHARE na fonte do UPDATE, restrita à conta da sessão", () => {
    expect(LOCKED_SESSION_ACCOUNT_SQL).toMatch(/WHERE acc\.id = \(SELECT own\.account_id FROM iam\.sessions own WHERE own\.id = \$1\)/);
    expect(LOCKED_SESSION_ACCOUNT_SQL).toMatch(/FOR SHARE OF acc\s*\) AS a$/);
    for (const sql of [ROTATE_SESSION_SQL, SWITCH_ACTIVE_TENANT_SQL]) {
      expect(sql).toContain(`FROM ${LOCKED_SESSION_ACCOUNT_SQL}`);
      expect(sql).toContain("a.id = s.account_id"); // a sessão só chega ao UPDATE pela conta travada
      expect(inspectStatement(sql, "pool")).toBeNull();
    }
  });

  it("A1: a revogação individual alcança a família do alvo, nunca a da sessão atual, sempre na conta", () => {
    expect(REVOKE_ACCOUNT_SESSION_SQL).toContain("s.family_id = t.family_id");
    expect(REVOKE_ACCOUNT_SESSION_SQL).toContain("AND NOT t.is_current");
    expect(REVOKE_ACCOUNT_SESSION_SQL).toContain("t.account_id = $2::uuid");
    expect(REVOKE_ACCOUNT_SESSION_SQL).toContain("s.account_id = $2::uuid");
  });

  it("todas passam pela guarda de SQL", () => {
    for (const sql of [LIST_ACCOUNT_SESSIONS_SQL, LOCK_ACTIVE_SESSION_SQL, LOCK_MANAGING_ACCOUNT_SQL, REVOKE_ACCOUNT_SESSION_SQL, REVOKE_OTHER_ACCOUNT_SESSIONS_SQL, FIND_REAUTH_ACCOUNT_SQL]) {
      expect(inspectStatement(sql, "transaction"), sql.slice(0, 40)).toBeNull();
    }
  });
});

describe("bloco E — client_label na rotação e na troca de empresa", () => {
  it.each([
    ["rotação", ROTATE_SESSION_SQL],
    ["troca de empresa", SWITCH_ACTIVE_TENANT_SQL],
  ])("%s: copia client_label da sessão ANTERIOR (banco), nunca de parâmetro do cliente", (_label, sql) => {
    expect(sql).toMatch(/RETURNING[\s\S]*s\.client_label/);
    expect(sql).toMatch(/INSERT INTO iam\.sessions[\s\S]*ip_hash, client_label\)/);
    expect(sql).toMatch(/user_agent_hash, ip_hash, client_label\s+FROM previous/);
  });

  it.each([
    ["rotação", ROTATE_SESSION_SQL],
    ["troca de empresa", SWITCH_ACTIVE_TENANT_SQL],
  ])("%s: NÃO copia a prova do login com MFA nem cria elevação (a sucessora nasce sem elevação)", (_label, sql) => {
    for (const column of ["mfa_challenge_id", "mfa_factor_id", "mfa_totp_step", "mfa_recovery_code_id", "session_mfa_elevations"]) {
      expect(sql, column).not.toContain(column);
    }
    // mfa_verified_at continua copiado (política aprovada, sem prova).
    expect(sql).toContain("mfa_verified_at");
  });
});

// ---------------------------------------------------------------------------
// Serviço
// ---------------------------------------------------------------------------

interface FakeAnswers {
  factorActive?: boolean;
  elevatedUntil?: Date | null;
  /** Reconferência na transação. */
  accountActive?: boolean;
  factorActiveInTx?: boolean;
  elevationInTx?: boolean;
  currentActive?: boolean;
  revokeOne?: { found: number; revoked: number; is_current?: boolean };
  revokeOthers?: number;
}

function fakeDb(answers: FakeAnswers = {}) {
  const log: Array<{ text: string; values: unknown[]; tx: boolean }> = [];
  const respond = (tx: boolean) => async (text: string, values: unknown[] = []) => {
    log.push({ text, values, tx });
    const rows = (list: unknown[]) => ({ rows: list, rowCount: list.length }) as never;
    if (text === READ_RECENT_MFA_STATE_SQL) return rows([{ factor_active: answers.factorActive ?? false, elevated_until: answers.elevatedUntil ?? null }]);
    if (text === LOCK_MANAGING_ACCOUNT_SQL) {
      return rows(answers.accountActive === false ? [] : [{ id: ACCOUNT }]);
    }
    if (text === HAS_ACTIVE_FACTOR_SQL) return rows([{ has_active: answers.factorActiveInTx ?? answers.factorActive ?? false }]);
    if (text === LOCK_RECENT_MFA_ELEVATION_SQL) return rows(answers.elevationInTx === false ? [] : [{ id: "e1", expires_at: FUTURE }]);
    if (text === RECHECK_LOCKED_MFA_ELEVATION_SQL) return rows([{ id: "e1" }]);
    if (text === LOCK_ACTIVE_SESSION_SQL) return rows(answers.currentActive === false ? [] : [{ id: CURRENT }]);
    if (text === REVOKE_ACCOUNT_SESSION_SQL) {
      const outcome = answers.revokeOne ?? { found: 1, revoked: 1 };
      return rows([{ is_current: false, ...outcome, audit_count: outcome.revoked }]);
    }
    if (text === REVOKE_OTHER_ACCOUNT_SESSIONS_SQL) {
      const revoked = answers.revokeOthers ?? 2;
      return rows([{ revoked, audit_count: revoked > 0 ? 1 : 0 }]);
    }
    if (text === LIST_ACCOUNT_SESSIONS_SQL) return rows([]);
    throw new Error(`SQL inesperado: ${text.slice(0, 50)}`);
  };
  const stats = { transactions: 0, rolledBack: 0 };
  const db = {
    query: vi.fn(respond(false)),
    transaction: vi.fn(async <T>(work: (tx: DatabaseTransaction) => Promise<T>) => {
      stats.transactions++;
      try {
        return await work({ query: respond(true) } as DatabaseTransaction);
      } catch (error) {
        stats.rolledBack++;
        throw error;
      }
    }),
  } as unknown as Pick<Database, "query" | "transaction">;
  return { db, log, stats, texts: () => log.map((entry) => entry.text), txTexts: () => log.filter((entry) => entry.tx).map((entry) => entry.text) };
}

function service(answers: FakeAnswers = {}, passwordResult: PasswordReauthResult = { ok: true }) {
  const fake = fakeDb(answers);
  const verify = vi.fn(async (): Promise<PasswordReauthResult> => passwordResult);
  const passwords: PasswordReauthenticator = { verify };
  const management = createSessionManagementService({ db: fake.db, passwords, attemptKeys: ATTEMPT_KEYS });
  return { management, fake, verify };
}

describe("serviço: revogar outras sessões e uma sessão", () => {
  it("conta COM MFA e elevação válida: conta travada → elevação reconferida FOR SHARE → lote revogado; senha nem conferida", async () => {
    const { management, fake, verify } = service({ factorActive: true, elevatedUntil: FUTURE });
    const result = await management.revoke(SESSION, { kind: "others" }, { password: PASSWORD, ip: "192.0.2.1" });
    expect(result).toEqual({ ok: true, kind: "others", revoked: 2 });
    expect(verify).not.toHaveBeenCalled();
    expect(fake.txTexts()).toEqual([LOCK_MANAGING_ACCOUNT_SQL, HAS_ACTIVE_FACTOR_SQL, LOCK_ACTIVE_SESSION_SQL, LOCK_RECENT_MFA_ELEVATION_SQL, RECHECK_LOCKED_MFA_ELEVATION_SQL, REVOKE_OTHER_ACCOUNT_SESSIONS_SQL]);
    const revoke = fake.log.find((entry) => entry.text === REVOKE_OTHER_ACCOUNT_SESSIONS_SQL)!;
    expect(revoke.values.slice(0, 3)).toEqual([ACCOUNT, CURRENT, ["PLATFORM_ADMIN", "TENANT_MEMBER", "PENDING_INSPECTOR"]]);
    expect(Buffer.isBuffer(revoke.values[3])).toBe(true); // só o hash do IP
  });

  it("conta COM MFA sem elevação → mfa_elevation_required SEM transação (senha não substitui)", async () => {
    const { management, fake, verify } = service({ factorActive: true, elevatedUntil: null });
    expect(await management.revoke(SESSION, { kind: "others" }, { password: PASSWORD, ip: undefined })).toEqual({ ok: false, kind: "mfa_elevation_required" });
    expect(verify).not.toHaveBeenCalled();
    expect(fake.stats.transactions).toBe(0);
  });

  it("anti-TOCTOU: elevação válida antes, revogada/expirada antes da transação → recusa e rollback, nada revogado", async () => {
    const { management, fake } = service({ factorActive: true, elevatedUntil: FUTURE, elevationInTx: false });
    expect(await management.revoke(SESSION, { kind: "others" }, { password: null, ip: undefined })).toEqual({ ok: false, kind: "mfa_elevation_required" });
    expect(fake.texts()).not.toContain(REVOKE_OTHER_ACCOUNT_SESSIONS_SQL);
    expect(fake.stats.rolledBack).toBe(1);
  });

  it("conta SEM MFA: senha conferida FORA da transação (conta e IP da sessão), depois sessão atual travada e revogação", async () => {
    const { management, fake, verify } = service({ factorActive: false });
    const result = await management.revoke(SESSION, { kind: "one", sessionId: OTHER }, { password: PASSWORD, ip: "192.0.2.9" });
    expect(result).toEqual({ ok: true, kind: "one", outcome: "revoked" });
    expect(verify).toHaveBeenCalledWith({ accountId: ACCOUNT, password: PASSWORD, ip: "192.0.2.9" });
    expect(fake.txTexts()).toEqual([LOCK_MANAGING_ACCOUNT_SQL, HAS_ACTIVE_FACTOR_SQL, LOCK_ACTIVE_SESSION_SQL, REVOKE_ACCOUNT_SESSION_SQL]);
    const revoke = fake.log.find((entry) => entry.text === REVOKE_ACCOUNT_SESSION_SQL)!;
    expect(revoke.values.slice(0, 4)).toEqual([OTHER, ACCOUNT, CURRENT, ["PLATFORM_ADMIN", "TENANT_MEMBER", "PENDING_INSPECTOR"]]);
  });

  it.each([
    ["sem senha", null, { ok: true } as PasswordReauthResult, { ok: false, kind: "reauthentication_required", reason: "password_missing" }],
    ["senha errada", "x", { ok: false, kind: "invalid", reason: "password_mismatch" } as PasswordReauthResult, { ok: false, kind: "reauthentication_required", reason: "password_mismatch" }],
    ["limite do login", "x", { ok: false, kind: "rate_limited", scope: "login_email", retryAfterMs: 5000 } as PasswordReauthResult, { ok: false, kind: "rate_limited", retryAfterMs: 5000 }],
    ["hasher sobrecarregado", "x", { ok: false, kind: "unavailable" } as PasswordReauthResult, { ok: false, kind: "unavailable" }],
  ])("conta SEM MFA, %s → recusa sem transação", async (_label, password, passwordResult, expected) => {
    const { management, fake } = service({ factorActive: false }, passwordResult);
    expect(await management.revoke(SESSION, { kind: "others" }, { password, ip: undefined })).toEqual(expected);
    expect(fake.stats.transactions).toBe(0);
  });

  it("conta sem MFA que ATIVOU MFA entre a senha e a transação → exige elevação (falha fechada)", async () => {
    const { management, fake } = service({ factorActive: false, factorActiveInTx: true, elevationInTx: false });
    expect(await management.revoke(SESSION, { kind: "others" }, { password: PASSWORD, ip: undefined })).toEqual({ ok: false, kind: "mfa_elevation_required" });
    expect(fake.texts()).not.toContain(REVOKE_OTHER_ACCOUNT_SESSIONS_SQL);
  });

  it("conta que DESATIVOU MFA entre a pré-verificação e a transação → exige a senha, que não foi conferida", async () => {
    const { management, fake, verify } = service({ factorActive: true, elevatedUntil: FUTURE, factorActiveInTx: false });
    expect(await management.revoke(SESSION, { kind: "others" }, { password: PASSWORD, ip: undefined })).toMatchObject({ ok: false, kind: "reauthentication_required" });
    expect(verify).not.toHaveBeenCalled();
    expect(fake.texts()).not.toContain(REVOKE_OTHER_ACCOUNT_SESSIONS_SQL);
  });

  it("A1: alvo é antecessora da sessão atual (mesma família) → current_session e rollback", async () => {
    const { management, fake } = service({ factorActive: true, elevatedUntil: FUTURE, revokeOne: { found: 1, revoked: 0, is_current: true } });
    expect(await management.revoke(SESSION, { kind: "one", sessionId: OTHER }, { password: null, ip: undefined })).toEqual({ ok: false, kind: "current_session" });
    expect(fake.stats.rolledBack).toBe(1);
  });

  it("sessão atual revogada/expirada no meio, ou conta inativa → session_inactive, nada revogado", async () => {
    const current = service({ factorActive: false, currentActive: false });
    expect(await current.management.revoke(SESSION, { kind: "others" }, { password: PASSWORD, ip: undefined })).toEqual({ ok: false, kind: "session_inactive" });
    const account = service({ factorActive: false, accountActive: false });
    expect(await account.management.revoke(SESSION, { kind: "others" }, { password: PASSWORD, ip: undefined })).toEqual({ ok: false, kind: "session_inactive" });
    expect([...current.fake.texts(), ...account.fake.texts()]).not.toContain(REVOKE_OTHER_ACCOUNT_SESSIONS_SQL);
  });

  it("revogar a sessão ATUAL pelo endpoint individual → current_session, sem senha conferida e sem banco", async () => {
    const { management, fake, verify } = service({ factorActive: false });
    expect(await management.revoke(SESSION, { kind: "one", sessionId: CURRENT.toUpperCase() }, { password: PASSWORD, ip: undefined })).toEqual({
      ok: false,
      kind: "current_session",
    });
    expect(verify).not.toHaveBeenCalled();
    expect(fake.log).toEqual([]);
  });

  it("sessão de outra conta (ou inexistente) → not_found e rollback; já revogada → idempotente", async () => {
    const foreign = service({ factorActive: true, elevatedUntil: FUTURE, revokeOne: { found: 0, revoked: 0 } });
    expect(await foreign.management.revoke(SESSION, { kind: "one", sessionId: OTHER }, { password: null, ip: undefined })).toEqual({ ok: false, kind: "not_found" });
    expect(foreign.fake.stats.rolledBack).toBe(1);
    const again = service({ factorActive: true, elevatedUntil: FUTURE, revokeOne: { found: 1, revoked: 0 } });
    expect(await again.management.revoke(SESSION, { kind: "one", sessionId: OTHER }, { password: null, ip: undefined })).toEqual({
      ok: true,
      kind: "one",
      outcome: "already_inactive",
    });
  });

  it("revogar as demais quando não há outras → 0 (idempotente)", async () => {
    const { management } = service({ factorActive: true, elevatedUntil: FUTURE, revokeOthers: 0 });
    expect(await management.revoke(SESSION, { kind: "others" }, { password: null, ip: undefined })).toEqual({ ok: true, kind: "others", revoked: 0 });
  });

  it("listagem (N1): só a conta e a sessão da sessão validada, tipos do produto", async () => {
    const { management, fake } = service();
    await management.list(SESSION);
    expect(fake.log).toEqual([{ text: LIST_ACCOUNT_SESSIONS_SQL, values: [ACCOUNT, CURRENT, ["PLATFORM_ADMIN", "TENANT_MEMBER", "PENDING_INSPECTOR"], 100], tx: false }]);
  });
});

// ---------------------------------------------------------------------------
// Reautenticação por senha
// ---------------------------------------------------------------------------

describe("reautenticação por senha (conta sem MFA)", () => {
  function reauth(options: { account?: Record<string, unknown> | null; attempts?: number; verifyOk?: boolean; overloaded?: boolean } = {}) {
    const log: Array<{ text: string; values: unknown[] }> = [];
    const db = {
      query: vi.fn(async (text: string, values: unknown[] = []) => {
        log.push({ text, values });
        if (text === FIND_REAUTH_ACCOUNT_SQL) {
          const account =
            options.account === null
              ? null
              : { email: "ana@exemplo.test", password_hash: "$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA", password_algo: "argon2id", account_status: "active", locked: false, ...options.account };
          return { rows: account ? [account] : [] };
        }
        if (text === COUNT_LOGIN_ATTEMPTS_SQL) {
          const count = options.attempts ?? 1;
          return { rows: [{ scope: "login_email", attempt_count: count, retry_after_ms: 9000 }, { scope: "login_ip", attempt_count: 1, retry_after_ms: 9000 }] };
        }
        throw new Error("SQL inesperado");
      }),
    } as never;
    const verify = vi.fn(async () =>
      options.overloaded
        ? ({ ok: false, needsRehash: false, reason: "overloaded" } as const)
        : options.verifyOk === false
          ? ({ ok: false, needsRehash: false, reason: "mismatch" } as const)
          : ({ ok: true, needsRehash: false, algorithm: "argon2id" } as const),
    );
    const hasher = { verify, identifyAlgorithm: () => "argon2id" } as unknown as PasswordHasher;
    const reauthenticator = createPasswordReauthenticator({ db, hasher, keys: ATTEMPT_KEYS, limits: { emailMax: 5, ipMax: 50, windowMs: 60_000 } });
    return { reauthenticator, log, verify };
  }

  it("conta da sessão; limites do login (e-mail da conta + IP) contados ANTES do Argon2id", async () => {
    const { reauthenticator, log, verify } = reauth();
    expect(await reauthenticator.verify({ accountId: ACCOUNT, password: PASSWORD, ip: "192.0.2.3" })).toEqual({ ok: true });
    expect(log.map((entry) => entry.text)).toEqual([FIND_REAUTH_ACCOUNT_SQL, COUNT_LOGIN_ATTEMPTS_SQL]);
    expect(log[0]!.values).toEqual([ACCOUNT]);
    expect(log[1]!.values.slice(0, 2)).toEqual([ATTEMPT_KEYS.loginEmail("ana@exemplo.test"), ATTEMPT_KEYS.loginIp("192.0.2.3")]);
    expect(verify).toHaveBeenCalledTimes(1);
  });

  it("limite excedido → rate_limited sem verificar a senha", async () => {
    const { reauthenticator, verify } = reauth({ attempts: 6 });
    expect(await reauthenticator.verify({ accountId: ACCOUNT, password: PASSWORD, ip: undefined })).toMatchObject({ ok: false, kind: "rate_limited", scope: "login_email" });
    expect(verify).not.toHaveBeenCalled();
  });

  it.each([
    ["senha errada", { verifyOk: false }, "password_mismatch"],
    ["conta bloqueada", { account: { locked: true } }, "account_inactive"],
    ["conta desativada", { account: { account_status: "disabled" } }, "account_inactive"],
    ["hash legado", { account: { password_algo: "bcrypt" } }, "unusable_password_hash"],
    ["sem senha", { account: { password_hash: null, password_algo: null } }, "unusable_password_hash"],
    ["conta inexistente", { account: null }, "account_not_found"],
  ] as const)("%s → inválido (%s)", async (_label, options, reason) => {
    const { reauthenticator } = reauth(options as never);
    expect(await reauthenticator.verify({ accountId: ACCOUNT, password: PASSWORD, ip: undefined })).toEqual({ ok: false, kind: "invalid", reason });
  });

  it("hasher sobrecarregado → unavailable", async () => {
    const { reauthenticator } = reauth({ overloaded: true });
    expect(await reauthenticator.verify({ accountId: ACCOUNT, password: PASSWORD, ip: undefined })).toEqual({ ok: false, kind: "unavailable" });
  });
});

// ---------------------------------------------------------------------------
// Rotas
// ---------------------------------------------------------------------------

describe("rotas de sessões e elevação", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  async function setup(overrides: { management?: Partial<SessionManagementService>; elevation?: Partial<MfaElevationService> } = {}) {
    const config = loadConfig(ENV);
    const fake = createFakeSessionDb(Date.now());
    const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
    const principals: PrincipalLoader = { loadPrincipal: vi.fn(async () => ({ ok: false as const, reason: "tenant_not_selected" as const })) };
    const list = vi.fn(async () => [
      {
        id: CURRENT,
        current: true,
        createdAt: new Date(),
        lastSeenAt: new Date(),
        idleExpiresAt: FUTURE,
        absoluteExpiresAt: FUTURE,
        clientLabel: "Chrome · Windows",
        mfaVerified: true,
        // Campos que NUNCA podem sair (o schema da resposta os descarta).
        tokenHash: "deadbeef",
        ipHash: "cafe",
      },
    ]);
    const revoke = vi.fn(async () => ({ ok: true as const, kind: "others" as const, revoked: 3 }));
    const management = { list, revoke, ...overrides.management } as SessionManagementService;
    const elevate = vi.fn(async () => ({ ok: true as const, expiresAt: FUTURE, method: "totp" as const, recoveryCodesRemaining: null }));
    const mfaElevation = { elevate, ...overrides.elevation } as MfaElevationService;
    const lines: string[] = [];
    const app = await buildApp({
      config: loadConfig({ ...ENV, API_LOG_LEVEL: "info" }),
      sessions,
      principals,
      sessionManagement: management,
      mfaElevation,
      recentMfa: null,
      logDestination: { write: (chunk) => void lines.push(chunk) },
    });
    apps.push(app);
    const issued = (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType: "TENANT_MEMBER" })) as IssuedSession;
    const cookie = `${COOKIE}=${issued.token.reveal()}`;
    const send = (method: "GET" | "POST", url: string, payload?: unknown) =>
      app.inject({ method, url, headers: method === "GET" ? { cookie } : { ...writeHeaders, cookie }, ...(payload !== undefined ? { payload: payload as never } : {}) });
    return { send, management, mfaElevation, issued, lines, list, revoke, elevate };
  }

  it("GET sessões (N1, sem empresa selecionada): só os campos do contrato; nada de hash; no-store", async () => {
    const { send, list, issued } = await setup();
    const response = await send("GET", SESSIONS_URL);
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(Object.keys(response.json().sessions[0]).sort()).toEqual(
      ["absoluteExpiresAt", "clientLabel", "createdAt", "current", "id", "idleExpiresAt", "lastSeenAt", "mfaVerified"].sort(),
    );
    expect(response.body).not.toMatch(/deadbeef|cafe|tokenHash|ipHash/);
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ sessionId: issued.principal.sessionId, accountId: issued.principal.accountId }));
  });

  it("sem sessão → 401; POST sem CSRF → 403 antes do serviço", async () => {
    const { send, revoke } = await setup();
    const app = apps[0]!;
    expect((await app.inject({ method: "GET", url: SESSIONS_URL })).statusCode).toBe(401);
    const noCsrf = await app.inject({ method: "POST", url: REVOKE_OTHER_SESSIONS_URL, payload: {} });
    expect(noCsrf.statusCode).toBe(403);
    expect(revoke).not.toHaveBeenCalled();
    void send;
  });

  it("revogar as demais: conta/sessão da sessão validada; senha repassada sem log; 200 { revoked }", async () => {
    const { send, revoke, issued, lines } = await setup();
    const response = await send("POST", REVOKE_OTHER_SESSIONS_URL, { password: PASSWORD });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ revoked: 3 });
    expect(revoke).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: issued.principal.sessionId, accountId: issued.principal.accountId }),
      { kind: "others" },
      { password: PASSWORD, ip: expect.any(String) },
    );
    expect(lines.join("")).not.toContain(PASSWORD);
  });

  it("revogar uma sessão: id na rota (UUID); 204; campos extras e id inválido → 400 sem serviço", async () => {
    const { send, revoke } = await setup({ management: { revoke: vi.fn(async () => ({ ok: true as const, kind: "one" as const, outcome: "revoked" as const })) } });
    const ok = await send("POST", `/api/v1/vistoria/session/sessions/${OTHER}/revoke`, {});
    expect(ok.statusCode).toBe(204);
    const extra = await send("POST", `/api/v1/vistoria/session/sessions/${OTHER}/revoke`, { accountId: ACCOUNT });
    expect(extra.statusCode).toBe(400);
    const badId = await send("POST", "/api/v1/vistoria/session/sessions/nao-uuid/revoke", {});
    expect(badId.statusCode).toBe(400);
    void revoke;
  });

  it.each([
    [{ ok: false, kind: "current_session" }, 409, "SESSION_IS_CURRENT"],
    [{ ok: false, kind: "not_found" }, 404, "SESSION_NOT_FOUND"],
    [{ ok: false, kind: "mfa_elevation_required" }, 403, "MFA_ELEVATION_REQUIRED"],
    [{ ok: false, kind: "reauthentication_required", reason: "password_mismatch" }, 403, "REAUTHENTICATION_REQUIRED"],
    [{ ok: false, kind: "rate_limited", retryAfterMs: 4000 }, 429, "RATE_LIMITED"],
    [{ ok: false, kind: "session_inactive" }, 401, "UNAUTHORIZED"],
    [{ ok: false, kind: "unavailable" }, 503, "SERVICE_UNAVAILABLE"],
  ] as const)("recusa %j → %i %s (genérico; motivo só no log)", async (result, status, code) => {
    const { send, lines } = await setup({ management: { revoke: vi.fn(async () => result as never) } });
    const response = await send("POST", `/api/v1/vistoria/session/sessions/${OTHER}/revoke`, { password: PASSWORD });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ error: { code } });
    expect(response.body).not.toMatch(/password_mismatch|mismatch/);
    expect(lines.join("")).not.toContain(PASSWORD);
    if (status === 429) expect(response.headers["retry-after"]).toBe("4");
  });

  it("elevação: um código por vez; resposta só com o prazo; código nunca no log", async () => {
    const { send, elevate, issued, lines } = await setup();
    const response = await send("POST", MFA_ELEVATION_URL, { code: "123456" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ elevation: { expiresAt: FUTURE.toISOString(), recoveryCodesRemaining: null } });
    expect(elevate).toHaveBeenCalledWith(expect.objectContaining({ sessionId: issued.principal.sessionId }), {
      proof: { type: "totp", code: "123456" },
      ip: expect.any(String),
    });
    expect(lines.join("")).not.toContain("123456");
    for (const payload of [{}, { code: "1", recoveryCode: "2" }, { code: "1", accountId: ACCOUNT }]) {
      expect((await send("POST", MFA_ELEVATION_URL, payload)).statusCode).toBe(400);
    }
  });

  it.each([
    [{ ok: false, kind: "invalid", reason: "code_already_used" }, 403, "MFA_INVALID"],
    [{ ok: false, kind: "invalid", reason: "factor_unavailable" }, 403, "MFA_INVALID"],
    [{ ok: false, kind: "session_inactive" }, 401, "UNAUTHORIZED"],
    [{ ok: false, kind: "rate_limited", scope: "mfa_account", retryAfterMs: 60_000 }, 429, "RATE_LIMITED"],
    [{ ok: false, kind: "unavailable", reason: "keys_unavailable" }, 503, "SERVICE_UNAVAILABLE"],
  ] as const)("elevação recusada %j → %i %s", async (result, status, code) => {
    const { send } = await setup({ elevation: { elevate: vi.fn(async () => result as never) } });
    const response = await send("POST", MFA_ELEVATION_URL, { recoveryCode: "ABCD-EFGH-JKMN" });
    expect(response.statusCode).toBe(status);
    expect(response.json()).toMatchObject({ error: { code } });
    expect(response.body).not.toMatch(/code_already_used|factor_unavailable|ABCD/);
  });
});
