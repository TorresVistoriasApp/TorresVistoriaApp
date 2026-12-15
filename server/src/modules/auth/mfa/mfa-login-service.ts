import type { MfaConfig, SessionConfig } from "../../../config/env.ts";
import { DatabaseQueryError, type Database } from "../../../infra/database/postgres.ts";
import type { AttemptKeys } from "../login/attempt-keys.ts";
import { createLoginSession, findLoginAccountById, type CreatedLoginSession, type LoginAccountFacts, type LoginMfaProof } from "../login/login-repository.ts";
import { decideLoginIdentity, type LoginIdentity, type LoginMfaChallenges } from "../login/login-service.ts";
import type { AuthProduct } from "../products.ts";
import { insertMfaElevation, MFA_ELEVATION_TTL_MS } from "../session/session-elevation-repository.ts";
import type { IssuedSession, SessionPrincipal } from "../session/session-service.ts";
import { generateSessionToken, hashSessionToken, isWellFormedSessionToken, type RandomSource } from "../session/session-token.ts";
import {
  countMfaAttempt,
  findLoginChallenge,
  incrementChallengeAttempt,
  issueLoginChallenge,
  lockLoginChallenge,
  MFA_CHALLENGE_MAX_ATTEMPTS,
} from "./mfa-challenge-repository.ts";
import { createMfaAttemptGuard } from "./mfa-attempts.ts";
import { MfaServiceError } from "./mfa-errors.ts";
import { MFA_LOCKOUT_POLICY, type MfaLockoutPolicy } from "./mfa-lockout.ts";
import { sqlMfaRepository, type MfaRepository } from "./mfa-repository.ts";
import { MFA_ATTEMPT_LIMITS, type MfaAttemptLimits, type MfaLogger } from "./mfa-service.ts";
import { createMfaVerifier } from "./mfa-verification.ts";

/**
 * Login com MFA (P1.5.2.4, decisões D1, D3, D9, D10).
 *
 * Fluxo:
 * 1. Senha certa (login-service.ts) numa conta com fator TOTP ATIVO → nenhuma sessão: um DESAFIO de login
 *    (token opaco de 256 bits; o banco guarda só o SHA-256), 5 min, até 5 tentativas, uso único.
 * 2. `verify`: o token (cookie HttpOnly) é resolvido NO BANCO; a conta vem do desafio, nunca do cliente.
 *    Na MESMA transação: trava o desafio → trava o fator → confere TOTP (bloqueio de reuso) ou consome um
 *    código de recuperação → refaz a identidade pelos fatos do banco → cria a sessão com `mfa_verified_at`
 *    e a prova (desafio, fator, passo ou código); a criação CONSOME o desafio no banco (gatilho
 *    sessions_mfa_proof, P1.5.2.5.2) → revoga a sessão anterior do cookie, se for da mesma conta → ELEVAÇÃO
 *    inicial de 10 min (`source = 'login'`, com a MESMA prova gravada na sessão; P1.5.2.5.3) → audita
 *    (`mfa_verified`/`mfa_recovery_used` e `mfa_elevated`).
 *    Qualquer erro no meio desfaz tudo (nenhum código gasto, nenhum desafio consumido, nenhuma sessão, nenhuma
 *    elevação).
 *    Código errado ou reutilizado: a transação grava SÓ a tentativa no desafio, a falha da conta e
 *    `mfa_failed` (e `mfa_lockout` na 5ª falha da janela).
 *
 * Limites (P1.5.2.4, revisão: SÓ FALHAS contam; regra única com a sessão, mfa-attempts.ts):
 * - por conta: 5 falhas em 15 min bloqueiam (bloqueio progressivo de 15 min a 24 h). Prova válida não conta,
 *   então logins legítimos seguidos nunca se bloqueiam. Conferido antes da transação (só leitura) e de novo
 *   depois da trava do fator, em série com toda prova da conta: exato sob concorrência. Só existe conta
 *   resolvida depois da senha certa: terceiros sem a senha não consomem o limite de ninguém;
 * - por IP: só token que NÃO resolve um desafio válido conta (varredura com tokens inventados), 50 em 15 min.
 *   Quem tem um desafio válido não é barrado por vizinhos do mesmo IP/NAT.
 *
 * Respostas: o chamador recebe só `invalid` (genérico), `rate_limited` ou `unavailable`; o motivo interno é
 * só para o log. Nada aqui loga ou devolve código, segredo, token ou hash.
 */

