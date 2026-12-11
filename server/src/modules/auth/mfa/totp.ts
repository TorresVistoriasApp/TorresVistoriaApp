import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { encodeBase32 } from "./base32.ts";

/**
 * TOTP (RFC 6238) sobre HOTP (RFC 4226), só com `node:crypto` (P1.5.2.1, decisão D6).
 *
 * Parâmetros FIXOS do produto: HMAC-SHA-1, 6 dígitos, período de 30 s, tolerância de ±1 passo. São os
 * parâmetros que Google Authenticator, Microsoft Authenticator e Authy aceitam sem exceção (vários
 * ignoram `algorithm`/`digits`/`period` diferentes na URI). Funções de mais baixo nível aceitam outros
 * valores só para reproduzir os vetores oficiais das RFCs nos testes.
 *
 * Reuso: `verifyTotp` recebe o último passo já aceito (`lastUsedStep`) e só aceita passos MAIORES. A
 * gravação atômica desse passo (UPDATE … WHERE last_used_step < $passo) fica com o repositório
 * (P1.5.2.3): é ela que impede duas requisições concorrentes de usarem o mesmo código.
 *
 * Nada aqui loga, e nenhum erro repete segredo ou código.
 */

export const TOTP_PARAMS = Object.freeze({
  algorithm: "SHA1",
  digits: 6,
  periodSeconds: 30,
  /** Passos aceitos antes e depois do atual (±1 = até ~30 s de desvio de relógio). */
  window: 1,
  /** 160 bits: o tamanho recomendado pela RFC 4226 (seção 4, R6) para HMAC-SHA-1. */
  secretBytes: 20,
} as const);

/** Segredo novo, 160 bits de `crypto.randomBytes`. */
export function generateTotpSecret(): Buffer {
  return randomBytes(TOTP_PARAMS.secretBytes);
}

function assertSecret(secret: Uint8Array): void {
  // 128 bits é o mínimo da RFC 4226; acima de 64 bytes não há uso legítimo.
  if (!(secret instanceof Uint8Array) || secret.length < 16 || secret.length > 64) {
    throw new RangeError("Segredo TOTP com tamanho inválido.");
  }
}

/** HOTP (RFC 4226): HMAC → truncamento dinâmico → `digits` dígitos com zeros à esquerda. */
export function hotp(secret: Uint8Array, counter: bigint | number, options: { digits?: number; algorithm?: "sha1" | "sha256" | "sha512" } = {}): string {
  assertSecret(secret);
  const digits = options.digits ?? TOTP_PARAMS.digits;
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new RangeError("Quantidade de dígitos inválida.");
  const value = BigInt(counter);
  if (value < 0n || value > 0xffff_ffff_ffff_ffffn) throw new RangeError("Contador HOTP fora da faixa.");

  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(value);
  const mac = createHmac(options.algorithm ?? "sha1", secret).update(message).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const binary =
    ((mac[offset]! & 0x7f) << 24) | ((mac[offset + 1]! & 0xff) << 16) | ((mac[offset + 2]! & 0xff) << 8) | (mac[offset + 3]! & 0xff);
  return String(binary % 10 ** digits).padStart(digits, "0");
}

/** Passo de tempo (T) da RFC 6238 para o instante em milissegundos. */
export function totpStep(nowMs: number, periodSeconds: number = TOTP_PARAMS.periodSeconds): number {
  if (!Number.isFinite(nowMs) || nowMs < 0) throw new RangeError("Instante inválido.");
  return Math.floor(nowMs / 1000 / periodSeconds);
}

/** Código TOTP no instante (parâmetros do produto, salvo nos testes das RFCs). */
export function totpAt(
  secret: Uint8Array,
  nowMs: number,
  options: { digits?: number; periodSeconds?: number; algorithm?: "sha1" | "sha256" | "sha512" } = {},
): string {
  return hotp(secret, totpStep(nowMs, options.periodSeconds), options);
}

export type TotpVerification = { ok: true; step: number } | { ok: false };

const CODE_PATTERN = /^[0-9]{6}$/;

/**
 * Confere um código com os parâmetros FIXOS do produto. Aceita os passos atual-1, atual e atual+1 que
 * sejam maiores que `lastUsedStep`. Calcula SEMPRE os três candidatos e compara todos em tempo
 * constante (sem saída antecipada). Formato inválido → `{ ok: false }`, sem distinção para o chamador.
 */
export function verifyTotp(
  secret: Uint8Array,
  code: string,
  options: { nowMs: number; lastUsedStep?: number | null },
): TotpVerification {
  assertSecret(secret);
  const current = totpStep(options.nowMs);
  const lastUsed = options.lastUsedStep ?? null;
  if (lastUsed !== null && (!Number.isSafeInteger(lastUsed) || lastUsed < 0)) throw new RangeError("Último passo inválido.");

  const wellFormed = typeof code === "string" && CODE_PATTERN.test(code);
  const received = Buffer.from(wellFormed ? code : "000000", "ascii");
  let matchedStep: number | null = null;
  for (let delta = -TOTP_PARAMS.window; delta <= TOTP_PARAMS.window; delta++) {
    const step = current + delta;
    // Passo negativo (só perto da época) não existe: calcula um valor qualquer para manter o custo e o recusa.
    const expected = Buffer.from(hotp(secret, Math.max(step, 0)), "ascii");
    const equal = timingSafeEqual(expected, received);
    const allowed = step >= 0 && (lastUsed === null || step > lastUsed);
    // Em caso (improvável) de dois passos válidos, fica o maior: avança o marcador de reuso ao máximo.
    if (equal && allowed && wellFormed) matchedStep = step;
  }
  return matchedStep === null ? { ok: false } : { ok: true, step: matchedStep };
}

/**
 * URI `otpauth://totp/...` (formato Key Uri do Google Authenticator) para o QR Code e a configuração
 * manual. Contém o SEGREDO: só pode ir na resposta do cadastro, uma vez, nunca em log.
 */
export function buildOtpauthUri(input: { issuer: string; accountName: string; secret: Uint8Array }): string {
  assertSecret(input.secret);
  const issuer = input.issuer.trim();
  const accountName = input.accountName.trim();
  if (!issuer || issuer.length > 64 || !accountName || accountName.length > 320) {
    throw new RangeError("Emissor ou nome da conta inválido para a URI TOTP.");
  }
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(accountName)}`;
  const params = new URLSearchParams({
    secret: encodeBase32(input.secret, { padding: false }),
    issuer,
    algorithm: TOTP_PARAMS.algorithm,
    digits: String(TOTP_PARAMS.digits),
    period: String(TOTP_PARAMS.periodSeconds),
  });
  return `otpauth://totp/${label}?${params.toString()}`;
}
