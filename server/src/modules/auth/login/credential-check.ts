import { randomBytes } from "node:crypto";
import { PasswordHashOverloadedError } from "../password/operation-limiter.ts";
import type { PasswordHasher } from "../password/password-hasher.ts";
import type { LoginAccountFacts } from "./login-repository.ts";

/**
 * Conferência de e-mail e senha para um fluxo SEM sessão que não é o login (primeiro acesso com autorização de
 * bootstrap). Mesmas regras do login-service.ts:
 * - EXATAMENTE UMA verificação Argon2id por tentativa: a do hash da conta, ou a de um hash fictício quando a conta
 *   não existe ou não tem hash utilizável. O tempo não revela se a conta existe;
 * - hash ausente, legado ou malformado = falha, nunca sucesso;
 * - o status da conta é conferido pelo chamador, depois da verificação.
 *
 * Limites de tentativa e auditoria são do chamador. Nada aqui loga ou devolve senha, hash ou e-mail.
 */

export type CredentialCheck = "ok" | "invalid" | "overloaded";

export interface CredentialChecker {
  check(facts: Pick<LoginAccountFacts, "passwordHash" | "passwordAlgorithm"> | null, password: string): Promise<CredentialCheck>;
}

export function createCredentialChecker(hasher: PasswordHasher): CredentialChecker {
  let dummyHash: Promise<string> | null = null;
  const dummy = () => {
    dummyHash ??= hasher.hash(randomBytes(32).toString("base64url")).catch((error: unknown) => {
      dummyHash = null;
      throw error;
    });
    return dummyHash;
  };
  // Pré-aquecimento: a primeira tentativa não paga a geração.
  void dummy().catch(() => undefined);

  return {
    async check(facts, password) {
      const own =
        facts?.passwordAlgorithm === "argon2id" && facts.passwordHash !== null && hasher.identifyAlgorithm(facts.passwordHash) === "argon2id"
          ? facts.passwordHash
          : null;
      let hash: string;
      try {
        hash = own ?? (await dummy());
      } catch (error) {
        if (error instanceof PasswordHashOverloadedError) return "overloaded";
        throw error;
      }
      const verification = await hasher.verify(password, { hash, algorithm: "argon2id" });
      if (verification.ok) return own === null ? "invalid" : "ok";
      return verification.reason === "overloaded" ? "overloaded" : "invalid";
    },
  };
}
