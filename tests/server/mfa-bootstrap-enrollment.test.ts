import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { MfaConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { DatabaseQueryError } from "../../server/src/infra/database/postgres.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { COUNT_LOGIN_ATTEMPTS_SQL, FIND_LOGIN_ACCOUNT_BY_ID_SQL, FIND_LOGIN_ACCOUNT_SQL, RECORD_LOGIN_FAILED_SQL } from "../../server/src/modules/auth/login/login-repository.ts";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import {
  CONSUME_BOOTSTRAP_SQL,
  FIND_BOOTSTRAP_AUTHORIZATION_SQL,
  FIND_ENROLL_CHALLENGE_SQL,
  ISSUE_ENROLL_CHALLENGE_SQL,
  LOCK_BOOTSTRAP_AUTHORIZATION_SQL,
  LOCK_CHALLENGE_BOOTSTRAP_SQL,
  LOCK_ENROLL_CHALLENGE_SQL,
  OPEN_ENROLL_CHALLENGE_SQL,
} from "../../server/src/modules/auth/mfa/mfa-bootstrap-enrollment-repository.ts";
import { createBootstrapEnrollmentService, type BootstrapEnrollmentServiceOptions } from "../../server/src/modules/auth/mfa/mfa-bootstrap-enrollment-service.ts";
import { CONSUME_LOGIN_CHALLENGE_SQL, COUNT_MFA_ATTEMPT_SQL, INCREMENT_CHALLENGE_ATTEMPT_SQL } from "../../server/src/modules/auth/mfa/mfa-challenge-repository.ts";
import { hashRecoveryCode } from "../../server/src/modules/auth/mfa/recovery-codes.ts";
import { totpAt } from "../../server/src/modules/auth/mfa/totp.ts";
import type { PasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { generateSessionToken, hashSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import { createMemoryMfa } from "./support/memory-mfa.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";

/**
 * Primeiro acesso com autorização de bootstrap — regras do SERVIÇO, com o banco em memória. As regras dos gatilhos que
 * o serviço precisa respeitar (desafio único e concluído antes do consumo, conta sem MFA ativo no consumo, evento do
 * consumo gravado pelo banco) estão no dublê; a execução real está em mfa-bootstrap-enrollment.integration.test.ts.
 * As transações são serializadas, como pela trava da conta.
 */

const MINUTE = 60_000;
const PASSWORD = "senha correta do administrador";
const IP = "203.0.113.9";
const KEYS = (): MfaConfig => ({ encryptionKeys: fakeMfaKeyRing(1, [1, 31]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 41]) });

interface Authorization {
  id: string;
  accountId: string;
  hash: Buffer;
  expiresAt: number;
  consumedAt: number | null;
  revokedAt: number | null;
}
interface Challenge {
  id: string;
  accountId: string;
  bootstrapId: string;
  hash: Buffer;
  expiresAt: number;
  attempts: number;
  consumedAt: number | null;
}

function setup(overrides: Partial<BootstrapEnrollmentServiceOptions> & { emailMax?: number; ipMax?: number } = {}) {
  const memory = createMemoryMfa();
  const { clock } = memory;
  let db: { authorizations: Authorization[]; challenges: Challenge[]; audit: string[] } = { authorizations: [], challenges: [], audit: [] };
  const credentials = new Map<string, { hash: string | null; locked: boolean }>();
  const loginCounts = new Map<string, number>();
  const loginFailures: Array<string | null> = [];
  const failing = { audit: false, trigger: true, sql: null as string | null };
  let mfaIpCount = 0;
  /** Roda quando o serviço chega à trava da autorização. */
  const hooks: { lockAuthorization?: () => void } = {};

  /** Recusa de um gatilho (CHECK), como o adaptador a entrega. */
  const violation = () => new DatabaseQueryError("23514");
  const hasActive = (accountId: string) => memory.factorsOf(accountId).some((factor) => factor.status === "active");
  const facts = (accountId: string | undefined) => {
    const account = memory.state.accounts.find((item) => item.id === accountId);
    if (!account) return [];
    const credential = credentials.get(account.id)!;
    return [
      {
        id: account.id,
        password_hash: credential.hash,
        password_algo: credential.hash === null ? null : "argon2id",
        account_status: account.status,
        locked: credential.locked,
        platform_admin_status: "active",
        has_active_membership: false,
        eligible_tenants: [],
        mfa_active: hasActive(account.id),
      },
    ];
  };
  const usable = (challenge: Challenge) => {
    const authorization = db.authorizations.find((item) => item.id === challenge.bootstrapId)!;
    return (
      challenge.consumedAt === null &&
      challenge.attempts < 5 &&
      clock.now() <= challenge.expiresAt &&
      authorization.consumedAt === null &&
      authorization.revokedAt === null &&
      clock.now() <= authorization.expiresAt
    );
  };

  memory.setSqlHandler((text, values, inTransaction) => {
    if (failing.sql === text) throw new Error("banco indisponível (simulado)");
    const [a, b, c, d] = values;
    const rows = ((): unknown[] => {
      switch (text) {
        case COUNT_LOGIN_ATTEMPTS_SQL:
          return (["login_email", "login_ip"] as const).map((scope, index) => {
            const key = `${scope}:${(values[index] as Buffer).toString("hex")}`;
            loginCounts.set(key, (loginCounts.get(key) ?? 0) + 1);
            return { scope, attempt_count: loginCounts.get(key), retry_after_ms: 1_000 };
          });
        case FIND_LOGIN_ACCOUNT_SQL:
          return facts(memory.state.accounts.find((account) => account.email === a)?.id);
        case FIND_LOGIN_ACCOUNT_BY_ID_SQL:
          return facts(a as string);
        case RECORD_LOGIN_FAILED_SQL:
          expect(inTransaction).toBe(false);
          loginFailures.push(a as string | null);
          return [];
        case FIND_BOOTSTRAP_AUTHORIZATION_SQL:
        case LOCK_BOOTSTRAP_AUTHORIZATION_SQL:
          return db.authorizations
            .filter((item) => item.hash.equals(a as Buffer) && (text === FIND_BOOTSTRAP_AUTHORIZATION_SQL || item.accountId === b))
            .map((item) => ({
              id: item.id,
              same_account: b === null ? null : item.accountId === b,
              consumed: item.consumedAt !== null,
              revoked: item.revokedAt !== null,
              expired: clock.now() >= item.expiresAt,
            }));
        case OPEN_ENROLL_CHALLENGE_SQL:
          return db.challenges
            .filter((item) => item.bootstrapId === a && item.accountId === b && item.consumedAt === null && item.expiresAt >= clock.now())
            .map((item) => ({ retry_after_ms: String(Math.max(1, item.expiresAt - clock.now())) }));
        case ISSUE_ENROLL_CHALLENGE_SQL: {
          expect(inTransaction).toBe(true);
          const authorization = db.authorizations.find((item) => item.id === a && item.accountId === b);
          if (!authorization || authorization.consumedAt !== null || authorization.revokedAt !== null) throw violation();
          const expiresAt = Math.min(clock.now() + (d as number), authorization.expiresAt);
          db.challenges.push({ id: randomUUID(), accountId: b as string, bootstrapId: a as string, hash: c as Buffer, expiresAt, attempts: 0, consumedAt: null });
          return [{ expires_at: new Date(expiresAt) }];
        }
        case FIND_ENROLL_CHALLENGE_SQL:
        case LOCK_ENROLL_CHALLENGE_SQL:
          return db.challenges
            .filter((item) => item.hash.equals(a as Buffer))
            .map((item) => ({ id: item.id, account_id: item.accountId, bootstrap_id: item.bootstrapId, attempt_count: item.attempts, usable: usable(item) }));
        case LOCK_CHALLENGE_BOOTSTRAP_SQL:
          expect(inTransaction).toBe(true);
          hooks.lockAuthorization?.();
          return db.authorizations
            .filter((item) => item.id === a && item.accountId === b && item.consumedAt === null && item.revokedAt === null && clock.now() <= item.expiresAt)
            .map((item) => ({ id: item.id }));
        case INCREMENT_CHALLENGE_ATTEMPT_SQL: {
          const challenge = db.challenges.find((item) => item.id === a)!;
          return [{ attempt_count: ++challenge.attempts }];
        }
        case CONSUME_LOGIN_CHALLENGE_SQL: {
          const challenge = db.challenges.find((item) => item.id === a && item.consumedAt === null);
          if (!challenge) return [];
          challenge.consumedAt = clock.now();
          return [{ id: challenge.id }];
        }
        case CONSUME_BOOTSTRAP_SQL: {
          expect(inTransaction).toBe(true);
          const authorization = db.authorizations.find((item) => item.id === a && item.accountId === b && item.consumedAt === null && item.revokedAt === null);
          if (!authorization) return [];
          // Gatilho do consumo: desafio desta autorização concluído e conta ativa, sem MFA ativo.
          const account = memory.state.accounts.find((item) => item.id === b)!;
          if (!db.challenges.some((item) => item.bootstrapId === a && item.consumedAt !== null) || account.status !== "active" || hasActive(account.id)) throw violation();
          authorization.consumedAt = clock.now();
          if (failing.trigger) {
            if (failing.audit) throw new Error("auditoria indisponível (simulado)");
            db.audit.push(`mfa_bootstrap_consumed:${authorization.id}`);
          }
          return [{ audited: failing.trigger }];
        }
        case COUNT_MFA_ATTEMPT_SQL:
          expect(a).toBe("mfa_ip");
          return [{ attempt_count: ++mfaIpCount, retry_after_ms: 60_000 }];
        default:
          throw new Error(`SQL inesperado: ${text.slice(0, 80)}`);
      }
    })();
    return { rows };
  });

  // Transações em fila (a trava da conta) e com o estado deste dublê desfeito no rollback.
  let tail: Promise<unknown> = Promise.resolve();
  const commitOrRestore = memory.db.transaction.bind(memory.db);
  memory.db.transaction = <T>(work: Parameters<typeof memory.db.transaction<T>>[0]): Promise<T> => {
    const run = tail.then(async () => {
      const snapshot = structuredClone({ ...db, authorizations: db.authorizations.map((x) => ({ ...x, hash: 0 })), challenges: db.challenges.map((x) => ({ ...x, hash: 0 })) });
      const hashes = [db.authorizations.map((x) => x.hash), db.challenges.map((x) => x.hash)] as const;
      try {
        return await commitOrRestore(work);
      } catch (error) {
        db = {
          audit: snapshot.audit,
          authorizations: snapshot.authorizations.map((x, i) => ({ ...x, hash: hashes[0][i]! })),
          challenges: snapshot.challenges.map((x, i) => ({ ...x, hash: hashes[1][i]! })),
        };
        throw error;
      }
    });
    tail = run.catch(() => undefined);
    return run;
  };

  const verify = vi.fn(async (password: string, stored: { hash: string }) => (stored.hash === `argon:${password}` ? { ok: true } : { ok: false, reason: "mismatch" }));
  const hasher = { hash: async (password: string) => `argon:${password}`, verify, identifyAlgorithm: (hash: string) => (hash.startsWith("argon:") ? "argon2id" : "unknown") } as unknown as PasswordHasher;
  const logs: string[] = [];
  const log = (object: unknown, message?: unknown) => void logs.push(JSON.stringify([object, message]));

  const { emailMax = 100, ipMax = 100, ...rest } = overrides;
  const service = createBootstrapEnrollmentService({
    db: memory.db,
    hasher,
    keys: KEYS(),
    attemptKeys: createAttemptKeys(new Secret(Buffer.alloc(32, 7))),
    loginLimits: { emailMax, ipMax, windowMs: 15 * MINUTE },
    logger: { info: log, warn: log, error: log } as unknown as BootstrapEnrollmentServiceOptions["logger"],
    repository: memory.repository,
    ...rest,
  });

  function administrator(options: { status?: "active" | "locked" | "disabled"; locked?: boolean; hash?: string | null } = {}) {
    const id = memory.addAccount({ status: options.status ?? "active" });
    credentials.set(id, { hash: options.hash === undefined ? `argon:${PASSWORD}` : options.hash, locked: options.locked ?? false });
    return { id, email: memory.state.accounts.find((item) => item.id === id)!.email };
  }
  function authorize(accountId: string, ttl = 60 * MINUTE) {
    const code = generateSessionToken().reveal();
    const authorization: Authorization = { id: randomUUID(), accountId, hash: hashSessionToken(code), expiresAt: clock.now() + ttl, consumedAt: null, revokedAt: null };
    db.authorizations.push(authorization);
    return { code, id: authorization.id, row: () => db.authorizations.find((item) => item.id === authorization.id)! };
  }
  const start = (email: string, bootstrapCode: string, password = PASSWORD) => service.start({ email, password, bootstrapCode, ip: IP, userAgent: "Navegador" });
  async function started(email: string, code: string) {
    const result = await start(email, code);
    if (!result.ok) throw new Error(`início recusado: ${JSON.stringify(result)}`);
    const secret = decodeBase32(result.manualEntryKey.reveal());
    return { token: result.challenge.token.reveal(), secret, result, now: () => totpAt(secret, clock.now()) };
  }
  const confirm = (token: string | null, code: string) => service.confirm({ token, code, ip: IP });
  const wrong = (secret: Buffer) => {
    const near = [-2, -1, 0, 1, 2].map((step) => totpAt(secret, clock.now() + step * 30_000));
    return ["000000", "111111", "222222", "333333", "444444", "555555"].find((code) => !near.includes(code))!;
  };

  return { memory, clock, service, administrator, authorize, start, started, confirm, wrong, verify, loginFailures, logs, failing, hooks, credentials, state: () => db };
}

describe("primeiro acesso: caminho completo", () => {
  it("senha + código → segredo → TOTP → fator ativo, autorização consumida com auditoria, 10 códigos e nenhuma sessão nova", async () => {
    const s = setup();
    const admin = s.administrator();
    const old = s.memory.addSession(admin.id);
    const authorization = s.authorize(admin.id);

    const enrollment = await s.started(admin.email, authorization.code);
    expect(enrollment.result.ok && enrollment.result.challenge.expiresAt.getTime()).toBe(s.clock.now() + 5 * MINUTE);
    expect(enrollment.result.ok && enrollment.result.otpauthUri.reveal()).toMatch(/^otpauth:\/\/totp\//);
    // Antes da confirmação: nada ativo, autorização aberta, nenhum código.
    expect(s.memory.factorsOf(admin.id).map((factor) => factor.status)).toEqual(["pending"]);
    expect(authorization.row().consumedAt).toBeNull();
    expect(s.memory.codesOf(admin.id)).toEqual([]);

    s.memory.calls.length = 0;
    const result = await s.confirm(enrollment.token, enrollment.now());
    if (!result.ok) throw new Error(JSON.stringify(result));
    const codes = result.recoveryCodes.reveal();
    expect(new Set(codes).size).toBe(10);
    expect(result.sessionsRevoked).toBe(1);
    expect(s.memory.state.sessions).toEqual([expect.objectContaining({ id: old, revokedReason: "mfa_changed" })]); // nenhuma criada
    expect(s.memory.factorsOf(admin.id)).toEqual([expect.objectContaining({ status: "active" })]);
    expect(authorization.row().consumedAt).toBe(s.clock.now());
    expect(s.state().audit).toEqual([`mfa_bootstrap_consumed:${authorization.id}`]);
    expect(s.memory.eventsOf(admin.id)).toEqual(["mfa_enrollment_started", "mfa_enrolled"]);
    expect(s.loginFailures).toEqual([]);
    // O banco guarda só o HMAC, preso à conta.
    const stored = s.memory.codesOf(admin.id).map((code) => code.hash.toString("hex"));
    expect(stored.sort()).toEqual(codes.map((code) => hashRecoveryCode(admin.id, code, KEYS()!.recoveryHmacKeys!).hash.toString("hex")).sort());
    // Ordem de travas: conta antes do fator.
    expect(s.memory.calls.indexOf("lockAccount")).toBeLessThan(s.memory.calls.indexOf("lockFactor"));
    // O passo usado fica gravado: o mesmo código não serve no login seguinte.
    expect(s.memory.factorsOf(admin.id)[0]!.lastUsedStep).toBe(Math.floor(s.clock.now() / 30_000));
  });

  it("o prazo do desafio nunca passa do vencimento da autorização", async () => {
    const s = setup();
    const admin = s.administrator();
    const { code } = s.authorize(admin.id, 2 * MINUTE);
    const { result } = await s.started(admin.email, code);
    expect(result.ok && result.challenge.expiresAt.getTime()).toBe(s.clock.now() + 2 * MINUTE);
  });
});

describe("primeiro acesso: recusas do início", () => {
  type Setup = ReturnType<typeof setup>;
  const cases: Array<[label: string, reason: string, prepare: (s: Setup) => { email: string; code: string; password?: string }]> = [
    ["conta inexistente", "invalid_credentials", (s) => ({ email: "ninguem@exemplo.test", code: s.authorize(s.administrator().id).code })],
    ["senha errada, código certo", "invalid_credentials", (s) => {
      const admin = s.administrator();
      return { email: admin.email, code: s.authorize(admin.id).code, password: "outra senha" };
    }],
    ["conta sem senha utilizável", "invalid_credentials", (s) => {
      const admin = s.administrator({ hash: null });
      return { email: admin.email, code: s.authorize(admin.id).code };
    }],
    ["conta inativa", "account_inactive", (s) => {
      const admin = s.administrator({ status: "disabled" });
      return { email: admin.email, code: s.authorize(admin.id).code };
    }],
    ["conta bloqueada", "account_locked", (s) => {
      const admin = s.administrator({ locked: true });
      return { email: admin.email, code: s.authorize(admin.id).code };
    }],
    ["código inexistente", "code_not_found", (s) => ({ email: s.administrator().email, code: generateSessionToken().reveal() })],
    ["código malformado", "code_not_found", (s) => ({ email: s.administrator().email, code: "123" })],
    ["código vencido", "code_expired", (s) => {
      const admin = s.administrator();
      return { email: admin.email, code: s.authorize(admin.id, 0).code };
    }],
    ["código usado", "code_consumed", (s) => {
      const admin = s.administrator();
      const authorization = s.authorize(admin.id);
      authorization.row().consumedAt = s.clock.now();
      return { email: admin.email, code: authorization.code };
    }],
    ["código revogado", "code_revoked", (s) => {
      const admin = s.administrator();
      const authorization = s.authorize(admin.id);
      authorization.row().revokedAt = s.clock.now();
      return { email: admin.email, code: authorization.code };
    }],
    ["código de outra conta", "code_of_another_account", (s) => ({ email: s.administrator().email, code: s.authorize(s.administrator().id).code })],
  ];

  it.each(cases)("%s → `invalid`, com auditoria e nada aberto", async (_label, reason, prepare) => {
    const s = setup();
    const { email, code, password } = prepare(s);
    s.verify.mockClear();
    expect(await s.start(email, code, password)).toEqual({ ok: false, kind: "invalid", reason });
    // Uma verificação de senha sempre, com ou sem conta: o tempo não revela a diferença.
    expect(s.verify).toHaveBeenCalledTimes(1);
    expect(s.loginFailures).toHaveLength(1);
    expect(s.state().challenges).toEqual([]);
    expect(s.memory.state.factors).toEqual([]);
    expect(s.memory.state.sessions).toEqual([]);
  });

  it("conta que já tem MFA → `invalid`; o fator existente não muda", async () => {
    const s = setup();
    const admin = s.administrator();
    const first = await s.started(admin.email, s.authorize(admin.id).code);
    expect((await s.confirm(first.token, first.now())).ok).toBe(true);
    const before = structuredClone(s.memory.factorsOf(admin.id));
    expect(await s.start(admin.email, s.authorize(admin.id).code)).toEqual({ ok: false, kind: "invalid", reason: "already_enrolled" });
    expect(structuredClone(s.memory.factorsOf(admin.id))).toEqual(before);
  });

  it("autorização revogada entre a leitura e a trava → `invalid`, com auditoria e nada aberto", async () => {
    const s = setup();
    const admin = s.administrator();
    const authorization = s.authorize(admin.id);
    s.memory.setHook((method) => {
      if (method === "lockAccount") authorization.row().revokedAt = s.clock.now();
    });
    expect(await s.start(admin.email, authorization.code)).toEqual({ ok: false, kind: "invalid", reason: "code_revoked" });
    expect(s.loginFailures).toEqual([admin.id]);
    expect(s.state().challenges).toEqual([]);
  });

  it("limite do login por e-mail e por IP: `rate_limited` antes de conferir a senha", async () => {
    for (const [limits, scope] of [[{ emailMax: 2 }, "login_email"], [{ ipMax: 2 }, "login_ip"]] as const) {
      const s = setup(limits);
      const admin = s.administrator();
      const { code } = s.authorize(admin.id);
      for (let i = 0; i < 2; i++) expect(await s.start(admin.email, code, "errada")).toMatchObject({ kind: "invalid" });
      s.verify.mockClear();
      expect(await s.start(admin.email, code)).toMatchObject({ ok: false, kind: "rate_limited", scope });
      expect(s.verify).not.toHaveBeenCalled();
    }
  });

  it("sem chaves de MFA → `unavailable`, sem contar tentativa nem conferir senha", async () => {
    const s = setup({ keys: undefined as unknown as MfaConfig });
    const admin = s.administrator();
    s.verify.mockClear();
    expect(await s.start(admin.email, s.authorize(admin.id).code)).toEqual({ ok: false, kind: "unavailable", reason: "keys_unavailable" });
    expect(s.verify).not.toHaveBeenCalled();
  });
});

describe("primeiro acesso: recusas da confirmação", () => {
  it("token ausente, malformado ou desconhecido → `invalid` e conta por IP", async () => {
    const s = setup();
    for (const token of [null, "x", generateSessionToken().reveal()]) {
      expect(await s.confirm(token, "123456")).toEqual({ ok: false, kind: "invalid", reason: "challenge_not_found", challengeEnded: true });
    }
    let last: unknown;
    for (let i = 0; i < 200; i++) last = await s.confirm(null, "123456");
    expect(last).toMatchObject({ kind: "rate_limited", scope: "mfa_ip" });
  });

  it("código errado grava só a tentativa; na 5ª o desafio acaba e nem o código certo é aceito", async () => {
    const s = setup();
    const admin = s.administrator();
    const authorization = s.authorize(admin.id);
    const enrollment = await s.started(admin.email, authorization.code);
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await s.confirm(enrollment.token, s.wrong(enrollment.secret))).toEqual({ ok: false, kind: "invalid", reason: "invalid_code", challengeEnded: attempt === 5 });
    }
    expect((await s.confirm(enrollment.token, enrollment.now())).ok).toBe(false);
    expect(s.memory.eventsOf(admin.id).filter((event) => event === "mfa_failed")).toHaveLength(5);
    expect(s.memory.factorsOf(admin.id).some((factor) => factor.status === "active")).toBe(false);
    expect(authorization.row().consumedAt).toBeNull();
    // Recomeçar durante o bloqueio da conta não abre outro desafio.
    expect(await s.start(admin.email, authorization.code)).toMatchObject({ kind: "rate_limited", scope: "mfa_account" });
  });

  it("desafio vencido → `invalid`; depois disso dá para recomeçar com o mesmo código", async () => {
    const s = setup();
    const admin = s.administrator();
    const authorization = s.authorize(admin.id);
    const enrollment = await s.started(admin.email, authorization.code);
    s.clock.advance(5 * MINUTE + 1);
    expect(await s.confirm(enrollment.token, enrollment.now())).toMatchObject({ kind: "invalid", reason: "challenge_unusable" });
    const again = await s.started(admin.email, authorization.code);
    expect(again.secret.equals(enrollment.secret)).toBe(false);
    expect((await s.confirm(again.token, again.now())).ok).toBe(true);
    expect(s.memory.factorsOf(admin.id).map((factor) => factor.status).sort()).toEqual(["active", "disabled"]);
  });

  it.each([
    ["autorização revogada durante o cadastro", "challenge_unusable", (s: ReturnType<typeof setup>, _id: string, row: Authorization) => void (row.revokedAt = s.clock.now())],
    ["conta desativada durante o cadastro", "account_not_eligible", (s: ReturnType<typeof setup>, id: string) => void (s.memory.state.accounts.find((a) => a.id === id)!.status = "disabled")],
    ["conta bloqueada durante o cadastro", "account_not_eligible", (s: ReturnType<typeof setup>, id: string) => void (s.credentials.get(id)!.locked = true)],
  ])("%s → `invalid`, sem fator, sem código e sem sessão", async (_label, reason, change) => {
    const s = setup();
    const admin = s.administrator();
    const authorization = s.authorize(admin.id);
    const enrollment = await s.started(admin.email, authorization.code);
    change(s, admin.id, authorization.row());
    expect(await s.confirm(enrollment.token, enrollment.now())).toMatchObject({ ok: false, kind: "invalid", reason });
    expect(s.memory.factorsOf(admin.id).map((factor) => factor.status)).toEqual(["pending"]);
    expect(s.memory.codesOf(admin.id)).toEqual([]);
    expect(authorization.row().consumedAt).toBeNull();
    expect(s.memory.state.sessions).toEqual([]);
  });
});

