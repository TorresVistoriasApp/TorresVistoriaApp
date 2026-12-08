import type { TorresAuthErrorKind, TorresAuthState, TorresSessionView } from "@/core/auth/torres";

/**
 * Rotas e guards do modo Torres (P1.4.3.4c.4), em TypeScript puro.
 *
 * Princípio: o QUE aparece na tela é decidido só pelo estado do controlador.
 * O endereço é apenas sincronizado com esse destino (`history.replaceState`);
 * digitar ou voltar para outro endereço nunca mostra outro conteúdo, porque cada
 * estado tem UM destino permitido. Enquanto o estado não é conclusivo
 * (inicialização, transição, erro, limpeza pendente) nenhum destino protegido é
 * resolvido e o endereço não é alterado (recarregar preserva o caminho, que é
 * validado assim que o estado chegar).
 *
 * Guards de interface não substituem a autorização do backend.
 * Nada de sessão, credencial ou token vai para o endereço: os destinos são
 * caminhos fixos, e query string/fragmento são descartados ao sincronizar.
 */

/** Destinos de rota do modo Torres. */
export type TorresRoute = "login" | "tenant-selection" | "tenant-home" | "platform-home";

export const TORRES_ROUTE_PATHS: Readonly<Record<TorresRoute, string>> = Object.freeze({
  login: "/login",
  "tenant-selection": "/selecionar-empresa",
  "tenant-home": "/empresa",
  "platform-home": "/plataforma",
});

/** Erros exibidos na tela de erro recuperável (os do controlador + sessão fora do contrato). */
export type TorresScreenError = Exclude<TorresAuthErrorKind, "cleanup_failed"> | "inconsistent_session";

/** O que a interface pode mostrar, decidido só pelo estado do controlador. */
export type TorresAccess =
  /** Carregamento: sem conteúdo protegido e sem dados de identidade/empresa. */
  | { readonly screen: "loading"; readonly reason: "initializing" | "tenant_switch" | "sign_in" }
  /** Erro recuperável sem principal: nunca leva ao login automaticamente. */
  | { readonly screen: "error"; readonly error: TorresScreenError }
  /** Limpeza de fronteira pendente (`cleanup_failed`): bloqueio total. */
  | { readonly screen: "blocked" }
  | { readonly screen: "route"; readonly route: "login"; readonly lastError: TorresAuthErrorKind | null }
  | {
      readonly screen: "route";
      readonly route: "tenant-selection" | "tenant-home" | "platform-home";
      readonly session: Readonly<TorresSessionView>;
      /** Revalidação falhou sem encerrar a sessão: indicar, nunca deslogar. */
      readonly stale: TorresAuthErrorKind | null;
    };

/** Destino de uma sessão autenticada; `null` = combinação fora do contrato do backend (falha fechada). */
function routeForSession(state: Extract<TorresAuthState, { status: "authenticated" }>): "tenant-selection" | "tenant-home" | "platform-home" | null {
  const { session, permissions } = state;
  if (session.principalType === "PLATFORM_ADMIN") {
    return session.activeTenantId === null && session.role === null && !session.tenantSelectionRequired ? "platform-home" : null;
  }
  if (session.principalType === "TENANT_MEMBER") {
    if (session.tenantSelectionRequired) return session.activeTenantId === null && session.role === null ? "tenant-selection" : null;
    // Empresa ativa só com papel conhecido (permissões calculadas pelo controlador).
    return session.activeTenantId !== null && session.role !== null && permissions !== null ? "tenant-home" : null;
  }
  return null;
}

/** Matriz de acesso (P1.4.3.4c.4). */
export function resolveTorresAccess(state: TorresAuthState): TorresAccess {
  switch (state.status) {
    case "initializing":
      return { screen: "loading", reason: "initializing" };
    case "transitioning":
      return { screen: "loading", reason: state.reason };
    case "error":
      return state.error === "cleanup_failed" ? { screen: "blocked" } : { screen: "error", error: state.error };
    case "unauthenticated":
      return { screen: "route", route: "login", lastError: state.lastError };
    case "authenticated": {
      const route = routeForSession(state);
      if (route === null) return { screen: "error", error: "inconsistent_session" };
      return { screen: "route", route, session: state.session, stale: state.stale };
    }
    default: {
      // Estado desconhecido (não previsto pelo tipo): falha fechada.
      const unexpected: never = state;
      void unexpected;
      return { screen: "blocked" };
    }
  }
}

export interface TorresNavigation {
  readonly access: TorresAccess;
  /** Endereço a aplicar com `replaceState`; `null` = manter o atual. */
  readonly redirectTo: string | null;
}

/**
 * Combina o acesso com o endereço atual (`pathname + search + hash`).
 * - Destino de rota: o endereço precisa ser exatamente o caminho do destino;
 *   qualquer outro (raiz, desconhecido, protegido não permitido, com query ou
 *   fragmento) é substituído pelo caminho do destino.
 * - Carregamento, erro e bloqueio: o endereço fica como está (nada é exibido além
 *   da tela neutra; o caminho é validado quando o estado for conclusivo).
 */
export function resolveTorresNavigation(state: TorresAuthState, location: string): TorresNavigation {
  const access = resolveTorresAccess(state);
  if (access.screen !== "route") return { access, redirectTo: null };
  const target = TORRES_ROUTE_PATHS[access.route];
  return { access, redirectTo: location === target ? null : target };
}

/**
 * Chave da área protegida: identidade + empresa. Usada como `key` do React para
 * que outra empresa/identidade monte uma árvore NOVA (nenhum estado de
 * componente da anterior sobrevive). `stale` não muda a chave.
 */
export function torresAreaKey(session: Readonly<TorresSessionView>): string {
  return `${session.principalType}:${session.activeTenantId ?? "-"}`;
}

/** Janela mínima usada pelo armazenamento de endereço (no app: `window`). */
export interface TorresLocationWindow {
  readonly location: { readonly pathname: string; readonly search: string; readonly hash: string };
  readonly history: { replaceState(data: unknown, unused: string, url: string): void };
  addEventListener(type: "popstate", listener: () => void): void;
  removeEventListener(type: "popstate", listener: () => void): void;
}

export interface TorresLocationStore {
  /** Para `useSyncExternalStore`: avisa em `popstate` e em `replace`. */
  subscribe(listener: () => void): () => void;
  /** `pathname + search + hash` (string: referência estável). */
  getSnapshot(): string;
  /** Substitui o endereço sem criar entrada no histórico. */
  replace(path: string): void;
}

export function createTorresLocationStore(win: TorresLocationWindow): TorresLocationStore {
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of [...listeners]) listener();
  };
  return Object.freeze({
    subscribe(listener: () => void) {
      listeners.add(listener);
      win.addEventListener("popstate", listener);
      return () => {
        listeners.delete(listener);
        win.removeEventListener("popstate", listener);
      };
    },
    getSnapshot: () => `${win.location.pathname}${win.location.search}${win.location.hash}`,
    replace(path: string) {
      win.history.replaceState(null, "", path);
      notify();
    },
  });
}