export const MFA_CHALLENGE_TTL_MS = 5 * 60_000;

export interface MfaLoginVerifyInput {
  product: AuthProduct;
  /** Token do cookie do desafio (`null` se ausente ou malformado). */
  token: string | null;
  /** Exatamente um: código TOTP ou código de recuperação. */
  proof: { type: "totp"; code: string } | { type: "recovery_code"; code: string };
  ip: string | undefined;
  /** Token do cookie de sessão recebido, se bem formado (revogado só se for da MESMA conta). */
  previousToken: string | null;
}

export type MfaLoginInvalidReason =
  | "challenge_not_found"
  | "challenge_unusable"
  | "invalid_code"
  | "code_already_used"
  | "factor_unavailable"
  | "account_not_eligible";

export type MfaLoginVerification =
  | { ok: true; issued: IssuedSession; identity: LoginIdentity; method: "totp" | "recovery_code"; previousRevoked: boolean }
  /** `challengeEnded`: o desafio não serve mais (o cookie pode ser apagado). */
  | { ok: false; kind: "invalid"; reason: MfaLoginInvalidReason; challengeEnded: boolean }
  | { ok: false; kind: "rate_limited"; scope: "mfa_account" | "mfa_ip"; retryAfterMs: number }
  | { ok: false; kind: "unavailable"; reason: "keys_unavailable" | "integrity_failure" };

export interface MfaLoginService extends LoginMfaChallenges {
  verify(input: MfaLoginVerifyInput): Promise<MfaLoginVerification>;
}

export interface MfaLoginServiceOptions {
  db: Pick<Database, "query" | "transaction">;
  keys: MfaConfig;
  attemptKeys: AttemptKeys;
  sessionConfig: SessionConfig;
  limits?: MfaAttemptLimits;
  lockout?: MfaLockoutPolicy;
  logger?: MfaLogger;
  random?: RandomSource;
  /** Substitui o repositório de fatores (testes). */
  repository?: MfaRepository;
}

/** Fim da transação sem sessão: nada é gravado (rollback) e o chamador recebe `invalid`. */
class LoginAbort extends Error {
  readonly reason: MfaLoginInvalidReason;

  constructor(reason: MfaLoginInvalidReason) {
    super(reason);
    this.reason = reason;
  }
}

/** Política satisfeita: com MFA conferido, administradores e SUPER_ADMIN são utilizáveis (D2/B2). */
const MFA_SATISFIED = Object.freeze({ platformAdminRequiresMfa: false, superAdminRequiresMfa: false });

function toPrincipal(product: AuthProduct, created: CreatedLoginSession): SessionPrincipal {
  const session = created.record;
  return {
    sessionId: session.id,
    accountId: session.accountId,
    familyId: session.familyId,
    product,
    principalType: session.principalType,
    activeTenantId: session.activeTenantId,
    tenantMembershipVerified: false,
    mfaVerifiedAt: session.mfaVerifiedAt,
    idleExpiresAt: session.idleExpiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
  };
}