describe("primeiro acesso: concorrência e repetição", () => {
  it("autorização revogada entre a trava do desafio e a dela: a confirmação é recusada e nada é gravado", async () => {
    const s = setup();
    const admin = s.administrator();
    const authorization = s.authorize(admin.id);
    const enrollment = await s.started(admin.email, authorization.code);
    s.hooks.lockAuthorization = () => void (authorization.row().revokedAt = s.clock.now());
    expect(await s.confirm(enrollment.token, enrollment.now())).toMatchObject({ kind: "invalid", reason: "challenge_unusable" });
    expect(s.memory.factorsOf(admin.id).map((factor) => factor.status)).toEqual(["pending"]);
    expect(s.memory.codesOf(admin.id)).toEqual([]);
  });

  it("dois inícios simultâneos: um abre, o outro recebe o tempo de espera; só um segredo existe", async () => {
    const s = setup();
    const admin = s.administrator();
    const { code } = s.authorize(admin.id);
    const results = await Promise.all([s.start(admin.email, code), s.start(admin.email, code)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toEqual({ ok: false, kind: "rate_limited", scope: "bootstrap_challenge_open", retryAfterMs: 5 * MINUTE });
    expect(s.memory.factorsOf(admin.id).filter((factor) => factor.status === "pending")).toHaveLength(1);
    // O desafio aberto não foi prejudicado pela segunda tentativa.
    const winner = results.find((result) => result.ok)!;
    if (!winner.ok) throw new Error();
    expect((await s.confirm(winner.challenge.token.reveal(), totpAt(decodeBase32(winner.manualEntryKey.reveal()), s.clock.now()))).ok).toBe(true);
  });

  it("duas confirmações simultâneas com o código certo: uma ativa, a outra é recusada; um lote de códigos e um evento", async () => {
    const s = setup();
    const admin = s.administrator();
    const enrollment = await s.started(admin.email, s.authorize(admin.id).code);
    const results = await Promise.all([s.confirm(enrollment.token, enrollment.now()), s.confirm(enrollment.token, enrollment.now())]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(s.memory.codesOf(admin.id)).toHaveLength(10);
    expect(s.state().audit).toHaveLength(1);
  });

  it("repetir a confirmação ou o início depois de concluído é recusado: autorização de uso único", async () => {
    const s = setup();
    const admin = s.administrator();
    const authorization = s.authorize(admin.id);
    const enrollment = await s.started(admin.email, authorization.code);
    expect((await s.confirm(enrollment.token, enrollment.now())).ok).toBe(true);
    expect(await s.confirm(enrollment.token, enrollment.now())).toMatchObject({ kind: "invalid", reason: "challenge_unusable" });
    expect(await s.start(admin.email, authorization.code)).toMatchObject({ kind: "invalid" });
    expect(s.memory.codesOf(admin.id)).toHaveLength(10);
  });
});

describe("primeiro acesso: falhas no meio da transação", () => {
  const untouched = (s: ReturnType<typeof setup>, id: string, authorization: ReturnType<ReturnType<typeof setup>["authorize"]>) => {
    expect(s.memory.factorsOf(id).map((factor) => factor.status)).toEqual(["pending"]);
    expect(s.memory.codesOf(id)).toEqual([]);
    expect(authorization.row().consumedAt).toBeNull();
    expect(s.state().challenges[0]!.consumedAt).toBeNull();
    expect(s.state().audit).toEqual([]);
    expect(s.memory.eventsOf(id)).not.toContain("mfa_enrolled");
  };

  it.each(["activateFactor", "insertRecoveryCodes", "recordEvent", "revokeOtherSessions"] as const)("falha em %s desfaz tudo; repetir depois funciona", async (method) => {
    const s = setup();
    const admin = s.administrator();
    const authorization = s.authorize(admin.id);
    const enrollment = await s.started(admin.email, authorization.code);
    s.memory.setHook((current) => {
      if (current === method) throw new Error("falha simulada");
    });
    await expect(s.confirm(enrollment.token, enrollment.now())).rejects.toThrow("falha simulada");
    untouched(s, admin.id, authorization);
    s.memory.setHook(null);
    expect((await s.confirm(enrollment.token, enrollment.now())).ok).toBe(true);
  });

  it("falha da auditoria do consumo, ou gatilho da auditoria ausente: nada é consumido nem ativado", async () => {
    for (const broken of ["audit", "trigger"] as const) {
      const s = setup();
      const admin = s.administrator();
      const authorization = s.authorize(admin.id);
      const enrollment = await s.started(admin.email, authorization.code);
      if (broken === "audit") s.failing.audit = true;
      else s.failing.trigger = false;
      await expect(s.confirm(enrollment.token, enrollment.now())).rejects.toThrow(broken === "audit" ? /auditoria indisponível/ : /consumo sem auditoria/);
      untouched(s, admin.id, authorization);
    }
  });

  it("falha ao gravar o fator pendente ou o evento do início: nenhum desafio fica aberto", async () => {
    for (const method of ["insertPendingFactor", "recordEvent"] as const) {
      const s = setup();
      const admin = s.administrator();
      const { code } = s.authorize(admin.id);
      s.memory.setHook((current) => {
        if (current === method) throw new Error("falha simulada");
      });
      await expect(s.start(admin.email, code)).rejects.toThrow("falha simulada");
      expect(s.state().challenges).toEqual([]);
      expect(s.memory.state.factors).toEqual([]);
      s.memory.setHook(null);
      expect((await s.start(admin.email, code)).ok).toBe(true);
    }
  });
});

it("nada secreto nos logs do serviço, nem ao serializar os resultados", async () => {
  const s = setup();
  const admin = s.administrator();
  const { code } = s.authorize(admin.id);
  const enrollment = await s.started(admin.email, code);
  const failed = await s.confirm(enrollment.token, s.wrong(enrollment.secret));
  const done = await s.confirm(enrollment.token, enrollment.now());
  if (!done.ok || !enrollment.result.ok) throw new Error();
  const visible = [JSON.stringify([enrollment.result, failed, done]), s.logs.join("\n")].join("\n");
  for (const secret of [PASSWORD, code, enrollment.token, enrollment.result.manualEntryKey.reveal(), enrollment.result.otpauthUri.reveal(), ...done.recoveryCodes.reveal()]) {
    expect(visible).not.toContain(secret);
  }
});
