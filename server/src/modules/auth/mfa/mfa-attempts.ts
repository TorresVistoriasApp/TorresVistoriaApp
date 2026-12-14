import type { AttemptKeys } from "../login/attempt-keys.ts";
import { lockedUntilMs, type MfaLockoutPolicy } from "./mfa-lockout.ts";
import type { MfaQuery, MfaRepository } from "./mfa-repository.ts";

/**
 * Limites do MFA por FALHAS (P1.5.2.4, revisão complementar): a mesma regra para o login com MFA e para a
 * verificação na sessão.
 *
 * - Conta: só falha de prova conta (código TOTP inválido, TOTP reutilizado, código de recuperação inválido
 *   ou já usado). Prova válida (login, verificação, confirmação do cadastro, recuperação) NUNCA conta.
 * - Com `accountMax` falhas numa janela, a conta fica bloqueada pelo bloqueio progressivo (mfa-lockout.ts):
 *   15 min × 2^(n−1), n = janelas excedidas nas últimas 24 h, teto de 24 h.
 * - IP (só onde há chave de IP): também só falhas; com `ipMax` falhas na janela, o IP é recusado.
 *
 * Exatidão sob concorrência: o chamador confere ANTES da transação (só leitura, recusa barata) e de novo
 * DENTRO dela, depois de travar o fator. Toda prova da mesma conta espera nessa trava, então a segunda
 * conferência e o incremento acontecem em série: nunca passam mais de `accountMax` falhas por janela.
 * A falha é gravada na MESMA transação da trava (e da auditoria `mfa_failed`), que é confirmada sem nenhuma
 * outra alteração: a prova acontece antes de qualquer escrita.
 */

export interface MfaFailureLimits {
  /** Falhas por conta na janela. */
  accountMax: number;
  /** Falhas por IP na janela. */
  ipMax: number;
  windowMs: number;
}

export interface MfaAttemptScopeKeys {
  accountKey: Buffer;
  /** `null` = sem limite por IP nesta operação (login com desafio já resolvido: proteção de NAT). */
  ipKey: Buffer | null;
}

export type MfaLimitRefusal = { scope: "mfa_account" | "mfa_ip"; retryAfterMs: number };

export interface MfaAttemptLogger {
  warn(object: Record<string, unknown>, message: string): void;
}

export interface MfaAttemptGuard {
  keysFor(accountId: string, ip: string | undefined | null): MfaAttemptScopeKeys;
  /** Só leitura: `null` = liberado. */
  check(q: MfaQuery, keys: MfaAttemptScopeKeys): Promise<MfaLimitRefusal | null>;
  /**
   * Grava UMA falha (conta e, se houver, IP) e `mfa_failed`; ao atingir `accountMax` na janela, também o
   * alerta (`MFA_LOCKOUT` no log, sem dados) e `mfa_lockout`. Tudo em `q` (a transação da prova).
   */
  recordFailure(q: MfaQuery, keys: MfaAttemptScopeKeys, audit: { accountId: string; ipHash: Buffer; sessionId: string | null }): Promise<void>;
}

export function createMfaAttemptGuard(options: {
  repository: MfaRepository;
  attemptKeys: AttemptKeys;
  limits: MfaFailureLimits;
  lockout: MfaLockoutPolicy;
  logger?: MfaAttemptLogger | undefined;
}): MfaAttemptGuard {
  const { repository: repo, attemptKeys, limits, lockout, logger } = options;

  return {
    keysFor(accountId, ip) {
      return { accountKey: attemptKeys.mfaAccount(accountId), ipKey: ip === null ? null : attemptKeys.mfaIp(ip) };
    },

    async check(q, keys) {
      const state = await repo.readAttemptState(q, {
        accountKey: keys.accountKey,
        ipKey: keys.ipKey,
        accountMax: limits.accountMax,
        horizonMs: lockout.horizonMs,
        windowMs: limits.windowMs,
      });
      const until = lockedUntilMs({ exceededWindows: state.exceededWindows, lastExceededAtMs: state.lastExceededAtMs, nowMs: state.nowMs }, lockout);
      if (until !== null) return { scope: "mfa_account", retryAfterMs: Math.max(1, Math.ceil(until - state.nowMs)) };
      if (keys.ipKey !== null && state.ipFailures >= limits.ipMax) return { scope: "mfa_ip", retryAfterMs: Math.max(1, state.windowRetryAfterMs) };
      return null;
    },

    async recordFailure(q, keys, audit) {
      const counts = await repo.recordAttemptFailure(q, { accountKey: keys.accountKey, ipKey: keys.ipKey, windowMs: limits.windowMs });
      await repo.recordEvent(q, { accountId: audit.accountId, event: "mfa_failed", ipHash: audit.ipHash, sessionId: audit.sessionId });
      const account = counts.find((count) => count.scope === "mfa_account");
      if (account?.attemptCount === limits.accountMax) {
        // Esta falha excedeu a janela: começa (ou escala) o bloqueio. Alerta uma vez por janela.
        const state = await repo.readAttemptState(q, {
          accountKey: keys.accountKey,
          ipKey: null,
          accountMax: limits.accountMax,
          horizonMs: lockout.horizonMs,
          windowMs: limits.windowMs,
        });
        logger?.warn({ code: "MFA_LOCKOUT", level: state.exceededWindows }, "mfa progressive lockout");
        await repo.recordEvent(q, { accountId: audit.accountId, event: "mfa_lockout", ipHash: audit.ipHash, sessionId: audit.sessionId });
      }
    },
  };
}
