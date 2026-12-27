import type { TorresAuthErrorKind, TorresAuthState, TorresSessionView } from "@/core/auth/torres";

/**
 * Porta de entrada do modo Torres (P1.4.3.4c.4; aplicativo completo na P1.5.3.3),
 * em TypeScript puro.
 *
 * O estado do controlador decide se o roteador do aplicativo pode ser montado.
 * Enquanto ele não é conclusivo (inicialização, transição, erro, limpeza
 * pendente) nenhuma rota é montada e o endereço não muda. Depois disso quem
 * decide cada tela são os guards do aplicativo, sobre a sessão confirmada.
 *
 * Guards de interface não substituem a autorização do backend.
 */

/** Rotas que só existem no modo Torres: seleção e troca de empresa, e o primeiro acesso administrativo. */
export const TORRES_TENANT_SELECTION_PATH = "/selecionar-empresa";
export const TORRES_FIRST_ACCESS_PATH = "/primeiro-acesso";

/** Erros exibidos na tela de erro recuperável (os do controlador + sessão fora do contrato). */
export type TorresScreenError = Exclude<TorresAuthErrorKind, "cleanup_failed"> | "inconsistent_session";

/** O que pode ser montado, decidido só pelo estado do controlador. */
export type TorresAccess =
  /** Carregamento: sem conteúdo protegido e sem dados de identidade/empresa. */
  | { readonly screen: "loading"; readonly reason: "initializing" | "tenant_switch" | "sign_in" }
  /** Erro recuperável sem principal: nunca leva ao login automaticamente. */
  | { readonly screen: "error"; readonly error: TorresScreenError }
  /** Limpeza de fronteira pendente (`cleanup_failed`): bloqueio total. */
  | { readonly screen: "blocked" }
  /** Aplicativo sem sessão (`null`) ou com a sessão confirmada. */
  | { readonly screen: "app"; readonly session: Readonly<TorresSessionView> | null };

/** A sessão segue o contrato do backend? Qualquer outra combinação é recusada (falha fechada). */
function isConsistent({ session, permissions }: Extract<TorresAuthState, { status: "authenticated" }>): boolean {
  if (session.principalType === "PLATFORM_ADMIN") {
    return session.activeTenantId === null && session.role === null && !session.tenantSelectionRequired;
  }
  if (session.principalType === "TENANT_MEMBER") {
    if (session.tenantSelectionRequired) return session.activeTenantId === null && session.role === null;
    // Empresa ativa só com papel conhecido (permissões calculadas pelo controlador).
    return session.activeTenantId !== null && session.role !== null && permissions !== null;
  }
  return false;
}

export function resolveTorresAccess(state: TorresAuthState): TorresAccess {
  switch (state.status) {
    case "initializing":
      return { screen: "loading", reason: "initializing" };
    case "transitioning":
      return { screen: "loading", reason: state.reason };
    case "error":
      return state.error === "cleanup_failed" ? { screen: "blocked" } : { screen: "error", error: state.error };
    case "unauthenticated":
      return { screen: "app", session: null };
    case "authenticated":
      return isConsistent(state) ? { screen: "app", session: state.session } : { screen: "error", error: "inconsistent_session" };
    default: {
      // Estado desconhecido (não previsto pelo tipo): falha fechada.
      const unexpected: never = state;
      void unexpected;
      return { screen: "blocked" };
    }
  }
}

/**
 * Chave da árvore autenticada: identidade + empresa + conta. Usada como `key` do
 * React para que outra empresa/conta monte uma árvore NOVA (nenhum estado de
 * componente da anterior sobrevive). `stale` não muda a chave.
 */
export function torresAreaKey(
  session: Readonly<Pick<TorresSessionView, "principalType" | "activeTenantId">>,
  identity: { accountId: string; sessionId: string },
): string {
  return `${session.principalType}:${session.activeTenantId ?? "-"}:${identity.accountId}:${identity.sessionId}`;
}
