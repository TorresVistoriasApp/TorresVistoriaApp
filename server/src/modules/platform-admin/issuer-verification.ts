import type { IssuerVerificationConfig } from "../../config/env.ts";
import { createAttemptKeys } from "../auth/login/attempt-keys.ts";
import { createCredentialChecker } from "../auth/login/credential-check.ts";
import { countLoginAttempts, findLoginAccount, recordLoginFailed } from "../auth/login/login-repository.ts";
import { createMfaAttemptGuard } from "../auth/mfa/mfa-attempts.ts";
import { MfaServiceError } from "../auth/mfa/mfa-errors.ts";
import { MFA_LOCKOUT_POLICY } from "../auth/mfa/mfa-lockout.ts";
import { sqlMfaRepository, type MfaQuery } from "../auth/mfa/mfa-repository.ts";
import { MFA_ATTEMPT_LIMITS } from "../auth/mfa/mfa-service.ts";
import { createMfaVerifier } from "../auth/mfa/mfa-verification.ts";
import type { PasswordHasher } from "../auth/password/password-hasher.ts";
import { AdminRefusedError } from "./admin-errors.ts";

/**
 * Conferência de quem autoriza uma operação administrativa (`--issued-by`). O e-mail só diz QUEM precisa se autenticar;
 * a prova é a senha e um código TOTP novo, digitados na hora por essa pessoa.
 *
 * - Mesmos contadores e bloqueios do login e do MFA da API: o terminal não abre outra via de adivinhação;
 * - a senha é conferida antes da transação; o TOTP, DENTRO dela, e o passo é consumido ali. O banco só aceita a operação
 *   se o passo do emissor tiver sido consumido na mesma transação (iam.admin_operations_guard);
 * - código de recuperação não serve: é a mesma regra das operações sensíveis da API (N5).
 */

/** Os padrões de AUTH_LOGIN_EMAIL_MAX e AUTH_LOGIN_WINDOW_MS. O limite por IP não se aplica a um terminal. */
export const ISSUER_PASSWORD_LIMITS = Object.freeze({ emailMax: 10, windowMs: 15 * 60_000 });

const INVALID_PROOF = "a senha ou o código de quem autoriza não confere";
const RATE_LIMITED = "muitas tentativas erradas para quem autoriza; aguarde e tente de novo";
export const ISSUER_NOT_AUTHORIZED = "--issued-by precisa ser um administrador ativo da plataforma, com MFA ativo, diferente da conta autorizada";
const refusal = (message: string, code: string) => new AdminRefusedError(`${message}. Nenhuma alteração foi feita.`, code);

export interface IssuerVerifier {
  /** Senha e papel. Devolve a conta; lança `AdminRefusedError`. */
  checkPassword(db: MfaQuery, email: string, password: string): Promise<string>;
  /**
   * TOTP, primeira escrita da transação. Devolve a recusa em vez de lançar: a tentativa errada precisa ser CONFIRMADA
   * (contador e auditoria), sem mais nada na transação.
   */
  proveMfa(tx: MfaQuery, accountId: string, code: string): Promise<AdminRefusedError | null>;
}

export function createIssuerVerifier(config: IssuerVerificationConfig, hasher: PasswordHasher): IssuerVerifier {
  const attemptKeys = createAttemptKeys(config.attemptHmacKey);
  const credentials = createCredentialChecker(hasher);
  const repo = sqlMfaRepository;
  const verifier = createMfaVerifier({ keys: { encryptionKeys: config.encryptionKeys, recoveryHmacKeys: null }, repository: repo });
  const guard = createMfaAttemptGuard({ repository: repo, attemptKeys, limits: MFA_ATTEMPT_LIMITS, lockout: MFA_LOCKOUT_POLICY });
  const ipHash = attemptKeys.auditIp(undefined);

  return {
    async checkPassword(db, email, password) {
      const counts = await countLoginAttempts(db, { emailKey: attemptKeys.loginEmail(email), ipKey: attemptKeys.loginIp(undefined), windowMs: ISSUER_PASSWORD_LIMITS.windowMs });
      if (counts.some((count) => count.scope === "login_email" && count.attemptCount > ISSUER_PASSWORD_LIMITS.emailMax)) {
        throw refusal(RATE_LIMITED, "issuer_rate_limited");
      }
      const facts = await findLoginAccount(db, email, { superAdminRequiresMfa: true });
      if ((await credentials.check(facts, password)) !== "ok" || !facts) {
        await recordLoginFailed(db, { accountId: facts?.accountId ?? null, ipHash });
        throw refusal(INVALID_PROOF, "issuer_proof_invalid");
      }
      // Só depois da senha certa: antes, a resposta diria quem é administrador.
      if (facts.accountStatus !== "active" || facts.locked || facts.platformAdminStatus !== "active" || !facts.mfaActive) {
        throw refusal(ISSUER_NOT_AUTHORIZED, "issuer_not_authorized");
      }
      return facts.accountId;
    },

    async proveMfa(tx, accountId, code) {
      try {
        const factor = await verifier.lockActiveFactor(tx, accountId);
        const keys = guard.keysFor(accountId, null);
        if (await guard.check(tx, keys)) return refusal(RATE_LIMITED, "issuer_rate_limited");
        try {
          const step = verifier.acceptTotp(factor, code, await repo.databaseNowMs(tx));
          await verifier.recordTotpUse(tx, factor, step);
        } catch (error) {
          if (!(error instanceof MfaServiceError) || (error.reason !== "invalid_code" && error.reason !== "code_already_used")) throw error;
          await guard.recordFailure(tx, keys, { accountId, ipHash, sessionId: null });
          return refusal(INVALID_PROOF, "issuer_proof_invalid");
        }
        await repo.recordEvent(tx, { accountId, event: "mfa_verified", ipHash, sessionId: null });
        return null;
      } catch (error) {
        if (!(error instanceof MfaServiceError)) throw error;
        return error.reason === "keys_unavailable" || error.reason === "integrity_failure"
          ? refusal("as chaves de MFA informadas não abrem o segredo de quem autoriza; use as mesmas da API", "issuer_keys_mismatch")
          : refusal(ISSUER_NOT_AUTHORIZED, "issuer_not_authorized");
      }
    },
  };
}
