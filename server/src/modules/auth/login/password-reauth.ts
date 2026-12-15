import type { LoginConfig } from "../../../config/env.ts";
import type { PasswordHasher } from "../password/password-hasher.ts";
import type { AttemptKeys } from "./attempt-keys.ts";
import { countLoginAttempts, findReauthAccount, type LoginDb } from "./login-repository.ts";

/**
 * Reautenticação com a senha atual (P1.5.2.5.3): exigida para gerenciar as próprias sessões numa conta SEM
 * MFA ativo (com MFA, vale a elevação N4).
 *
 * - Conta: da sessão validada (nunca do cliente).
 * - Limites: os MESMOS do login (`login_email` pela conta, `login_ip` pelo IP), contados ANTES da verificação:
 *   a reautenticação consome o mesmo orçamento e não abre um segundo caminho de adivinhação.
 * - Uma verificação Argon2id; hash ausente, legado ou malformado = falha (nunca sucesso).
 * - Sem rehash e sem auditoria de login (não é login); o motivo vai só para o log do chamador.
 * - Nada aqui loga ou devolve senha, hash ou e-mail.
 */

export type PasswordReauthResult =
  | { ok: true }
  | { ok: false; kind: "invalid"; reason: "account_not_found" | "account_inactive" | "unusable_password_hash" | "password_mismatch" }
  | { ok: false; kind: "rate_limited"; scope: "login_email" | "login_ip"; retryAfterMs: number }
  | { ok: false; kind: "unavailable" };

export interface PasswordReauthenticator {
  verify(input: { accountId: string; password: string; ip: string | undefined }): Promise<PasswordReauthResult>;
}

export function createPasswordReauthenticator(options: {
  db: LoginDb;
  hasher: PasswordHasher;
  keys: AttemptKeys;
  limits: Pick<LoginConfig, "emailMax" | "ipMax" | "windowMs">;
}): PasswordReauthenticator {
  const { db, hasher, keys, limits } = options;
  return {
    async verify(input) {
      if (typeof input?.password !== "string") throw new TypeError("verify exige a senha.");
      const facts = await findReauthAccount(db, input.accountId);
      if (!facts) return { ok: false, kind: "invalid", reason: "account_not_found" };

      const counts = await countLoginAttempts(db, {
        emailKey: keys.loginEmail(facts.email),
        ipKey: keys.loginIp(input.ip),
        windowMs: limits.windowMs,
      });
      const exceeded = counts.filter((count) => count.attemptCount > (count.scope === "login_email" ? limits.emailMax : limits.ipMax));
      if (exceeded.length > 0) {
        const worst = exceeded.reduce((a, b) => (b.retryAfterMs > a.retryAfterMs ? b : a));
        return { ok: false, kind: "rate_limited", scope: worst.scope, retryAfterMs: worst.retryAfterMs };
      }

      if (facts.accountStatus !== "active" || facts.locked) return { ok: false, kind: "invalid", reason: "account_inactive" };
      const usable =
        facts.passwordAlgorithm === "argon2id" && facts.passwordHash !== null && hasher.identifyAlgorithm(facts.passwordHash) === "argon2id";
      if (!usable) return { ok: false, kind: "invalid", reason: "unusable_password_hash" };
      const verification = await hasher.verify(input.password, { hash: facts.passwordHash, algorithm: "argon2id" });
      if (verification.ok) return { ok: true };
      if (verification.reason === "overloaded") return { ok: false, kind: "unavailable" };
      return { ok: false, kind: "invalid", reason: "password_mismatch" };
    },
  };
}
