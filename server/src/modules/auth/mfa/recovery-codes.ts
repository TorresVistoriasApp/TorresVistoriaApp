import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import type { MfaKeyRing } from "../../../config/env.ts";
import { MfaCryptoError } from "./mfa-crypto-error.ts";

/**
 * Códigos de recuperação do MFA (P1.5.2.1, decisão D7).
 *
 * - 10 códigos por lote; cada um com 12 símbolos do base32 de Crockford (32 símbolos → 5 bits cada =
 *   60 bits), sorteados um a um com `crypto.randomInt` (distribuição uniforme, sem viés de módulo).
 * - Exibidos UMA vez como `XXXX-XXXX-XXXX`. A digitação é tolerante: caixa, espaços e hífens são
 *   ignorados, e O→0, I/L→1 (as trocas que o alfabeto de Crockford já evita).
 * - Guardados só como HMAC-SHA-256 (32 bytes) com chave própria e versionada. HMAC basta (não precisa de
 *   hash lento) porque 60 bits aleatórios não se quebram por dicionário. A mensagem inclui rótulo de
 *   domínio e a conta: o mesmo código em outra conta tem outro hash.
 * - Rotação da chave sem invalidar códigos em silêncio: cada hash é gravado com a SUA versão; na
 *   verificação, `recoveryCodeLookupHashes` produz um candidato por versão do conjunto (a busca no banco
 *   compara versão e hash juntos). Uma versão só sai do conjunto depois que nenhum código dela continua
 *   utilizável (ver docs/backend-mfa.md).
 */

export const RECOVERY_CODE_COUNT = 10;
export const RECOVERY_CODE_SYMBOLS = 12;
/** Base32 de Crockford (sem I, L, O, U). */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const CROCKFORD_SET = new Set(CROCKFORD);
const HMAC_LABEL = "torres:mfa:recovery-code:v1";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Bits de entropia de cada código (12 × log2(32)). */
export const RECOVERY_CODE_ENTROPY_BITS = RECOVERY_CODE_SYMBOLS * 5;

function randomCode(): string {
  let symbols = "";
  for (let index = 0; index < RECOVERY_CODE_SYMBOLS; index++) symbols += CROCKFORD[randomInt(CROCKFORD.length)];
  return symbols;
}

/** Formato de exibição: `XXXX-XXXX-XXXX`. */
export function formatRecoveryCode(normalized: string): string {
  return normalized.match(/.{1,4}/g)!.join("-");
}

/** Um lote novo de 10 códigos distintos, no formato de exibição. */
export function generateRecoveryCodes(): string[] {
  const codes = new Set<string>();
  while (codes.size < RECOVERY_CODE_COUNT) codes.add(randomCode());
  return [...codes].map(formatRecoveryCode);
}

/** Forma canônica (12 símbolos, maiúsculas) ou `null` se a entrada não pode ser um código válido. */
export function normalizeRecoveryCode(input: unknown): string | null {
  if (typeof input !== "string" || input.length > 64) return null;
  const compact = input
    .replace(/[\s-]/g, "")
    .toUpperCase()
    .replace(/O/g, "0")
    .replace(/[IL]/g, "1");
  if (compact.length !== RECOVERY_CODE_SYMBOLS) return null;
  for (const char of compact) if (!CROCKFORD_SET.has(char)) return null;
  return compact;
}

export interface RecoveryCodeHash {
  keyVersion: number;
  /** HMAC-SHA-256, 32 bytes. */
  hash: Buffer;
}

function assertAccount(accountId: string): string {
  const normalized = typeof accountId === "string" ? accountId.toLowerCase() : "";
  if (!UUID_PATTERN.test(normalized)) throw new MfaCryptoError("malformed_input");
  return normalized;
}

function mac(key: Buffer, accountId: string, normalizedCode: string): Buffer {
  return createHmac("sha256", key).update(`${HMAC_LABEL}\0${accountId}\0${normalizedCode}`, "utf8").digest();
}

/** Hash para GRAVAR um código novo (sempre com a versão ATIVA). */
export function hashRecoveryCode(accountId: string, code: string, ring: MfaKeyRing | null): RecoveryCodeHash {
  if (!ring) throw new MfaCryptoError("keys_unavailable");
  const normalized = normalizeRecoveryCode(code);
  if (normalized === null) throw new MfaCryptoError("malformed_input");
  const key = ring.keys.get(ring.activeVersion);
  if (!key) throw new MfaCryptoError("unknown_key_version");
  return { keyVersion: ring.activeVersion, hash: mac(key.reveal(), assertAccount(accountId), normalized) };
}

/**
 * Candidatos para LOCALIZAR um código digitado: um hash por versão do conjunto (a ativa primeiro).
 * Entrada que não pode ser código → lista vazia (o chamador responde como "código inválido", sem distinção).
 */
export function recoveryCodeLookupHashes(accountId: string, input: unknown, ring: MfaKeyRing | null): RecoveryCodeHash[] {
  if (!ring) throw new MfaCryptoError("keys_unavailable");
  const account = assertAccount(accountId);
  const normalized = normalizeRecoveryCode(input);
  if (normalized === null) return [];
  const versions = [ring.activeVersion, ...[...ring.keys.keys()].filter((version) => version !== ring.activeVersion)];
  return versions.map((version) => ({ keyVersion: version, hash: mac(ring.keys.get(version)!.reveal(), account, normalized) }));
}

/**
 * Confere um código digitado contra UM hash gravado (versão + hash), em tempo constante. Versão gravada
 * fora do conjunto → `false` (o código deixou de ser utilizável: rotação concluída cedo demais).
 */
export function recoveryCodeMatches(stored: RecoveryCodeHash, accountId: string, input: unknown, ring: MfaKeyRing | null): boolean {
  if (!ring) throw new MfaCryptoError("keys_unavailable");
  const account = assertAccount(accountId);
  const key = ring.keys.get(stored.keyVersion);
  const normalized = normalizeRecoveryCode(input);
  if (!key || normalized === null || !Buffer.isBuffer(stored.hash) || stored.hash.length !== 32) return false;
  return timingSafeEqual(mac(key.reveal(), account, normalized), stored.hash);
}
