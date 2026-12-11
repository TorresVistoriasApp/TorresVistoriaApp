import type { MfaKeyRing } from "../../../server/src/config/env.ts";
import { Secret } from "../../../server/src/config/secret.ts";

/**
 * Chaves FICTÍCIAS de teste para o MFA (P1.5.2.1): 32 bytes determinísticos e distintos por semente.
 * Nunca usar fora dos testes.
 */
export function fakeMfaKey(seed: number): Buffer {
  return Buffer.from(Array.from({ length: 32 }, (_, index) => (seed * 37 + index * 7 + 1) % 256));
}

/** Texto `versão:chave` no formato das variáveis de ambiente. */
export function fakeMfaKeyEntry(version: number, seed: number): string {
  return `${version}:${fakeMfaKey(seed).toString("base64url")}`;
}

/** Conjunto em memória: `[versão, semente]`… e a versão ativa. */
export function fakeMfaKeyRing(activeVersion: number, ...entries: Array<[number, number]>): MfaKeyRing {
  return Object.freeze({
    activeVersion,
    keys: new Map(entries.map(([version, seed]) => [version, new Secret(fakeMfaKey(seed))])),
  });
}
