import * as nodeCrypto from "node:crypto";
import { randomBytes, timingSafeEqual } from "node:crypto";

/**
 * Argon2id com a API nativa do Node (`crypto.argon2`, Node >= 24.7; OpenSSL).
 *
 * - Somente assíncrono: `argon2Sync` bloquearia o event loop.
 * - A API nativa devolve só os bytes do hash; a codificação PHC, a verificação
 *   e a detecção de rehash são implementadas aqui.
 * - Nenhuma função deste arquivo registra logs ou inclui senha, sal ou hash
 *   em mensagens de erro.
 */

export const ARGON2ID_ALGORITHM = "argon2id";
/** Versão 0x13 do Argon2 (RFC 9106). Única aceita. */
export const ARGON2_VERSION = 19;
export const ARGON2ID_SALT_BYTES = 16;
export const ARGON2ID_HASH_BYTES = 32;

/** Parâmetros de custo (nomes do PHC: m, t, p). */
export interface Argon2idParams {
  /** Memória em KiB (`m`). */
  memoryKib: number;
  /** Passagens / custo de tempo (`t`). */
  passes: number;
  /** Paralelismo / lanes (`p`). */
  parallelism: number;
}

/** Política inicial (OWASP Password Storage Cheat Sheet: m=19 MiB, t=2, p=1). */
export const ARGON2ID_DEFAULT_PARAMS: Readonly<Argon2idParams> = Object.freeze({
  memoryKib: 19_456,
  passes: 2,
  parallelism: 1,
});

/**
 * Limites rígidos, aplicados à configuração E a todo hash armazenado antes de
 * executar qualquer derivação.
 *
 * - Mínimos = política OWASP inicial. Um hash abaixo disso não foi gerado por
 *   esta API e é rejeitado (não é "atualizado" com uma senha não verificada).
 * - Máximos limitam o dano de um hash adulterado no banco: sem eles, um PHC com
 *   `m=4194304` forçaria 4 GiB de alocação por tentativa, e `t` alto prenderia
 *   uma thread do libuv por segundos. 256 MiB / 10 passagens / 8 lanes ficam
 *   bem acima de qualquer política plausível (OWASP e RFC 9106 usam até 64 MiB
 *   para servidores interativos e 2 GiB só em cenários offline).
 * - Sal: 16 bytes gerados; até 64 aceitos (PHC permite sal maior, sem perda).
 * - Hash: 32 bytes gerados; até 64 aceitos; menos de 32 é rejeitado.
 */
export const ARGON2ID_LIMITS = Object.freeze({
  memoryKib: Object.freeze({ min: 19_456, max: 262_144 }),
  passes: Object.freeze({ min: 2, max: 10 }),
  parallelism: Object.freeze({ min: 1, max: 8 }),
  saltBytes: Object.freeze({ min: ARGON2ID_SALT_BYTES, max: 64 }),
  hashBytes: Object.freeze({ min: ARGON2ID_HASH_BYTES, max: 64 }),
});

/** Teto do PHC armazenado (igual ao CHECK de `iam.accounts.password_hash`). */
export const PHC_MAX_LENGTH = 512;

export interface ParsedArgon2idPhc extends Argon2idParams {
  salt: Buffer;
  hash: Buffer;
}

// ---------------------------------------------------------------------------
// Binding da API nativa
// ---------------------------------------------------------------------------

/** Parâmetros de `crypto.argon2` (ainda ausentes de @types/node 22). */
export interface NativeArgon2Parameters {
  message: Buffer;
  nonce: Buffer;
  parallelism: number;
  tagLength: number;
  memory: number;
  passes: number;
  secret?: Buffer;
  associatedData?: Buffer;
}

type NativeArgon2 = (
  algorithm: "argon2id",
  parameters: NativeArgon2Parameters,
  callback: (error: Error | null, derivedKey: Buffer) => void,
) => void;

const nativeArgon2: unknown = (nodeCrypto as unknown as { argon2?: unknown }).argon2;

export function isNativeArgon2Available(): boolean {
  return typeof nativeArgon2 === "function";
}

/**
 * Chamada direta ao `crypto.argon2` (threadpool do libuv), sem validação de
 * política. Uso interno e no teste do vetor oficial da RFC 9106.
 */
