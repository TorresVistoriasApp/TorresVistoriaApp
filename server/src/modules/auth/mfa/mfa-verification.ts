import type { MfaConfig, MfaKeyRing } from "../../../config/env.ts";
import { MfaCryptoError } from "./mfa-crypto-error.ts";
import { MfaServiceError } from "./mfa-errors.ts";
import type { MfaFactorRecord, MfaQuery, MfaRepository } from "./mfa-repository.ts";
import { recoveryCodeLookupHashes } from "./recovery-codes.ts";
import { verifyTotp } from "./totp.ts";
import { openTotpSecret, sealTotpSecret, type SealedTotpSecret } from "./totp-secret-box.ts";

/**
 * Verificação de fator compartilhada (P1.5.2.3; extraída na P1.5.2.4 para o login com MFA usar EXATAMENTE
 * a mesma lógica do serviço de MFA): abrir o segredo, conferir o TOTP com bloqueio de reuso, gravar o passo
 * e consumir um código de recuperação.
 *
 * Regras (as mesmas de mfa-service.ts):
 * - a conta vem SEMPRE de um contexto confiável do chamador (sujeito da sessão validada ou desafio de login
 *   resolvido no banco); nada aqui aceita conta ou fator do cliente;
 * - o fator é travado pelo chamador ANTES dos códigos (ordem global de travas);
 * - TOTP em tempo constante, relógio do banco; segredo em claro zerado ao fim; HMAC dos códigos zerado;
 * - falhas criptográficas viram motivo fechado (o log recebe só o código do motivo, nunca dados).
 */

/** Tamanho máximo aceito para um código digitado (acima disso é inválido sem processar). */
const MAX_CODE_INPUT_LENGTH = 64;

export interface MfaVerifierLogger {
  warn(object: Record<string, unknown>, message: string): void;
}

/** Código TOTP digitado: espaços são ignorados (colar com espaço é comum); o resto é do `verifyTotp`. */
export function normalizeTotpInput(code: unknown): string {
  if (typeof code !== "string" || code.length > MAX_CODE_INPUT_LENGTH) return "";
  return code.replace(/\s+/g, "");
}

export interface MfaVerifier {
  encryptionRing(): MfaKeyRing;
  hmacRing(): MfaKeyRing;
  sealSecret(secret: Buffer, accountId: string, factorId: string): SealedTotpSecret;
  /** Confere o TOTP no instante `nowMs` (relógio do banco). Devolve o passo aceito; lança invalid_code/code_already_used. */
  acceptTotp(factor: MfaFactorRecord, code: unknown, nowMs: number): number;
  /** Grava o passo aceito (o fator precisa estar travado). */
  recordTotpUse(tx: MfaQuery, factor: MfaFactorRecord, step: number): Promise<void>;
  /** Consome um código de recuperação do fator JÁ travado (ordem: fator → códigos). */
  /** Consome UM código de recuperação do fator; devolve o id do código consumido. */
  consumeRecoveryCode(tx: MfaQuery, factor: MfaFactorRecord, code: unknown): Promise<string>;
  /** Trava o fator ATIVO da conta; sem ele, lança o motivo mais preciso. */
  lockActiveFactor(tx: MfaQuery, accountId: string): Promise<MfaFactorRecord>;
  /** Sem fator ativo: o motivo mais preciso (pendente, pendente expirado, desativado, nenhum). */
  noActiveFactorFailure(q: MfaQuery, accountId: string): Promise<MfaServiceError>;
}

export function createMfaVerifier(options: { keys: MfaConfig; repository: MfaRepository; logger?: MfaVerifierLogger | undefined }): MfaVerifier {
  const { repository: repo, logger } = options;
  const fail = (reason: ConstructorParameters<typeof MfaServiceError>[0]) => new MfaServiceError(reason);

  function encryptionRing(): MfaKeyRing {
    const ring = options.keys?.encryptionKeys;
    if (!ring) throw fail("keys_unavailable");
    return ring;
  }

  function hmacRing(): MfaKeyRing {
    const ring = options.keys?.recoveryHmacKeys;
    if (!ring) throw fail("keys_unavailable");
    return ring;
  }

  /** Falha criptográfica → motivo fechado (o detalhe vai só para o log, sem dados sensíveis). */
  function cryptoFailure(error: MfaCryptoError, context: { operation: string; factorId: string; keyVersion?: number }): MfaServiceError {
    logger?.warn(
      { code: "MFA_CRYPTO_FAILURE", reason: error.reason, operation: context.operation, factorId: context.factorId, keyVersion: context.keyVersion ?? null },
      "mfa secret protection failed",
    );
    return fail(error.reason === "keys_unavailable" ? "keys_unavailable" : "integrity_failure");
  }

  function openSecret(factor: MfaFactorRecord): Buffer {
    try {
      return openTotpSecret(factor.sealed, { accountId: factor.accountId, factorId: factor.id }, encryptionRing());
    } catch (error) {
      if (error instanceof MfaCryptoError) {
        throw cryptoFailure(error, { operation: "open", factorId: factor.id, keyVersion: factor.sealed.keyVersion });
      }
      throw error;
    }
  }

  async function noActiveFactorFailure(q: MfaQuery, accountId: string): Promise<MfaServiceError> {
    const inactive = await repo.describeInactiveFactors(q, accountId);
    if (inactive.hasPending) return fail(inactive.pendingExpired ? "enrollment_expired" : "enrollment_pending");
    return fail(inactive.hasDisabled ? "factor_disabled" : "not_enrolled");
  }

  return {
    encryptionRing,
    hmacRing,

    sealSecret(secret, accountId, factorId) {
      try {
        return sealTotpSecret(secret, { accountId, factorId }, encryptionRing());
      } catch (error) {
        if (error instanceof MfaCryptoError) throw cryptoFailure(error, { operation: "seal", factorId });
        throw error;
      }
    },

    acceptTotp(factor, code, nowMs) {
      const text = normalizeTotpInput(code);
      const secret = openSecret(factor);
      try {
        const result = verifyTotp(secret, text, { nowMs, lastUsedStep: factor.lastUsedStep });
        if (result.ok) return result.step;
        // Só para o motivo interno (a resposta externa é a mesma): o código confere com um passo já aceito?
        if (factor.lastUsedStep !== null && verifyTotp(secret, text, { nowMs, lastUsedStep: null }).ok) throw fail("code_already_used");
        throw fail("invalid_code");
      } finally {
        secret.fill(0);
      }
    },

    async recordTotpUse(tx, factor, step) {
      // Com o fator travado, a condição `last_used_step < passo` é a última palavra (o gatilho repete a regra).
      if (!(await repo.recordTotpStep(tx, { factorId: factor.id, accountId: factor.accountId, step }))) throw fail("code_already_used");
    },

    async consumeRecoveryCode(tx, factor, code) {
      const lookups = recoveryCodeLookupHashes(factor.accountId, code, hmacRing());
      if (lookups.length === 0) throw fail("invalid_code");
      try {
        const outcome = await repo.consumeRecoveryCode(tx, { accountId: factor.accountId, factorId: factor.id, lookups });
        if (outcome.status === "already_used") throw fail("code_already_used");
        if (outcome.status !== "consumed") throw fail("invalid_code");
        return outcome.codeId;
      } finally {
        for (const lookup of lookups) lookup.hash.fill(0);
      }
    },

    async lockActiveFactor(tx, accountId) {
      const factor = await repo.lockFactor(tx, accountId, "active");
      if (factor) return factor;
      throw await noActiveFactorFailure(tx, accountId);
    },

    noActiveFactorFailure,
  };
}
