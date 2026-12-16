import { currentStorageContext } from "@/shared/lib/session-storage";

/**
 * Sessão que esta aba mostra, para o cliente da API Torres.
 *
 * O cookie é `HttpOnly` e do navegador inteiro: a aba não tem como saber de quem ele
 * é. Ela declara a sessão que está mostrando (`X-Torres-Session`) e o SERVIDOR recusa
 * com 409 se o cookie for de outra. O id vem de `GET /session/identity`, nunca é
 * criado aqui, e não autentica nada.
 */
export const EXPECTED_SESSION_HEADER = "X-Torres-Session";
export const SESSION_MISMATCH_CODE = "SESSION_MISMATCH";

export interface TorresRequestSession {
  readonly id: string;
  /** Continua sendo a sessão desta aba? */
  isCurrent(): boolean;
}

/**
 * Sessão Torres que esta aba mostra (`null`: ainda não identificada, encerrada ou outro
 * provedor). Bloqueada (`suspendTorresStorage`), ela ainda é devolvida com
 * `isCurrent() === false`: não lê nem grava dados, mas "Sair" continua declarando qual é.
 */
export function currentTorresSession(): TorresRequestSession | null {
  const context = currentStorageContext();
  if (context.provider !== "torres" || context.sessionId === null) return null;
  return { id: context.sessionId, isCurrent: context.isCurrent };
}

const listeners = new Set<() => void>();

/** O servidor disse que o cookie é de outra sessão: quem controla a sessão deve consultá-lo. */
export function onTorresSessionMismatch(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyTorresSessionMismatch(): void {
  for (const listener of [...listeners]) listener();
}