export function nativeArgon2id(parameters: NativeArgon2Parameters): Promise<Buffer> {
  if (typeof nativeArgon2 !== "function") {
    return Promise.reject(new Error("crypto.argon2 indisponível: requer Node.js >= 24.7."));
  }
  return new Promise((resolve, reject) => {
    try {
      (nativeArgon2 as NativeArgon2)("argon2id", parameters, (error, derivedKey) => {
        if (error) reject(error);
        else resolve(derivedKey);
      });
    } catch (error) {
      // Parâmetro inválido é lançado de forma síncrona (ERR_OUT_OF_RANGE...).
      reject(error);
    }
  });
}

/** Função de derivação substituível (testes de falha criptográfica). */
export type Argon2idDerive = (
  password: Buffer,
  salt: Buffer,
  params: Argon2idParams,
  hashLength: number,
) => Promise<Buffer>;

export const deriveArgon2id: Argon2idDerive = (password, salt, params, hashLength) =>
  nativeArgon2id({
    message: password,
    nonce: salt,
    memory: params.memoryKib,
    passes: params.passes,
    parallelism: params.parallelism,
    tagLength: hashLength,
  });

// ---------------------------------------------------------------------------
// Limites
// ---------------------------------------------------------------------------

const within = (value: number, range: { min: number; max: number }) =>
  Number.isSafeInteger(value) && value >= range.min && value <= range.max;

/** `true` se m, t e p estão dentro de `ARGON2ID_LIMITS`. */
export function areArgon2idParamsWithinLimits(params: Argon2idParams): boolean {
  return (
    within(params.memoryKib, ARGON2ID_LIMITS.memoryKib) &&
    within(params.passes, ARGON2ID_LIMITS.passes) &&
    within(params.parallelism, ARGON2ID_LIMITS.parallelism)
  );
}

/** Lança se a política configurada estiver fora dos limites (erro de programação/config). */
export function assertArgon2idPolicy(params: Argon2idParams): void {
  if (!areArgon2idParamsWithinLimits(params)) {
    throw new RangeError("Política Argon2id fora dos limites permitidos.");
  }
}

// ---------------------------------------------------------------------------
// PHC: $argon2id$v=19$m=<m>,t=<t>,p=<p>$<sal>$<hash>
// ---------------------------------------------------------------------------

/** Base64 do PHC: alfabeto padrão, sem padding. */
function toPhcBase64(bytes: Buffer): string {
  return bytes.toString("base64").replace(/=+$/, "");
}

const PHC_B64 = /^[A-Za-z0-9+/]+$/;

/**
 * Decodificação estrita: o `Buffer.from(…, "base64")` do Node é permissivo
 * (ignora caracteres inválidos, aceita base64url e bits finais sobrando). Aqui
 * só vale a forma canônica: alfabeto padrão, sem `=`, e reencodar dá o mesmo texto.
 */
function fromPhcBase64(text: string): Buffer | null {
  if (!PHC_B64.test(text) || text.length % 4 === 1) return null;
  const bytes = Buffer.from(text, "base64");
  return toPhcBase64(bytes) === text ? bytes : null;
}

/** Inteiro decimal sem sinal, sem zeros à esquerda, até 10 dígitos. */
const PHC_DECIMAL = "(0|[1-9][0-9]{0,9})";
const PHC_PARAMS = new RegExp(`^m=${PHC_DECIMAL},t=${PHC_DECIMAL},p=${PHC_DECIMAL}$`);

export function encodeArgon2idPhc(params: Argon2idParams, salt: Buffer, hash: Buffer): string {
  return (
    `$${ARGON2ID_ALGORITHM}$v=${ARGON2_VERSION}` +
    `$m=${params.memoryKib},t=${params.passes},p=${params.parallelism}` +
    `$${toPhcBase64(salt)}$${toPhcBase64(hash)}`
  );
}

/**
 * Interpreta um PHC Argon2id. Estrito e sem exceções: qualquer desvio retorna
 * `null` — outro algoritmo (`argon2i`, `argon2d`, bcrypt), versão ausente ou
 * diferente de 19, parâmetros fora da ordem m,t,p, duplicados, extras
 * (`keyid`, `data`), zeros à esquerda, Base64 não canônico, sal/hash fora dos
 * tamanhos e custos fora de `ARGON2ID_LIMITS`.
 */
