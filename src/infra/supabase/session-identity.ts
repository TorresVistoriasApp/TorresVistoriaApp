import { getApiUrl, getDevBackendFallback } from "@/config/env";

/**
 * Identidade de uma sessão Supabase: conta e sessão. O `session_id` vem do JWT, é
 * o mesmo em todas as abas e nas renovações do token, e muda a cada login.
 */
export interface SessionIdentity {
  readonly userId: string;
  readonly sessionId: string | null;
}

/** Só lê o conteúdo: quem valida a assinatura é o servidor. `null` para a chave pública (sem conta). */
export function identityOfToken(token: string | null | undefined): SessionIdentity | null {
  const payload = token?.split(".")[1];
  if (!payload) return null;
  try {
    const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
    if (typeof claims.sub !== "string") return null;
    return { userId: claims.sub, sessionId: typeof claims.session_id === "string" ? claims.session_id : null };
  } catch {
    return null;
  }
}

export function sameIdentity(a: SessionIdentity | null, b: SessionIdentity | null): boolean {
  if (a === null || b === null) return a === b;
  return a.userId === b.userId && a.sessionId === b.sessionId;
}

/** Chave em que o cliente guarda a sessão. É a fórmula padrão do supabase-js: mudá-la desconectaria todos. */
export function authStorageKey(): string {
  const url = getApiUrl() ?? getDevBackendFallback().url;
  return `sb-${new URL(url).hostname.split(".")[0]}-auth-token`;
}

/**
 * Sessão guardada no navegador AGORA, a mesma para todas as abas. É a referência:
 * não depende de nenhum aviso ter chegado. Lança se não der para saber
 * (armazenamento bloqueado ou conteúdo corrompido); isso nunca vale como "sem sessão".
 */
export function readStoredIdentity(): SessionIdentity | null {
  const raw = localStorage.getItem(authStorageKey());
  if (raw === null) return null;
  const identity = identityOfToken((JSON.parse(raw) as { access_token?: string } | null)?.access_token);
  if (identity === null) throw new Error("A sessão guardada no navegador está ilegível.");
  return identity;
}

/** A sessão guardada comprovadamente já não é esta? Sem conseguir ler, a resposta é não. */
export function isStoredIdentityGone(identity: SessionIdentity): boolean {
  try {
    return !sameIdentity(readStoredIdentity(), identity);
  } catch {
    return false;
  }
}

/** A sessão guardada é esta? Sem conseguir confirmar, a resposta é não. */
export function isStoredIdentity(identity: SessionIdentity): boolean {
  try {
    return sameIdentity(readStoredIdentity(), identity);
  } catch {
    return false;
  }
}
