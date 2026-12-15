import type { MfaConfig } from "../../../config/env.ts";
import { DatabaseQueryError, type Database } from "../../../infra/database/postgres.ts";
import type { AttemptKeys } from "../login/attempt-keys.ts";
import { insertMfaElevation, MFA_ELEVATION_TTL_MS, type MfaElevationProof } from "../session/session-elevation-repository.ts";
import type { SessionPrincipal } from "../session/session-service.ts";
import { createMfaAttemptGuard } from "./mfa-attempts.ts";
import { MfaServiceError } from "./mfa-errors.ts";
import { MFA_LOCKOUT_POLICY, type MfaLockoutPolicy } from "./mfa-lockout.ts";
import { sqlMfaRepository, type MfaRepository } from "./mfa-repository.ts";
import { MFA_ATTEMPT_LIMITS, type MfaAttemptLimits, type MfaLogger } from "./mfa-service.ts";
import { createMfaVerifier } from "./mfa-verification.ts";

/**
 * Elevação MFA posterior ao login (P1.5.2.5.3, bloco B): a sessão ATUAL ganha 10 min de MFA recente (N4)
 * com um código TOTP novo ou um código de recuperação.
 *
 * Conta e sessão: SEMPRE da sessão validada pelo plugin (`requireSession`); nada vem do cliente além do código.
 *
 * Uma transação, na ordem global de travas (fator → códigos → sessão → elevação):
 * 1. fora da transação, só leitura: limite de falhas (conta e IP, mfa-attempts.ts) → `rate_limited`;
 * 2. trava o fator ATIVO da conta (sem ele: `factor_unavailable`);
 * 3. limite de novo, agora em série com toda prova da conta (exato sob concorrência);
 * 4. prova: TOTP (passo > último aceito, gravado no fator: reuso bloqueado) ou código de recuperação consumido
 *    (UPDATE atômico: um código, um uso);
 * 5. INSERT da elevação com a prova. O banco reconfere tudo NA ESCRITA (não confia na verificação acima): a
 *    guarda trava a sessão FOR SHARE e exige sessão ativa da mesma conta e fator ativo; o gatilho de prova
 *    exige o passo/código gravados há no máximo 30 s; o UNIQUE impede reaproveitar passo ou código;
 * 6. auditoria `mfa_elevated` (e `mfa_recovery_used` para código de recuperação).
 * Prova inválida/reutilizada: só a falha (conta e IP) e `mfa_failed` são confirmadas. Sessão revogada ou
 * expirada no meio: rollback de tudo (o código de recuperação NÃO é gasto).
 *
 * Respostas: `invalid` (genérico), `rate_limited`, `session_inactive` ou `unavailable`; o motivo só no log.
 * Nada aqui loga ou devolve código, segredo, token ou hash.
 */

export type MfaElevationProofInput = { type: "totp"; code: string } | { type: "recovery_code"; code: string };

export type MfaElevationInvalidReason = "invalid_code" | "code_already_used" | "factor_unavailable";

export type MfaElevationResult =
  | { ok: true; expiresAt: Date; method: "totp" | "recovery_code"; recoveryCodesRemaining: number | null }
  | { ok: false; kind: "invalid"; reason: MfaElevationInvalidReason }
  | { ok: false; kind: "rate_limited"; scope: "mfa_account" | "mfa_ip"; retryAfterMs: number }
  /** A sessão deixou de ser ativa (revogada, expirada, conta inativa) durante a operação: nada foi gravado. */
  | { ok: false; kind: "session_inactive" }
  | { ok: false; kind: "unavailable"; reason: "keys_unavailable" | "integrity_failure" };

export interface MfaElevationService {
  elevate(session: SessionPrincipal, input: { proof: MfaElevationProofInput; ip: string | undefined }): Promise<MfaElevationResult>;
}

export interface MfaElevationServiceOptions {
  db: Pick<Database, "query" | "transaction">;
  keys: MfaConfig;
  attemptKeys: AttemptKeys;
  limits?: MfaAttemptLimits;
  lockout?: MfaLockoutPolicy;
  logger?: MfaLogger;
  /** Substitui o repositório de fatores (testes). */
  repository?: MfaRepository;
}

/** Fim da transação sem elevação: rollback (nada gravado). */
class ElevationAbort extends Error {
  readonly result: MfaElevationResult;

  constructor(result: MfaElevationResult) {
    super(result.ok ? "ok" : result.kind);
    this.result = result;
  }
}

const isCodeFailure = (error: unknown): error is MfaServiceError =>
  error instanceof MfaServiceError && (error.reason === "invalid_code" || error.reason === "code_already_used");

