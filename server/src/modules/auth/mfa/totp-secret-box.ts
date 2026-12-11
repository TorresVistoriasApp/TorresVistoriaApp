import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { MfaKeyRing } from "../../../config/env.ts";
import { MfaCryptoError } from "./mfa-crypto-error.ts";

/**
 * Segredo TOTP criptografado em repouso (P1.5.2.1, decisão D4): AES-256-GCM, nonce aleatório de 96 bits
 * por cifragem, etiqueta de 128 bits anexada ao ciphertext.
 *
 * AAD (dado autenticado, não cifrado) = rótulo de domínio + `account_id` + `factor_id` + `key_version`.
 * Consequência: um ciphertext copiado para outra conta, outro fator ou com a versão trocada NÃO decifra
 * (falha a autenticação). O banco guarda ciphertext, nonce e versão; a chave nunca sai do processo.
 *
 * Rotação: cifragem sempre com a versão ATIVA; decifragem com a versão gravada (precisa continuar no
 * conjunto). `needsReencryption` + `reencryptTotpSecret` migram registros antigos (ver docs/backend-mfa.md).
 */

const ALGORITHM = "aes-256-gcm";
const NONCE_BYTES = 12;
const TAG_BYTES = 16;
const AAD_LABEL = "torres:mfa:totp-secret:v1";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export interface TotpSecretContext {
  accountId: string;
  factorId: string;
}

export interface SealedTotpSecret {
  /** ciphertext || etiqueta GCM (16 bytes). */
  ciphertext: Buffer;
  nonce: Buffer;
  keyVersion: number;
}

function contextAad(context: TotpSecretContext, keyVersion: number): Buffer {
  const accountId = typeof context?.accountId === "string" ? context.accountId.toLowerCase() : "";
  const factorId = typeof context?.factorId === "string" ? context.factorId.toLowerCase() : "";
  if (!UUID_PATTERN.test(accountId) || !UUID_PATTERN.test(factorId) || !Number.isInteger(keyVersion) || keyVersion < 1) {
    throw new MfaCryptoError("malformed_input");
  }
  return Buffer.from(`${AAD_LABEL}\0${accountId}\0${factorId}\0${keyVersion}`, "utf8");
}

function keyFor(ring: MfaKeyRing | null, version: number): Buffer {
  if (!ring) throw new MfaCryptoError("keys_unavailable");
  const key = ring.keys.get(version);
  if (!key) throw new MfaCryptoError("unknown_key_version");
  return key.reveal();
}

/** Cifra com a versão ATIVA do conjunto. */
export function sealTotpSecret(secret: Uint8Array, context: TotpSecretContext, ring: MfaKeyRing | null): SealedTotpSecret {
  if (!(secret instanceof Uint8Array) || secret.length < 16 || secret.length > 64) throw new MfaCryptoError("malformed_input");
  const keyVersion = ring ? ring.activeVersion : 0;
  const key = keyFor(ring, keyVersion);
  const aad = contextAad(context, keyVersion);
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(secret), cipher.final(), cipher.getAuthTag()]);
  return { ciphertext, nonce, keyVersion };
}

/** Decifra com a versão GRAVADA. Qualquer divergência → `MfaCryptoError` genérico (falha fechada). */
export function openTotpSecret(sealed: SealedTotpSecret, context: TotpSecretContext, ring: MfaKeyRing | null): Buffer {
  const { ciphertext, nonce, keyVersion } = sealed ?? ({} as SealedTotpSecret);
  if (!Buffer.isBuffer(ciphertext) || !Buffer.isBuffer(nonce) || nonce.length !== NONCE_BYTES || ciphertext.length <= TAG_BYTES) {
    throw new MfaCryptoError("malformed_input");
  }
  const key = keyFor(ring, keyVersion);
  const aad = contextAad(context, keyVersion);
  try {
    const decipher = createDecipheriv(ALGORITHM, key, nonce, { authTagLength: TAG_BYTES });
    decipher.setAAD(aad);
    decipher.setAuthTag(ciphertext.subarray(ciphertext.length - TAG_BYTES));
    return Buffer.concat([decipher.update(ciphertext.subarray(0, ciphertext.length - TAG_BYTES)), decipher.final()]);
  } catch {
    // A mensagem do OpenSSL não sai daqui (nem a original, nem dados).
    throw new MfaCryptoError("authentication_failed");
  }
}

/** O registro foi cifrado com uma versão que não é mais a ativa? */
export function needsReencryption(sealed: Pick<SealedTotpSecret, "keyVersion">, ring: MfaKeyRing): boolean {
  return sealed.keyVersion !== ring.activeVersion;
}

/** Decifra com a versão antiga e cifra de novo com a ativa (nonce novo). */
export function reencryptTotpSecret(sealed: SealedTotpSecret, context: TotpSecretContext, ring: MfaKeyRing): SealedTotpSecret {
  const plain = openTotpSecret(sealed, context, ring);
  try {
    return sealTotpSecret(plain, context, ring);
  } finally {
    plain.fill(0);
  }
}
