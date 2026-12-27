import { randomUUID } from "node:crypto";
import type { LoginConfig, MfaConfig } from "../../../config/env.ts";
import { Secret } from "../../../config/secret.ts";
import { DatabaseQueryError, type Database } from "../../../infra/database/postgres.ts";
import type { AttemptKeys } from "../login/attempt-keys.ts";
import { createCredentialChecker } from "../login/credential-check.ts";
import { countLoginAttempts, findLoginAccount, findLoginAccountById, recordLoginFailed } from "../login/login-repository.ts";
import type { PasswordHasher } from "../password/password-hasher.ts";
import { generateSessionToken, hashSessionToken, isWellFormedSessionToken, type RandomSource } from "../session/session-token.ts";
import { encodeBase32 } from "./base32.ts";
import {
  consumeBootstrapAuthorization,
  findBootstrapAuthorization,
  findEnrollChallenge,
  issueEnrollChallenge,
  lockBootstrapAuthorization,
  lockEnrollChallenge,
  openEnrollChallengeRetryMs,
  type BootstrapAuthorizationProblem,
} from "./mfa-bootstrap-enrollment-repository.ts";
import { consumeLoginChallenge, countMfaAttempt, incrementChallengeAttempt, MFA_CHALLENGE_MAX_ATTEMPTS } from "./mfa-challenge-repository.ts";
import { createMfaAttemptGuard } from "./mfa-attempts.ts";
import { MfaServiceError } from "./mfa-errors.ts";
import { MFA_LOCKOUT_POLICY, type MfaLockoutPolicy } from "./mfa-lockout.ts";
import { MFA_CHALLENGE_TTL_MS } from "./mfa-login-service.ts";
import { sqlMfaRepository, type MfaRepository } from "./mfa-repository.ts";
import {
  MFA_ATTEMPT_LIMITS,
  MFA_ENROLLMENT_LIMITS,
  MFA_ISSUER,
  PENDING_EXPIRY_MARGIN_MS,
  type MfaAttemptLimits,
  type MfaEnrollmentLimits,
  type MfaLogger,
} from "./mfa-service.ts";
import { createMfaVerifier } from "./mfa-verification.ts";
import { generateRecoveryCodes, hashRecoveryCode, RECOVERY_CODE_COUNT } from "./recovery-codes.ts";
import { buildOtpauthUri, generateTotpSecret } from "./totp.ts";

/**
 * Primeiro acesso administrativo: cadastro obrigatório do TOTP com autorização de bootstrap (D2, M6).
 *
 * Não usa `MfaSubject`: em production o administrador sem MFA não tem sessão. A conta vem da SENHA (início) e do
 * desafio gravado no banco (confirmação), nunca de um identificador enviado pelo cliente.
 *
 * `start` (e-mail + senha + código de bootstrap):
 * 1. limites do login, por e-mail e por IP (os MESMOS contadores), antes de qualquer verificação;
 * 2. uma verificação Argon2id, real ou fictícia; busca do código SEMPRE, também com a senha errada;
 * 3. qualquer recusa (conta, senha, status, MFA já ativo, código errado, vencido, usado, revogado ou de outra conta)
 *    → o mesmo `invalid`, com `login_failed` na auditoria. O motivo vai só para o log;
 * 4. numa transação: conta → autorização → limites → desafio `enroll` → fator pendente cifrado →
 *    `mfa_enrollment_started`. O segredo sai uma vez; o token do desafio, só para o cookie.
 *
 * `confirm` (cookie do desafio + código TOTP), numa transação e NESTA ordem, exigida pelos gatilhos:
 *    conta → desafio e autorização → fator pendente → limite → TOTP → desafio concluído → autorização consumida (o
 *    banco grava `mfa_bootstrap_consumed`) → fator ativo → 10 códigos de recuperação → `mfa_enrolled` → sessões da
 *    conta revogadas (D13). Qualquer erro desfaz tudo: a autorização continua aberta e nenhum código existe.
 *    Código errado: grava só a tentativa do desafio, a falha da conta e `mfa_failed`.
 *
 * Nenhuma sessão é criada: depois do cadastro, o administrador entra pelo login normal, com o segundo fator.
 *
 * Concorrência: toda operação trava a CONTA primeiro (como a emissão e a revogação da autorização). Dois inícios
 * simultâneos: um abre o desafio e o outro recebe `rate_limited`. Duas confirmações: uma ativa, a outra é recusada.
 *
 * Um desafio válido não pode ser substituído (regra do banco): quem perde a página espera o prazo dele (até 5 min).
 */