export function parseArgon2idPhc(phc: unknown): ParsedArgon2idPhc | null {
  if (typeof phc !== "string" || phc.length === 0 || phc.length > PHC_MAX_LENGTH) return null;
  const fields = phc.split("$");
  // ["", "argon2id", "v=19", "m=..,t=..,p=..", sal, hash]
  if (fields.length !== 6) return null;
  const [empty, algorithm, version, paramText, saltText, hashText] = fields as [
    string,
    string,
    string,
    string,
    string,
    string,
  ];
  if (empty !== "" || algorithm !== ARGON2ID_ALGORITHM || version !== `v=${ARGON2_VERSION}`) return null;

  const match = PHC_PARAMS.exec(paramText);
  if (!match) return null;
  const params: Argon2idParams = {
    memoryKib: Number(match[1]),
    passes: Number(match[2]),
    parallelism: Number(match[3]),
  };
  if (!areArgon2idParamsWithinLimits(params)) return null;

  const salt = fromPhcBase64(saltText);
  const hash = fromPhcBase64(hashText);
  if (!salt || !hash) return null;
  if (salt.length < ARGON2ID_LIMITS.saltBytes.min || salt.length > ARGON2ID_LIMITS.saltBytes.max) return null;
  if (hash.length < ARGON2ID_LIMITS.hashBytes.min || hash.length > ARGON2ID_LIMITS.hashBytes.max) return null;

  return { ...params, salt, hash };
}

// ---------------------------------------------------------------------------
// Hash, verificação e rehash
// ---------------------------------------------------------------------------

export interface Argon2idDependencies {
  derive?: Argon2idDerive;
  randomBytes?: (size: number) => Buffer;
}

/** Gera o PHC de uma senha já convertida para bytes UTF-8 (validação de entrada fica no serviço). */
export async function hashArgon2id(
  password: Buffer,
  policy: Argon2idParams,
  deps: Argon2idDependencies = {},
): Promise<string> {
  assertArgon2idPolicy(policy);
  const salt = (deps.randomBytes ?? randomBytes)(ARGON2ID_SALT_BYTES);
  const hash = await (deps.derive ?? deriveArgon2id)(password, salt, policy, ARGON2ID_HASH_BYTES);
  if (hash.length !== ARGON2ID_HASH_BYTES) throw new Error("Argon2id retornou tamanho inesperado.");
  return encodeArgon2idPhc(policy, salt, hash);
}

/**
 * `true` se QUALQUER parâmetro armazenado (m, t ou p) estiver abaixo da
 * política atual. Parâmetros iguais ou superiores não pedem rehash só por
 * serem diferentes (ex.: hash com mais memória que a política continua válido).
 */
export function argon2idNeedsRehash(stored: Argon2idParams, policy: Argon2idParams): boolean {
  return (
    stored.memoryKib < policy.memoryKib ||
    stored.passes < policy.passes ||
    stored.parallelism < policy.parallelism
  );
}

export type Argon2idVerification =
  | { ok: true; needsRehash: boolean }
  | { ok: false; reason: "malformed_hash" | "mismatch" };

/**
 * Verifica a senha contra um PHC armazenado. Entrada malformada não lança:
 * vira `malformed_hash` sem executar a derivação. Só lança em falha da
 * derivação em si (tratada como falha segura pelo `PasswordHasher`).
 */
export async function verifyArgon2id(
  password: Buffer,
  phc: string,
  policy: Argon2idParams,
  deps: Argon2idDependencies = {},
): Promise<Argon2idVerification> {
  const parsed = parseArgon2idPhc(phc);
  if (!parsed) return { ok: false, reason: "malformed_hash" };

  const candidate = await (deps.derive ?? deriveArgon2id)(password, parsed.salt, parsed, parsed.hash.length);
  // Tamanhos iguais por construção (tagLength = hash armazenado); conferido porque timingSafeEqual exige.
  const matches = candidate.length === parsed.hash.length && timingSafeEqual(candidate, parsed.hash);
  if (!matches) return { ok: false, reason: "mismatch" };
  return { ok: true, needsRehash: argon2idNeedsRehash(parsed, policy) };
}
