import type { FastifyRequest } from "fastify";
import { requirePrincipal } from "../auth-plugin.ts";

/**
 * Conta sobre a qual o serviço de MFA age (P1.5.2.3).
 *
 * Única forma de levar a conta ao serviço: a identidade VALIDADA da requisição (`loadPrincipal` +
 * allowlist da rota, em `request.auth.principal`). Nunca body, query, header, parâmetro ou argumento
 * solto: um `account_id` vindo do cliente não tem como virar sujeito.
 *
 * Mesmas proteções de `TenantScope` (tenant-scope.ts):
 * - tipo nominal (marca com `unique symbol` não exportado): objeto literal não passa no TypeScript;
 * - só `mfaSubjectOf(request)` cria sujeitos; em tempo de execução eles ficam num WeakSet privado, e
 *   `assertMfaSubject` (chamado por TODA operação do serviço) recusa cópias, spreads e casts;
 * - o objeto é uma cópia congelada.
 *
 * Primeiro cadastro de administrador em production: sem MFA não há principal validado (D2/B2), então ele
 * não passa por aqui; segue o fluxo de autorização de bootstrap (P1.5.2.4).
 */

declare const MFA_SUBJECT_BRAND: unique symbol;

export interface MfaSubject {
  readonly accountId: string;
  /** Sessão da requisição: preservada quando o MFA muda (D13 revoga só as OUTRAS sessões da conta). */
  readonly sessionId: string;
  /** Marca nominal (só de tipo). */
  readonly [MFA_SUBJECT_BRAND]: true;
}

const issuedSubjects = new WeakSet<object>();

/** Sujeito da requisição, a partir do principal já validado. Sem principal → 401 (`requirePrincipal`). */
export function mfaSubjectOf(request: FastifyRequest): MfaSubject {
  const principal = requirePrincipal(request);
  const subject = Object.freeze({ accountId: principal.accountId, sessionId: principal.sessionId }) as MfaSubject;
  issuedSubjects.add(subject);
  return subject;
}

/** `true` só para sujeitos emitidos por `mfaSubjectOf` (cópias e objetos forjados não contam). */
export function isMfaSubject(value: unknown): value is MfaSubject {
  return typeof value === "object" && value !== null && issuedSubjects.has(value);
}

export function assertMfaSubject(value: unknown): asserts value is MfaSubject {
  if (!isMfaSubject(value)) throw new TypeError("MfaSubject inválido: use mfaSubjectOf(request).");
}