export interface BootstrapEnrollmentStartInput {
  /** E-mail já normalizado (`normalizeLoginEmail`). */
  email: string;
  password: string;
  /** Código entregue fora de banda por quem emitiu a autorização. */
  bootstrapCode: string;
  ip: string | undefined;
  userAgent: string | undefined;
}

export interface BootstrapEnrollmentConfirmInput {
  /** Token do cookie do desafio (`null` se ausente ou malformado). */
  token: string | null;
  code: string;
  ip: string | undefined;
}

export type BootstrapEnrollmentStartReason =
  | "invalid_credentials"
  | "account_inactive"
  | "account_locked"
  | "already_enrolled"
  /** O banco recusou o desafio: a autorização mudou entre a leitura e a gravação. */
  | "challenge_refused"
  | BootstrapAuthorizationProblem;

export type BootstrapEnrollmentConfirmReason =
  | "challenge_not_found"
  | "challenge_unusable"
  | "account_not_eligible"
  | "already_enrolled"
  | "enrollment_expired"
  | "invalid_code";

export type BootstrapEnrollmentLimitScope = "login_email" | "login_ip" | "mfa_account" | "mfa_ip" | "mfa_enrollment" | "bootstrap_challenge_open";

type RateLimited = { ok: false; kind: "rate_limited"; scope: BootstrapEnrollmentLimitScope; retryAfterMs: number };
type Unavailable = { ok: false; kind: "unavailable"; reason: "keys_unavailable" | "integrity_failure" | "password_hash_overloaded" };

export type BootstrapEnrollmentStart =
  | {
      ok: true;
      challenge: { token: Secret<string>; expiresAt: Date };
      /** CONTÊM o segredo: só para a resposta desta requisição, uma vez. */
      otpauthUri: Secret<string>;
      manualEntryKey: Secret<string>;
    }
  | { ok: false; kind: "invalid"; reason: BootstrapEnrollmentStartReason }
  | RateLimited
  | Unavailable;

export type BootstrapEnrollmentConfirmation =
  | { ok: true; recoveryCodes: Secret<readonly string[]>; sessionsRevoked: number }
  /** `challengeEnded`: o desafio não serve mais (o cookie pode ser apagado). */
  | { ok: false; kind: "invalid"; reason: BootstrapEnrollmentConfirmReason; challengeEnded: boolean }
  | RateLimited
  | Unavailable;

export interface BootstrapEnrollmentService {
  start(input: BootstrapEnrollmentStartInput): Promise<BootstrapEnrollmentStart>;
  confirm(input: BootstrapEnrollmentConfirmInput): Promise<BootstrapEnrollmentConfirmation>;
}

export interface BootstrapEnrollmentServiceOptions {
  db: Pick<Database, "query" | "transaction">;
  hasher: PasswordHasher;
  keys: MfaConfig;
  attemptKeys: AttemptKeys;
  loginLimits: Pick<LoginConfig, "emailMax" | "ipMax" | "windowMs">;
  limits?: MfaAttemptLimits;
  lockout?: MfaLockoutPolicy;
  enrollmentLimits?: MfaEnrollmentLimits;
  logger?: MfaLogger;
  random?: RandomSource;
  /** Substitui o repositório de fatores (testes). */
  repository?: MfaRepository;
  /** Fonte do segredo TOTP (testes). */
  generateSecret?: () => Buffer;
}

/** Fim da transação com um resultado de recusa: ROLLBACK, nada fica gravado. */
class Refused<T> extends Error {
  readonly result: T;