export function createMfaLoginService(options: MfaLoginServiceOptions): MfaLoginService {
  const { db, attemptKeys, sessionConfig, logger } = options;
  const limits = options.limits ?? MFA_ATTEMPT_LIMITS;
  const lockout = options.lockout ?? MFA_LOCKOUT_POLICY;
  const repo = options.repository ?? sqlMfaRepository;
  const verifier = createMfaVerifier({ keys: options.keys, repository: repo, logger });
  const available = Boolean(options.keys?.encryptionKeys && options.keys?.recoveryHmacKeys);
  // Só FALHAS contam (mfa-attempts.ts), na mesma regra da verificação na sessão.
  const guard = createMfaAttemptGuard({ repository: repo, attemptKeys, limits, lockout, logger });

  async function rejectUnresolved(ip: string | undefined, reason: MfaLoginInvalidReason): Promise<MfaLoginVerification> {
    const count = await countMfaAttempt(db, { scope: "mfa_ip", keyHash: attemptKeys.mfaIp(ip), windowMs: limits.windowMs });
    if (count.attemptCount > limits.ipMax) {
      logger?.warn({ code: "MFA_RATE_LIMITED", scope: "mfa_ip" }, "mfa login ip limit exceeded");
      return { ok: false, kind: "rate_limited", scope: "mfa_ip", retryAfterMs: count.retryAfterMs };
    }
    return { ok: false, kind: "invalid", reason, challengeEnded: true };
  }

  return {
    available,

    async issueChallenge(input) {
      if (!available) throw new MfaServiceError("keys_unavailable");
      const token = generateSessionToken(options.random);
      const issued = await issueLoginChallenge(db, {
        accountId: input.accountId,
        tokenHash: hashSessionToken(token.reveal()),
        ttlMs: MFA_CHALLENGE_TTL_MS,
        ipHash: attemptKeys.auditIp(input.ip),
        userAgentHash: attemptKeys.auditUserAgent(input.userAgent),
      });
      return { token, expiresAt: issued.expiresAt };
    },

    async verify(input) {
      if (input.product !== "vistoria") throw new RangeError("Login com MFA só existe no produto vistoria nesta etapa.");
      const proof = input.proof;
      if (proof?.type !== "totp" && proof?.type !== "recovery_code") throw new TypeError("verify exige um código TOTP ou de recuperação.");
      const ipHash = attemptKeys.auditIp(input.ip);

      const tokenHash = input.token !== null && isWellFormedSessionToken(input.token) ? hashSessionToken(input.token) : null;
      const resolved = tokenHash ? await findLoginChallenge(db, tokenHash) : null;
      if (!resolved) return rejectUnresolved(input.ip, "challenge_not_found");
      if (!resolved.usable) return rejectUnresolved(input.ip, "challenge_unusable");
      if (!available) return { ok: false, kind: "unavailable", reason: "keys_unavailable" };

      // Conta resolvida pelo desafio (a senha já foi conferida). Sem chave de IP: quem tem desafio válido não
      // é barrado por IP compartilhado (NAT); o IP só conta tokens que não resolvem (rejectUnresolved).
      const keys = guard.keysFor(resolved.accountId, null);
      const before = await guard.check(db, keys); // só leitura: bloqueado → recusa sem abrir transação
      if (before) return { ok: false, kind: "rate_limited", scope: "mfa_account", retryAfterMs: before.retryAfterMs };

      try {
        return await db.transaction(async (tx): Promise<MfaLoginVerification> => {
          // 1. desafio (relido e travado: outra tentativa simultânea espera aqui)
          const challenge = await lockLoginChallenge(tx, tokenHash!);
          if (!challenge || !challenge.usable || challenge.accountId !== resolved.accountId) throw new LoginAbort("challenge_unusable");
          // 2. fator
          const factor = await verifier.lockActiveFactor(tx, challenge.accountId);
          // 2b. limite de novo, agora em série com toda prova da conta (exato sob concorrência); nada gravado
          const limited = await guard.check(tx, keys);
          if (limited) return { ok: false, kind: "rate_limited", scope: "mfa_account", retryAfterMs: limited.retryAfterMs };
          // 3. código (TOTP com reuso bloqueado, ou código de recuperação consumido); a prova vai para a sessão
          let mfaProof: LoginMfaProof;
          try {
            if (proof.type === "totp") {
              const nowMs = await repo.databaseNowMs(tx);
              const step = verifier.acceptTotp(factor, proof.code, nowMs);
              await verifier.recordTotpUse(tx, factor, step);
              mfaProof = { challengeId: challenge.id, factorId: factor.id, totpStep: step, recoveryCodeId: null };
            } else {
              const recoveryCodeId = await verifier.consumeRecoveryCode(tx, factor, proof.code);
              mfaProof = { challengeId: challenge.id, factorId: factor.id, totpStep: null, recoveryCodeId };
            }
          } catch (error) {
            if (error instanceof MfaServiceError && (error.reason === "invalid_code" || error.reason === "code_already_used")) {
              // Só a tentativa do desafio, a falha da conta e a auditoria ficam gravadas (COMMIT): nada mais
              // mudou nesta transação (a prova vem antes de qualquer escrita).
              const attempts = await incrementChallengeAttempt(tx, challenge);
              await guard.recordFailure(tx, keys, { accountId: challenge.accountId, ipHash, sessionId: null });
              return { ok: false, kind: "invalid", reason: error.reason, challengeEnded: attempts >= MFA_CHALLENGE_MAX_ATTEMPTS };
            }
            throw error;
          }
          // 4. identidade refeita no banco, com a política de MFA satisfeita
          const identity = decideIdentity(await findLoginAccountById(tx, challenge.accountId, MFA_SATISFIED));
          // 5. sessão com mfa_verified_at e a prova gravada (+ revogação da anterior da mesma conta + login_succeeded).
          //    P1.5.2.5.2: a CRIAÇÃO da sessão consome o desafio (gatilho sessions_mfa_proof): uso único e vínculo
          //    sessão ↔ desafio ↔ prova no banco. Desafio já consumido ou encerrado → 23514 → desafio inutilizável.
          const token = generateSessionToken(options.random);
          const profile = sessionConfig.products[input.product];
          const created = await createLoginSession(tx, {
            accountId: challenge.accountId,
            tokenHash: hashSessionToken(token.reveal()),
            principalType: identity.principalType,
            activeTenantId: identity.activeTenantId,
            idleTimeoutMs: profile.idleTimeoutMs,
            absoluteTimeoutMs: profile.absoluteTimeoutMs,
            previousTokenHash:
              input.previousToken !== null && isWellFormedSessionToken(input.previousToken) ? hashSessionToken(input.previousToken) : null,
            ipHash,
            ...MFA_SATISFIED,
            mfaProof,
          }).catch((error: unknown) => {
            if (error instanceof DatabaseQueryError && error.code === "PG_23514") throw new LoginAbort("challenge_unusable");
            throw error;
          });
          if (!created) throw new LoginAbort("account_not_eligible");
          // 6. elevação inicial (P1.5.2.5.3): a prova é a MESMA gravada na sessão (o gatilho de prova exige
          //    igualdade exata: desafio, fator e passo ou código). Falha aqui desfaz a sessão, o consumo do
          //    desafio e a prova (mesma transação). Nada de segredo: só identificadores.
          await insertMfaElevation(tx, {
            sessionId: created.record.id,
            accountId: challenge.accountId,
            ttlMs: MFA_ELEVATION_TTL_MS,
            proof: {
              source: "login",
              factorId: mfaProof.factorId,
              loginChallengeId: mfaProof.challengeId,
              totpStep: mfaProof.totpStep,
              recoveryCodeId: mfaProof.recoveryCodeId,
            },
          });
          await repo.recordEvent(tx, {
            accountId: challenge.accountId,
            event: proof.type === "totp" ? "mfa_verified" : "mfa_recovery_used",
            ipHash,
            sessionId: created.record.id,
          });
          await repo.recordEvent(tx, { accountId: challenge.accountId, event: "mfa_elevated", ipHash, sessionId: created.record.id });
          return {
            ok: true,
            issued: { token, principal: toPrincipal(input.product, created) },
            identity,
            method: proof.type,
            previousRevoked: created.previousRevoked,
          };
        });
      } catch (error) {
        if (error instanceof LoginAbort) return { ok: false, kind: "invalid", reason: error.reason, challengeEnded: true };
        if (error instanceof MfaServiceError) {
          if (error.reason === "keys_unavailable" || error.reason === "integrity_failure") return { ok: false, kind: "unavailable", reason: error.reason };
          // Fator desativado/ausente no meio do caminho: o desafio não leva a lugar nenhum.
          return { ok: false, kind: "invalid", reason: "factor_unavailable", challengeEnded: true };
        }
        throw error;
      }
    },
  };
}

/** Identidade pelos fatos do banco, com o MFA satisfeito; conta inativa/bloqueada ou sem identidade → aborta. */
function decideIdentity(facts: LoginAccountFacts | null): LoginIdentity {
  if (!facts || facts.accountStatus !== "active" || facts.locked) throw new LoginAbort("account_not_eligible");
  const decision = decideLoginIdentity(facts, MFA_SATISFIED);
  if (!decision.ok) throw new LoginAbort("account_not_eligible");
  return decision.identity;
}
