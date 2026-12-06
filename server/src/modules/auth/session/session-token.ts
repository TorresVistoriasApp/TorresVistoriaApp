import { createHash, randomBytes } from "node:crypto";
import { Secret } from "../../../config/secret.ts";

/**
 * Token opaco de sessão.
 *
 * - 32 bytes de `randomBytes` (256 bits), em Base64URL canônico sem padding:
 *   sempre 43 caracteres de `[A-Za-z0-9_-]`.
 * - No banco fica só o SHA-256 (32 bytes) do texto do token; o token em si
 *   nunca é gravado nem registrado em logs.
 * - O token gerado é devolvido como `Secret`: logs, JSON e `inspect` veem só
 *   `[REDACTED]`; o cookie chama `reveal()` explicitamente.
 */

export const SESSION_TOKEN_BYTES = 32;
export const SESSION_TOKEN_LENGTH = 43;
export const SESSION_TOKEN_HASH_BYTES = 32;

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

export type RandomSource = (size: number) => Buffer;

export function generateSessionToken(random: RandomSource = randomBytes): Secret<string> {
  const bytes = random(SESSION_TOKEN_BYTES);
  if (bytes.length !== SESSION_TOKEN_BYTES) throw new Error("Fonte aleatória retornou tamanho inesperado.");
  return new Secret(bytes.toString("base64url"));
}

/**
 * Validação estrita, sem consultar o banco: 43 caracteres Base64URL que
 * decodificam para exatamente 32 bytes e reencodam para o mesmo texto
 * (recusa bits finais não nulos, padding, `+`, `/`, espaços e aspas).
 */
export function isWellFormedSessionToken(value: unknown): value is string {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) return false;
  const bytes = Buffer.from(value, "base64url");
  return bytes.length === SESSION_TOKEN_BYTES && bytes.toString("base64url") === value;
}

/** SHA-256 do token (valor persistido em `iam.sessions.token_hash`). Lança se o token for malformado. */
export function hashSessionToken(token: string): Buffer {
  if (!isWellFormedSessionToken(token)) throw new TypeError("Token de sessão malformado.");
  return createHash("sha256").update(token, "ascii").digest();
}