  constructor(result: T) {
    super("Cadastro por bootstrap recusado.");
    this.result = result;
  }
}

/** Só leitura dos fatos da conta: aqui a política de MFA dos papéis não decide nada. */
const FACTS_POLICY = Object.freeze({ superAdminRequiresMfa: true });
const NO_HASH = Buffer.alloc(32);
const isCheckViolation = (error: unknown) => error instanceof DatabaseQueryError && error.code === "PG_23514";

export function createBootstrapEnrollmentService(options: BootstrapEnrollmentServiceOptions): BootstrapEnrollmentService {
  const { db, attemptKeys, loginLimits, logger } = options;
  const limits = options.limits ?? MFA_ATTEMPT_LIMITS;
  const enrollmentLimits = options.enrollmentLimits ?? MFA_ENROLLMENT_LIMITS;
  const repo = options.repository ?? sqlMfaRepository;
  const newSecret = options.generateSecret ?? generateTotpSecret;
  const credentials = createCredentialChecker(options.hasher);
  const verifier = createMfaVerifier({ keys: options.keys, repository: repo, logger });
  const guard = createMfaAttemptGuard({ repository: repo, attemptKeys, limits, lockout: options.lockout ?? MFA_LOCKOUT_POLICY, logger });
  const recoveryKeys = options.keys?.encryptionKeys ? options.keys.recoveryHmacKeys : undefined;

  const unavailable = (reason: Unavailable["reason"]): Unavailable => ({ ok: false, kind: "unavailable", reason });
  const rateLimited = (scope: BootstrapEnrollmentLimitScope, retryAfterMs: number): RateLimited => ({ ok: false, kind: "rate_limited", scope, retryAfterMs });
  const startInvalid = (reason: BootstrapEnrollmentStartReason) => ({ ok: false as const, kind: "invalid" as const, reason });
  const confirmInvalid = (reason: BootstrapEnrollmentConfirmReason, challengeEnded = true) => ({ ok: false as const, kind: "invalid" as const, reason, challengeEnded });

  /** Só chaves ou integridade viram 503; o resto é falha inesperada e sobe. */
  function unavailableOrThrow(error: unknown): Unavailable {
    if (error instanceof MfaServiceError && (error.reason === "keys_unavailable" || error.reason === "integrity_failure")) return unavailable(error.reason);
    throw error;
  }

  async function rejectUnresolved(ip: string | undefined, reason: BootstrapEnrollmentConfirmReason): Promise<BootstrapEnrollmentConfirmation> {
    const count = await countMfaAttempt(db, { scope: "mfa_ip", keyHash: attemptKeys.mfaIp(ip), windowMs: limits.windowMs });
    return count.attemptCount > limits.ipMax ? rateLimited("mfa_ip", count.retryAfterMs) : confirmInvalid(reason);
  }

  return {
    async start(input) {
      if (!recoveryKeys) return unavailable("keys_unavailable");
      const ipHash = attemptKeys.auditIp(input.ip);

      // 1. Mesmo orçamento do login: este caminho não abre uma segunda via de adivinhação de senha.
      const counts = await countLoginAttempts(db, {
        emailKey: attemptKeys.loginEmail(input.email),
        ipKey: attemptKeys.loginIp(input.ip),
        windowMs: loginLimits.windowMs,
      });
      const exceeded = counts.filter((count) => count.attemptCount > (count.scope === "login_email" ? loginLimits.emailMax : loginLimits.ipMax));
      if (exceeded.length > 0) {
        const worst = exceeded.reduce((a, b) => (b.retryAfterMs > a.retryAfterMs ? b : a));
        return rateLimited(worst.scope, worst.retryAfterMs);
      }

      // 2. Senha e código são sempre conferidos, os dois: a resposta e o tempo não dizem qual falhou.
      const facts = await findLoginAccount(db, input.email, FACTS_POLICY);
      const credential = await credentials.check(facts, input.password);
      if (credential === "overloaded") return unavailable("password_hash_overloaded");
      const account = credential === "ok" ? facts : null;
      const codeHash = isWellFormedSessionToken(input.bootstrapCode) ? hashSessionToken(input.bootstrapCode) : NO_HASH;
      const authorization = await findBootstrapAuthorization(db, codeHash, account?.accountId ?? null);

      const refuse = async (reason: BootstrapEnrollmentStartReason) => {
        await recordLoginFailed(db, { accountId: facts?.accountId ?? null, ipHash });
        return startInvalid(reason);
      };
      if (!account) return refuse("invalid_credentials");
      if (account.accountStatus !== "active") return refuse("account_inactive");
      if (account.locked) return refuse("account_locked");
      if (account.mfaActive) return refuse("already_enrolled");
      if (authorization.problem !== null) return refuse(authorization.problem);

      // 3. Abertura do cadastro, tudo ou nada.
      const { accountId } = account;
      const token = generateSessionToken(options.random);
      const secret = newSecret();
      let result: BootstrapEnrollmentStart;
      try {
        result = await db.transaction(async (tx): Promise<BootstrapEnrollmentStart> => {
          const refused = (outcome: BootstrapEnrollmentStart) => new Refused(outcome);
          const locked = await repo.lockAccount(tx, accountId);
          if (!locked || locked.status !== "active") throw refused(startInvalid("account_inactive"));
          if (await repo.hasActiveFactor(tx, accountId)) throw refused(startInvalid("already_enrolled"));
          const open = await lockBootstrapAuthorization(tx, codeHash, accountId);
          if (open.problem !== null) throw refused(startInvalid(open.problem));

          const limited = await guard.check(tx, guard.keysFor(accountId, null));
          if (limited) throw refused(rateLimited(limited.scope, limited.retryAfterMs));
          const waitMs = await openEnrollChallengeRetryMs(tx, { bootstrapId: open.id, accountId });
          if (waitMs !== null) throw refused(rateLimited("bootstrap_challenge_open", waitMs));
          await repo.disablePendingFactors(tx, accountId);
          const recent = await repo.countRecentAbandonedEnrollments(tx, { accountId, windowMs: enrollmentLimits.windowMs });
          if (recent.abandoned > enrollmentLimits.maxAbandoned) throw refused(rateLimited("mfa_enrollment", recent.retryAfterMs));

          const challenge = await issueEnrollChallenge(tx, {
            bootstrapId: open.id,
            accountId,
            tokenHash: hashSessionToken(token.reveal()),
            ttlMs: MFA_CHALLENGE_TTL_MS,
            ipHash,
            userAgentHash: attemptKeys.auditUserAgent(input.userAgent),
          }).catch((error: unknown) => {
            throw isCheckViolation(error) ? refused(startInvalid("challenge_refused")) : error;
          });
          const factorId = randomUUID();
          await repo.insertPendingFactor(tx, { factorId, accountId, sealed: verifier.sealSecret(secret, accountId, factorId) });
          await repo.recordEvent(tx, { accountId, event: "mfa_enrollment_started", ipHash, sessionId: null });
          return {
            ok: true,
            challenge: { token, expiresAt: challenge.expiresAt },
            otpauthUri: new Secret(buildOtpauthUri({ issuer: MFA_ISSUER, accountName: locked.email, secret })),
            manualEntryKey: new Secret(encodeBase32(secret, { padding: false })),
          };
        });
      } catch (error) {
        if (!(error instanceof Refused)) return unavailableOrThrow(error);
        result = error.result as BootstrapEnrollmentStart;
      } finally {
        secret.fill(0);
      }
      // A transação foi desfeita: a recusa é auditada fora dela, como as demais.
      return !result.ok && result.kind === "invalid" ? refuse(result.reason) : result;
    },

    async confirm(input) {
      const tokenHash = input.token !== null && isWellFormedSessionToken(input.token) ? hashSessionToken(input.token) : null;
      const resolved = tokenHash ? await findEnrollChallenge(db, tokenHash) : null;
      if (!tokenHash || !resolved) return rejectUnresolved(input.ip, "challenge_not_found");
      if (!resolved.usable) return rejectUnresolved(input.ip, "challenge_unusable");
      if (!recoveryKeys) return unavailable("keys_unavailable");

      const { accountId } = resolved;
      const ipHash = attemptKeys.auditIp(input.ip);
      const keys = guard.keysFor(accountId, null);
      const before = await guard.check(db, keys);
      if (before) return rateLimited(before.scope, before.retryAfterMs);

      try {
        return await db.transaction(async (tx): Promise<BootstrapEnrollmentConfirmation> => {
          const refused = (reason: BootstrapEnrollmentConfirmReason) => new Refused<BootstrapEnrollmentConfirmation>(confirmInvalid(reason));
          // 1. conta, relida: inativa ou bloqueada desde o início do cadastro não conclui
          const locked = await repo.lockAccount(tx, accountId);
          const facts = locked ? await findLoginAccountById(tx, accountId, FACTS_POLICY) : null;
          if (!facts || facts.accountStatus !== "active" || facts.locked) throw refused("account_not_eligible");
          // 2. desafio e autorização
          const challenge = await lockEnrollChallenge(tx, tokenHash);
          if (!challenge || !challenge.usable || challenge.accountId !== accountId) throw refused("challenge_unusable");
          if (facts.mfaActive) throw refused("already_enrolled");
          // 3. fator pendente
          const factor = await repo.lockFactor(tx, accountId, "pending");
          if (!factor) throw refused("enrollment_expired");
          const limited = await guard.check(tx, keys);
          if (limited) return rateLimited(limited.scope, limited.retryAfterMs);
          const nowMs = await repo.databaseNowMs(tx);
          if (nowMs > factor.pendingExpiresAt.getTime() - PENDING_EXPIRY_MARGIN_MS) throw refused("enrollment_expired");
          // 4. prova, antes de qualquer escrita
          let step: number;
          try {
            step = verifier.acceptTotp(factor, input.code, nowMs);
          } catch (error) {
            if (!(error instanceof MfaServiceError) || error.reason !== "invalid_code") throw error;
            const attempts = await incrementChallengeAttempt(tx, challenge);
            await guard.recordFailure(tx, keys, { accountId, ipHash, sessionId: null });
            return confirmInvalid("invalid_code", attempts >= MFA_CHALLENGE_MAX_ATTEMPTS); // COMMIT só da falha
          }
          // 5. desafio concluído → autorização consumida. Os gatilhos reconferem prazo, elegibilidade e MFA ativo.
          try {
            const consumed = (await consumeLoginChallenge(tx, challenge)) && (await consumeBootstrapAuthorization(tx, challenge));
            if (!consumed) throw refused("challenge_unusable");
          } catch (error) {
            throw isCheckViolation(error) ? refused("account_not_eligible") : error;
          }
          // 6. só agora o fator (o gatilho do consumo recusa conta com MFA ativo) e os códigos
          if (!(await repo.activateFactor(tx, { factorId: factor.id, accountId, step }))) throw new Error("confirm: fator não ativado.");
          const codes = generateRecoveryCodes();
          const hashes = codes.map((code) => hashRecoveryCode(accountId, code, recoveryKeys).hash);
          let inserted: number;
          try {
            inserted = await repo.insertRecoveryCodes(tx, { accountId, factorId: factor.id, keyVersion: recoveryKeys.activeVersion, hashes });
          } finally {
            for (const hash of hashes) hash.fill(0);
          }
          if (inserted !== RECOVERY_CODE_COUNT) throw new Error("confirm: lote de códigos de recuperação incompleto.");
          await repo.recordEvent(tx, { accountId, event: "mfa_enrolled", ipHash, sessionId: null });
          const sessionsRevoked = await repo.revokeOtherSessions(tx, { accountId, exceptSessionId: null });
          return { ok: true, recoveryCodes: new Secret<readonly string[]>(Object.freeze([...codes])), sessionsRevoked };
        });
      } catch (error) {
        if (error instanceof Refused) return error.result as BootstrapEnrollmentConfirmation;
        return unavailableOrThrow(error);
      }
    },
  };
}
