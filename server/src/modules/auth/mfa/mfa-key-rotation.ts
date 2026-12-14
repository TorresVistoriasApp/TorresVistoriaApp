import type { MfaKeyRing } from "../../../config/env.ts";
import type { Database } from "../../../infra/database/postgres.ts";
import { MfaCryptoError } from "./mfa-crypto-error.ts";
import { MfaServiceError } from "./mfa-errors.ts";
import { sqlMfaRepository, type MfaRepository } from "./mfa-repository.ts";
import type { MfaLogger } from "./mfa-service.ts";
import { reencryptTotpSecret, type SealedTotpSecret } from "./totp-secret-box.ts";

/**
 * Recifragem dos segredos TOTP na rotação da chave de criptografia (P1.5.2.3; procedimento em
 * docs/backend-mfa.md, "Rotação").
 *
 * ADMINISTRATIVA: `db` precisa ser a conexão do papel de MIGRATIONS (dono da estrutura). O papel de
 * execução da API não tem UPDATE nas colunas do segredo, então a mesma chamada com a conexão da API
 * falha (42501) sem alterar nada.
 *
 * - Cobre fatores de QUALQUER status (pendente, ativo e desativado): só assim a versão antiga da chave
 *   pode ser retirada do conjunto. O gatilho do banco aceita a recifragem em qualquer status, desde que
 *   versão, nonce e ciphertext mudem juntos e nada mais mude.
 * - Mantém o vínculo: mesmo AAD (conta + fator), versão ATIVA e nonce novo (`reencryptTotpSecret`).
 * - Lotes curtos, cada um numa transação, com os fatores travados (`FOR NO KEY UPDATE`): verificações
 *   simultâneas do mesmo fator esperam e leem o segredo já recifrado. Nenhum código de recuperação é
 *   tocado (o HMAC não é "recifrável"; ver o relatório por versão).
 * - Fator que não decifra com o conjunto atual (versão ausente ou dado adulterado) NÃO é alterado: entra
 *   em `failed` (só o id) e fica para análise. Nada é invalidado em silêncio.
 * - Segredo em claro: só dentro de `reencryptTotpSecret`, zerado lá mesmo.
 */

export interface ReencryptionReport {
  readonly activeVersion: number;
  readonly reencrypted: number;
  /** Ids dos fatores que não decifram com o conjunto atual (não alterados). */
  readonly failed: readonly string[];
  /** Fatores por versão de chave DEPOIS da execução (inclui desativados): a versão antiga só sai quando zerar. */
  readonly factorsByKeyVersion: ReadonlyArray<{ readonly keyVersion: number; readonly factors: number }>;
  /** Códigos de recuperação UTILIZÁVEIS por versão da chave HMAC (a versão HMAC antiga só sai quando zerar). */
  readonly usableRecoveryCodesByKeyVersion: ReadonlyArray<{ readonly keyVersion: number; readonly codes: number }>;
}

export interface ReencryptionOptions {
  /** Conexão do papel de MIGRATIONS (nunca a da API). */
  db: Pick<Database, "query" | "transaction">;
  /** Conjunto de chaves de criptografia com a versão NOVA ativa e as antigas ainda presentes. */
  ring: MfaKeyRing | null;
  /** Fatores por transação (1 a 1000; padrão 100). */
  batchSize?: number;
  logger?: MfaLogger;
  /** Substitui o repositório SQL (testes). */
  repository?: MfaRepository;
}

export async function reencryptTotpFactors(options: ReencryptionOptions): Promise<ReencryptionReport> {
  const ring = options.ring;
  if (!ring) throw new MfaServiceError("keys_unavailable");
  const batchSize = options.batchSize ?? 100;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new RangeError("batchSize deve estar entre 1 e 1000.");
  const repo = options.repository ?? sqlMfaRepository;
  const failed: string[] = [];
  let reencrypted = 0;

  for (;;) {
    const batch = await options.db.transaction(async (tx) => {
      const factors = await repo.lockFactorsToReencrypt(tx, { activeVersion: ring.activeVersion, excludeIds: failed, limit: batchSize });
      let updated = 0;
      for (const factor of factors) {
        let sealed: SealedTotpSecret;
        try {
          sealed = reencryptTotpSecret(factor.sealed, { accountId: factor.accountId, factorId: factor.id }, ring);
        } catch (error) {
          if (!(error instanceof MfaCryptoError)) throw error;
          failed.push(factor.id);
          options.logger?.warn(
            { code: "MFA_REENCRYPT_FAILED", reason: error.reason, factorId: factor.id, keyVersion: factor.sealed.keyVersion },
            "mfa factor could not be re-encrypted",
          );
          continue;
        }
        const ok = await repo.updateFactorSecret(tx, {
          factorId: factor.id,
          accountId: factor.accountId,
          previousKeyVersion: factor.sealed.keyVersion,
          sealed,
        });
        // Travado neste lote: se não atualizou, algo fora do esperado mudou a linha. Desfaz o lote inteiro.
        if (!ok) throw new Error("reencryptTotpFactors: fator não atualizado durante a recifragem.");
        updated++;
      }
      return { size: factors.length, updated };
    });
    reencrypted += batch.updated;
    if (batch.size === 0) break;
  }

  const [factorsByKeyVersion, usableRecoveryCodesByKeyVersion] = [
    await repo.countFactorsByKeyVersion(options.db),
    await repo.countUsableRecoveryCodesByKeyVersion(options.db),
  ];
  return Object.freeze({
    activeVersion: ring.activeVersion,
    reencrypted,
    failed: Object.freeze([...failed]),
    factorsByKeyVersion: Object.freeze(factorsByKeyVersion),
    usableRecoveryCodesByKeyVersion: Object.freeze(usableRecoveryCodesByKeyVersion),
  });
}
