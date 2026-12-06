import type { PasswordHashingConfig } from "../../../config/env.ts";
import {
  ARGON2ID_ALGORITHM,
  argon2idNeedsRehash,
  assertArgon2idPolicy,
  hashArgon2id,
  isNativeArgon2Available,
  parseArgon2idPhc,
  verifyArgon2id,
  type Argon2idDependencies,
  type Argon2idParams,
} from "./argon2id.ts";
import {
  createOperationLimiter,
  PasswordHashOverloadedError,
  type OperationLimiter,
} from "./operation-limiter.ts";

/**
 * Serviço de hash e verificação de senhas.
 *
 * - Senhas novas: sempre Argon2id (PHC).
 * - `password_algo = 'bcrypt'` (legado do Supabase): só é verificado se um
 *   `LegacyPasswordVerifier` independente for registrado. Hoje nenhum existe
 *   (decisão pendente sobre exportar os hashes), então o resultado é falha
 *   segura com `reset_required`, sem tentar autenticar.
 * - Falha segura: algoritmo desconhecido, hash malformado, exceção ou erro
 *   criptográfico ⇒ `ok: false`. `verify` nunca lança.
 * - Sem normalização (NFC/NFD, trim, caixa): os bytes UTF-8 da senha são
 *   usados como recebidos, para que senhas legadas continuem conferindo.
 * - Logs nunca incluem senha, hash, sal ou token: só algoritmo e nome do erro.
 */

/**
 * Tamanho máximo da senha, em bytes UTF-8 (não em caracteres).
 *
 * 1024 bytes cobrem com folga senhas de gerenciadores (64–128 caracteres, até
 * 4 bytes cada) e frases-senha longas, mantendo limitado o custo de converter
 * e hashear entradas enormes (o corpo HTTP também terá limite próprio). Não
 * trunca: acima do limite a senha é recusada.
 */
export const MAX_PASSWORD_BYTES = 1024;

export type StoredPasswordAlgorithm = "argon2id" | "bcrypt";

export interface StoredPassword {
  /** `iam.accounts.password_hash` */
  hash: string | null;
  /** `iam.accounts.password_algo` */
  algorithm: string | null;
}

export type PasswordVerifyFailureReason =
  /** Senha vazia, acima do limite, não string ou com UTF-16 inválido. */
  | "invalid_password"
  /** Senha não confere. */
  | "mismatch"
  /** Conta sem senha (convite pendente / redefinição obrigatória). */
  | "no_password"
  /** Hash não interpretável, ou formato diferente do algoritmo declarado. */
  | "malformed_hash"
  /** Algoritmo legado sem verificador aprovado: exige redefinição de senha. */
  | "reset_required"
  /** Algoritmo desconhecido. */
  | "unsupported_algorithm"
  /** Fila do semáforo cheia: responder 503, não contar como tentativa errada. */
  | "overloaded"
  /** Exceção ou erro criptográfico. */
  | "error";

export type PasswordVerifyResult =
  | { ok: true; needsRehash: boolean; algorithm: StoredPasswordAlgorithm }
  | { ok: false; needsRehash: false; reason: PasswordVerifyFailureReason };

/** Verificador de algoritmo legado, implementado à parte (ex.: bcrypt, após aprovação). */
export interface LegacyPasswordVerifier {
  readonly algorithm: Exclude<StoredPasswordAlgorithm, "argon2id">;
  /** `true` se a senha confere. Pode lançar: o serviço converte em falha segura. */
  verify(password: Buffer, storedHash: string): Promise<boolean>;
}

export interface PasswordHasherLogger {
  warn(object: Record<string, unknown>, message: string): void;
}

export interface PasswordHasherOptions {
  config: PasswordHashingConfig;
  legacyVerifiers?: readonly LegacyPasswordVerifier[];
  logger?: PasswordHasherLogger;
  /** Substitui a derivação/sal (testes de falha criptográfica). */
  argon2?: Argon2idDependencies;
}

export interface PasswordHasher {
  /** Gera um PHC Argon2id. Lança `InvalidPasswordInputError` ou `PasswordHashOverloadedError`. */
  hash(password: string): Promise<string>;
  /** Verifica a senha. Nunca lança. */
  verify(password: string, stored: StoredPassword): Promise<PasswordVerifyResult>;
  /** O hash armazenado deve ser regerado com a política atual (após verificação bem-sucedida)? */
  needsRehash(stored: StoredPassword): boolean;
  identifyAlgorithm(hash: unknown): StoredPasswordAlgorithm | "unknown";
  stats(): { active: number; queued: number };
}

export class InvalidPasswordInputError extends Error {
  readonly statusCode = 400;
  readonly code = "INVALID_PASSWORD_INPUT";

  constructor() {
    super(`Senha inválida: vazia, acima de ${MAX_PASSWORD_BYTES} bytes ou com caracteres inválidos.`);
    this.name = "InvalidPasswordInputError";
  }
}

