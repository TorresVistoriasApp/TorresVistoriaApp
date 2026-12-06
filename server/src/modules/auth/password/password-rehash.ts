import type { Database } from "../../../infra/database/postgres.ts";
import { parseArgon2idPhc } from "./argon2id.ts";
import type { PasswordHasher, PasswordHasherLogger, PasswordVerifyResult } from "./password-hasher.ts";

/**
 * Rehash transparente após login bem-sucedido (Argon2id mais forte ou bcrypt legado).
 *
 * Compare-and-swap: o UPDATE só acontece se o hash armazenado ainda for o
 * mesmo que foi verificado. Se a senha foi trocada no meio tempo (reset,
 * troca pelo usuário), nada é sobrescrito. `password_changed_at` NÃO muda:
 * a senha é a mesma, e esse campo serve para revogar sessões antigas.
 * `password_hash` e `password_algo` mudam juntos, sempre não nulos
 * (respeita `accounts_password_pair_check`). `updated_at` muda pelo trigger.
 */

export type PasswordHashWriter = Pick<Database, "query">;

const REPLACE_HASH_SQL = `UPDATE iam.accounts
   SET password_hash = $3, password_algo = 'argon2id'
 WHERE id = $1 AND password_hash = $2`;

export interface ReplacePasswordHashInput {
  accountId: string;
  /** Hash lido e verificado nesta requisição. */
  expectedHash: string;
  /** Novo PHC Argon2id. */
  newHash: string;
}

/** `true` se atualizou; `false` se o hash mudou no meio tempo (ou a conta não existe). */
export async function replacePasswordHashIfUnchanged(
  db: PasswordHashWriter,
  input: ReplacePasswordHashInput,
): Promise<boolean> {
  if (parseArgon2idPhc(input.newHash) === null) {
    throw new Error("O novo hash não é um PHC Argon2id válido.");
  }
  const result = await db.query(REPLACE_HASH_SQL, [input.accountId, input.expectedHash, input.newHash]);
  return result.rowCount === 1;
}

export type RehashOutcome = "not_needed" | "updated" | "conflict" | "failed";

export interface RehashDependencies {
  hasher: PasswordHasher;
  db: PasswordHashWriter;
  logger?: PasswordHasherLogger;
}

export interface RehashInput {
  accountId: string;
  /** Hash usado na verificação. */
  storedHash: string;
  password: string;
  /** Resultado de `hasher.verify` desta mesma requisição. */
  verification: PasswordVerifyResult;
}

/**
 * Regera o hash só quando a verificação deu certo e indicou `needsRehash`.
 * Nunca lança: falha no rehash não pode derrubar um login já validado.
 */
export async function rehashPasswordIfNeeded(deps: RehashDependencies, input: RehashInput): Promise<RehashOutcome> {
  if (!input.verification.ok || !input.verification.needsRehash) return "not_needed";
  try {
    const newHash = await deps.hasher.hash(input.password);
    const updated = await replacePasswordHashIfUnchanged(deps.db, {
      accountId: input.accountId,
      expectedHash: input.storedHash,
      newHash,
    });
    return updated ? "updated" : "conflict";
  } catch (error) {
    deps.logger?.warn(
      { errorName: error instanceof Error ? error.name : typeof error },
      "password rehash failed",
    );
    return "failed";
  }
}