export function createMfaElevationService(options: MfaElevationServiceOptions): MfaElevationService {
  const { db, attemptKeys, logger } = options;
  if (!db || typeof db.transaction !== "function" || typeof db.query !== "function") throw new TypeError("createMfaElevationService exige db.");
  if (!attemptKeys) throw new TypeError("createMfaElevationService exige attemptKeys.");
  const repo = options.repository ?? sqlMfaRepository;
  const verifier = createMfaVerifier({ keys: options.keys, repository: repo, logger });
  const guard = createMfaAttemptGuard({
    repository: repo,
    attemptKeys,
    limits: options.limits ?? MFA_ATTEMPT_LIMITS,
    lockout: options.lockout ?? MFA_LOCKOUT_POLICY,
    logger,
  });

  return {
    async elevate(session, input) {
      const proof = input?.proof;
      if (proof?.type !== "totp" && proof?.type !== "recovery_code") throw new TypeError("elevate exige um código TOTP ou de recuperação.");
      const { accountId, sessionId } = session;
      const ipHash = attemptKeys.auditIp(input.ip);
      try {
        // Chaves antes de tudo: sem elas, nada é lido nem contado.
        if (proof.type === "totp") verifier.encryptionRing();
        else verifier.hmacRing();

        const keys = guard.keysFor(accountId, input.ip);
        const before = await guard.check(db, keys);
        if (before) {
          logger?.warn({ code: "MFA_RATE_LIMITED", scope: before.scope }, "mfa elevation rate limited");
          return { ok: false, kind: "rate_limited", scope: before.scope, retryAfterMs: before.retryAfterMs };
        }

        return await db.transaction(async (tx): Promise<MfaElevationResult> => {
          // 2. fator (trava; reuso de passo e consumo de código em série por conta)
          const factor = await verifier.lockActiveFactor(tx, accountId);
          // 3. limite em série
          const limited = await guard.check(tx, keys);
          if (limited) return { ok: false, kind: "rate_limited", scope: limited.scope, retryAfterMs: limited.retryAfterMs };
          // 4. prova (antes de qualquer escrita além dela)
          let elevationProof: MfaElevationProof;
          try {
            if (proof.type === "totp") {
              const nowMs = await repo.databaseNowMs(tx);
              const step = verifier.acceptTotp(factor, proof.code, nowMs);
              await verifier.recordTotpUse(tx, factor, step);
              elevationProof = { source: "totp", factorId: factor.id, totpStep: step };
            } else {
              const recoveryCodeId = await verifier.consumeRecoveryCode(tx, factor, proof.code);
              elevationProof = { source: "recovery_code", factorId: factor.id, recoveryCodeId };
            }
          } catch (error) {
            if (!isCodeFailure(error)) throw error;
            // Só a falha (conta + IP) e `mfa_failed` são confirmadas: nada mais mudou nesta transação.
            await guard.recordFailure(tx, keys, { accountId, ipHash, sessionId });
            return { ok: false, kind: "invalid", reason: error.reason as MfaElevationInvalidReason };
          }
          // 5. elevação: o banco reconfere sessão ativa (FOR SHARE), conta, fator e recência da prova.
          const elevation = await insertMfaElevation(tx, { sessionId, accountId, proof: elevationProof, ttlMs: MFA_ELEVATION_TTL_MS }).catch(
            (error: unknown) => {
              // 23514: sessão revogada/expirada ou conta inativa no meio do caminho (rollback: o código não é gasto).
              if (error instanceof DatabaseQueryError && error.code === "PG_23514") throw new ElevationAbort({ ok: false, kind: "session_inactive" });
              // 23505: a mesma prova já gerou elevação (não acontece com o fator travado; defesa).
              if (error instanceof DatabaseQueryError && error.code === "PG_23505") {
                throw new ElevationAbort({ ok: false, kind: "invalid", reason: "code_already_used" });
              }
              throw error;
            },
          );
          // 6. auditoria (só identificadores)
          let recoveryCodesRemaining: number | null = null;
          if (proof.type === "recovery_code") {
            recoveryCodesRemaining = await repo.countUsableRecoveryCodes(tx, { accountId, factorId: factor.id });
            await repo.recordEvent(tx, { accountId, event: "mfa_recovery_used", ipHash, sessionId });
          }
          await repo.recordEvent(tx, { accountId, event: "mfa_elevated", ipHash, sessionId });
          return { ok: true, expiresAt: elevation.expiresAt, method: proof.type, recoveryCodesRemaining };
        });
      } catch (error) {
        if (error instanceof ElevationAbort) return error.result;
        if (error instanceof MfaServiceError) {
          if (error.reason === "keys_unavailable" || error.reason === "integrity_failure") return { ok: false, kind: "unavailable", reason: error.reason };
          // Sem fator ativo (nunca cadastrado, pendente, desativado): mesma resposta genérica.
          return { ok: false, kind: "invalid", reason: "factor_unavailable" };
        }
        throw error;
      }
    },
  };
}