/** Metade de um par substituto UTF-16 sem a outra metade (viraria U+FFFD e colidiria). */
const LONE_SURROGATE = /[\uD800-\uDFFF]/u;
const BCRYPT_PREFIX = /^\$2[abxy]\$/;

/** Detecta o algoritmo pelo formato do hash (não confia só na coluna). */
export function identifyPasswordAlgorithm(hash: unknown): StoredPasswordAlgorithm | "unknown" {
  if (typeof hash !== "string") return "unknown";
  if (hash.startsWith(`$${ARGON2ID_ALGORITHM}$`)) return "argon2id";
  if (BCRYPT_PREFIX.test(hash)) return "bcrypt";
  return "unknown";
}

/** Bytes UTF-8 da senha, sem normalização; `null` se a entrada não for aceitável. */
function passwordBytes(password: unknown): Buffer | null {
  if (typeof password !== "string" || password.length === 0) return null;
  // Cada unidade UTF-16 gera ao menos 1 byte: evita converter entradas enormes.
  if (password.length > MAX_PASSWORD_BYTES) return null;
  if (LONE_SURROGATE.test(password)) return null;
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) return null;
  return Buffer.from(password, "utf8");
}

const failure = (reason: PasswordVerifyFailureReason): PasswordVerifyResult => ({
  ok: false,
  needsRehash: false,
  reason,
});

export function createPasswordHasher(options: PasswordHasherOptions): PasswordHasher {
  const policy: Argon2idParams = { ...options.config.argon2id };
  assertArgon2idPolicy(policy);
  if (!options.argon2?.derive && !isNativeArgon2Available()) {
    throw new Error("crypto.argon2 indisponível: requer Node.js >= 24.7.");
  }

  const legacy = new Map<string, LegacyPasswordVerifier>();
  for (const verifier of options.legacyVerifiers ?? []) {
    if (legacy.has(verifier.algorithm)) throw new Error(`Verificador duplicado: ${verifier.algorithm}.`);
    legacy.set(verifier.algorithm, verifier);
  }

  const limiter: OperationLimiter = createOperationLimiter({
    maxConcurrent: options.config.maxConcurrency,
    maxQueued: options.config.maxQueued,
  });
  const argon2Deps = options.argon2 ?? {};

  function logFailure(algorithm: string, error: unknown): void {
    // Só metadados fixos: nunca a mensagem (poderia conter dados), senha ou hash.
    const errorName = error instanceof Error ? error.name : typeof error;
    const errorCode = (error as { code?: unknown } | null)?.code;
    options.logger?.warn(
      { algorithm, errorName, ...(typeof errorCode === "string" ? { errorCode } : {}) },
      "password verification failed with error",
    );
  }

  async function verifyKnown(
    bytes: Buffer,
    stored: { hash: string; algorithm: StoredPasswordAlgorithm },
  ): Promise<PasswordVerifyResult> {
    if (stored.algorithm === "argon2id") {
      const result = await limiter.run(() => verifyArgon2id(bytes, stored.hash, policy, argon2Deps));
      return result.ok
        ? { ok: true, needsRehash: result.needsRehash, algorithm: "argon2id" }
        : failure(result.reason);
    }
    const verifier = legacy.get(stored.algorithm);
    if (!verifier) return failure("reset_required");
    const matches = await limiter.run(() => verifier.verify(bytes, stored.hash));
    // Todo hash legado que confere é migrado para Argon2id.
    return matches === true ? { ok: true, needsRehash: true, algorithm: stored.algorithm } : failure("mismatch");
  }

  return {
    async hash(password) {
      const bytes = passwordBytes(password);
      if (!bytes) throw new InvalidPasswordInputError();
      try {
        return await limiter.run(() => hashArgon2id(bytes, policy, argon2Deps));
      } finally {
        bytes.fill(0);
      }
    },

    async verify(password, stored) {
      const algorithm = stored.algorithm;
      if (stored.hash === null || algorithm === null) return failure("no_password");
      if (algorithm !== "argon2id" && algorithm !== "bcrypt") return failure("unsupported_algorithm");
      // Coluna e formato precisam concordar: um bcrypt nunca é lido como Argon2id e vice-versa.
      if (identifyPasswordAlgorithm(stored.hash) !== algorithm) return failure("malformed_hash");

      const bytes = passwordBytes(password);
      if (!bytes) return failure("invalid_password");
      try {
        return await verifyKnown(bytes, { hash: stored.hash, algorithm });
      } catch (error) {
        if (error instanceof PasswordHashOverloadedError) return failure("overloaded");
        logFailure(algorithm, error);
        return failure("error");
      } finally {
        bytes.fill(0);
      }
    },

    needsRehash(stored) {
      if (stored.algorithm === "bcrypt" && identifyPasswordAlgorithm(stored.hash) === "bcrypt") return true;
      if (stored.algorithm !== "argon2id") return false;
      const parsed = parseArgon2idPhc(stored.hash);
      return parsed !== null && argon2idNeedsRehash(parsed, policy);
    },

    identifyAlgorithm: identifyPasswordAlgorithm,
    stats: () => limiter.stats(),
  };
}
