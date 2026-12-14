/**
 * Bloqueio progressivo do MFA (P1.5.2.4). Função pura: a fonte é o histórico de janelas de
 * `iam.auth_attempts` (escopo `mfa_account`), lido e gravado por mfa-attempts.ts.
 *
 * Regra: cada janela de 15 min em que a conta chegou a 5 FALHAS de prova (código inválido ou reutilizado;
 * prova válida nunca conta) nas últimas 24 h conta um nível. Bloqueio = 15 min × 2^(nível − 1), com teto de
 * 24 h, a partir da última falha numa janela excedida: 15 min, 30 min, 1 h, 2 h, 4 h, 8 h, 16 h, 24 h.
 * Nunca permanente: janelas mais antigas que 24 h deixam de contar sozinhas.
 *
 * Por que não pune terceiros: só conta falha de quem resolveu um desafio (login: depois da senha certa) ou
 * tem uma sessão válida; e o bloqueio é conferido antes de verificar, então insistir durante ele não o
 * agrava.
 */

export interface MfaLockoutPolicy {
  /** Primeiro bloqueio (= janela do limite). */
  baseMs: number;
  /** Teto de qualquer bloqueio. */
  maxMs: number;
  /** Janelas excedidas mais antigas que isso não contam. */
  horizonMs: number;
}

export const MFA_LOCKOUT_POLICY: Readonly<MfaLockoutPolicy> = Object.freeze({
  baseMs: 15 * 60_000,
  maxMs: 24 * 60 * 60_000,
  horizonMs: 24 * 60 * 60_000,
});

/** Duração do bloqueio para `exceededWindows` janelas excedidas (0 = sem bloqueio). */
export function lockoutDurationMs(exceededWindows: number, policy: MfaLockoutPolicy = MFA_LOCKOUT_POLICY): number {
  if (!Number.isSafeInteger(exceededWindows) || exceededWindows <= 0) return 0;
  // 2^(n−1) sem estourar: a partir de ~2^31 o teto já foi atingido de qualquer forma.
  const factor = 2 ** Math.min(exceededWindows - 1, 31);
  return Math.min(policy.baseMs * factor, policy.maxMs);
}

/** Até quando a conta está bloqueada (ms desde a época), ou `null` se não está. */
export function lockedUntilMs(
  state: { exceededWindows: number; lastExceededAtMs: number | null; nowMs: number },
  policy: MfaLockoutPolicy = MFA_LOCKOUT_POLICY,
): number | null {
  if (state.lastExceededAtMs === null) return null;
  const duration = lockoutDurationMs(state.exceededWindows, policy);
  if (duration === 0) return null;
  const until = state.lastExceededAtMs + duration;
  return until > state.nowMs ? until : null;
}
