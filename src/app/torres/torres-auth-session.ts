import type {
  TorresAuthController,
  TorresAuthOperation,
  TorresAuthState,
  TorresLoginInput,
  TorresMfaChallenge,
  TorresMfaProof,
  TorresRequestOptions,
} from "@/core/auth/torres";
import { createTorresIdentityLoader, type TorresIdentityLoader } from "@/app/torres/torres-identity";
import type { TorresAuthApi, TorresMfaElevation, TorresSelectableTenant } from "@/infra/torres-api";
import { settleTorresExits } from "@/app/torres/torres-local-data";
import { openTorresStorage, suspendTorresStorage } from "@/shared/lib/session-storage";
import type { TorresAuthRuntime } from "@/app/torres/torres-auth-runtime";

/**
 * Ligação entre o runtime Torres e o React (P1.4.3.4c.3), SEM React.
 *
 * Toda a lógica do provider vive aqui, em funções puras e testáveis sem
 * renderizador: o provider (`torres-auth-provider.tsx`) só entrega estas peças a
 * `useSyncExternalStore`, `useEffect` e ao contexto.
 *
 * - Estado: vem SÓ do controlador (`getState`/`getPendingOperation`), observado
 *   por `subscribe`. Nenhuma regra de autenticação é repetida aqui.
 * - Operações: repassadas ao controlador (`login`, `logout`, `switchTenant`,
 *   `revalidate`) ou ao cliente HTTP real (`listTenants`), com as mesmas opções
 *   (inclusive `signal`). Nada é guardado: nem credenciais, nem lista de empresas.
 * - Início: `controller.start()` só enquanto o estado é `initializing`; chamadas
 *   repetidas durante a carga inicial compartilham a mesma requisição (deduplicação
 *   do próprio controlador). Sem variável de módulo.
 * - Revalidação: foco da janela, documento visível de novo e `online`; ignorada
 *   com o documento oculto. Sem timers. Falha de rede não vira logout (regra do
 *   controlador).
 * - Nunca chama `dispose()`: o descarte é do dono do runtime (fim da página).
 * - A limpeza de fronteira continua na fábrica/controlador (`onBoundary`).
 */

export interface TorresAuthSnapshot {
  readonly state: TorresAuthState;
  /** Escrita em andamento (`login`, `verify_mfa`, `switch_tenant`, `logout`) ou `null`. */
  readonly pendingOperation: TorresAuthOperation | null;
  /** Login à espera do segundo fator (ainda sem sessão) ou `null`. */
  readonly mfaChallenge: TorresMfaChallenge | null;
}

export interface TorresAuthActions {
  login(input: TorresLoginInput, options?: TorresRequestOptions): Promise<TorresAuthState>;
  /** Segundo fator do login pendente. */
  verifyMfa(proof: TorresMfaProof, options?: TorresRequestOptions): Promise<TorresAuthState>;
  cancelMfa(): void;
  /** Segundo fator recente da sessão desta aba (cliente HTTP real). Quem decide se ele vale é o servidor, a cada operação. */
  elevateMfa(proof: TorresMfaProof, options?: TorresRequestOptions): Promise<TorresMfaElevation>;
  logout(options?: TorresRequestOptions): Promise<TorresAuthState>;
  switchTenant(tenantId: string, options?: TorresRequestOptions): Promise<TorresAuthState>;
  revalidate(options?: TorresRequestOptions): Promise<TorresAuthState>;
  /** Empresas selecionáveis pela sessão (cliente HTTP real, validação Zod do contrato). Sem cache. */
  listTenants(options?: TorresRequestOptions): Promise<TorresSelectableTenant[]>;
  /** Conta e empresa da sessão informada (P1.5.3.1); detecta troca de conta. Sem cache. */
  getIdentity: TorresIdentityLoader;
}

/** O que o provider usa do cliente HTTP real (`createTorresAuthApi()`). */
export type TorresTenantsApi = Pick<TorresAuthApi, "listTenants" | "getIdentity" | "elevateMfa">;

/** Alvos de eventos do navegador (no provider: `window` e `document`). */
export interface TorresBrowserEnv {
  readonly window: Pick<EventTarget, "addEventListener" | "removeEventListener">;
  readonly document: Pick<EventTarget, "addEventListener" | "removeEventListener"> & { readonly visibilityState: string };
}

export interface TorresAuthBindings {
  /** Para `useSyncExternalStore`. */
  subscribe(listener: () => void): () => void;
  /** Para `useSyncExternalStore`: mesma referência enquanto nada mudar. */
  getSnapshot(): TorresAuthSnapshot;
  readonly actions: TorresAuthActions;
  /**
   * Corpo do efeito do provider: inicia o controlador (se ainda não iniciado) e
   * instala os ouvintes de revalidação. Devolve a limpeza, que só remove os
   * ouvintes (nunca descarta o runtime nem cancela a carga inicial).
   */
  connect(env: TorresBrowserEnv): () => void;
}

/** Eventos que disparam revalidação: [alvo, evento]. */
const REVALIDATION_EVENTS = [
  ["window", "focus"],
  ["window", "online"],
  ["document", "visibilitychange"],
] as const;

export function createTorresAuthBindings(runtime: TorresAuthRuntime, tenantsApi: TorresTenantsApi): TorresAuthBindings {
  if (!runtime || typeof runtime !== "object" || !runtime.controller) {
    throw new TypeError("TorresAuthProvider exige o runtime criado por createTorresAuthRuntime().");
  }
  if (!tenantsApi || typeof tenantsApi.listTenants !== "function") {
    throw new TypeError("TorresAuthProvider exige o cliente da Torres API (createTorresAuthApi()).");
  }
  const controller: TorresAuthController = runtime.controller;
  const listeners = new Set<() => void>();

  let snapshot: TorresAuthSnapshot = Object.freeze({
    state: controller.getState(),
    pendingOperation: controller.getPendingOperation(),
    mfaChallenge: controller.getMfaChallenge(),
  });

  function getSnapshot(): TorresAuthSnapshot {
    const state = controller.getState();
    const pendingOperation = controller.getPendingOperation();
    const mfaChallenge = controller.getMfaChallenge();
    if (state !== snapshot.state || pendingOperation !== snapshot.pendingOperation || mfaChallenge !== snapshot.mfaChallenge) {
      snapshot = Object.freeze({ state, pendingOperation, mfaChallenge });
    }
    return snapshot;
  }

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  /**
   * Escritas: a operação pendente muda sem publicação de estado (ex.: logout
   * recusado). Avisa os assinantes no início e no fim; o resultado (ou o erro)
   * do controlador segue intacto para o chamador.
   */
  async function tracked(operation: () => Promise<TorresAuthState>): Promise<TorresAuthState> {
    const promise = operation();
    notify();
    try {
      return await promise;
    } finally {
      notify();
    }
  }

  const actions: TorresAuthActions = Object.freeze({
    login: (input: TorresLoginInput, options?: TorresRequestOptions) => tracked(() => controller.login(input, options)),
    verifyMfa: (proof: TorresMfaProof, options?: TorresRequestOptions) => tracked(() => controller.verifyMfa(proof, options)),
    cancelMfa: () => controller.cancelMfa(),
    elevateMfa: (proof: TorresMfaProof, options?: TorresRequestOptions) => tenantsApi.elevateMfa(proof, options),
    logout: (options?: TorresRequestOptions) => tracked(() => controller.logout(options)),
    switchTenant: (tenantId: string, options?: TorresRequestOptions) => tracked(() => controller.switchTenant(tenantId, options)),
    revalidate: (options?: TorresRequestOptions) => controller.revalidate(options),
    listTenants: (options?: TorresRequestOptions) => tenantsApi.listTenants(options),
    getIdentity: createTorresIdentityLoader({
      getIdentity: (options) => tenantsApi.getIdentity(options),
      onSessionChanged: () => runtime.endPreviousSession(),
      onRefused: suspendTorresStorage,
      settleExits: ({ accountId, sessionId }, askedAt) => settleTorresExits({ kind: "identified", accountId, sessionId, askedAt }),
      onSession: openTorresStorage,
    }),
  });

  return Object.freeze({
    subscribe(listener: () => void) {
      listeners.add(listener);
      const unsubscribe = controller.subscribe(() => listener());
      return () => {
        listeners.delete(listener);
        unsubscribe();
      };
    },
    getSnapshot,
    actions,
    connect(env: TorresBrowserEnv) {
      // Sem sinal de cancelamento: no StrictMode a limpeza roda entre as duas
      // montagens, e cancelar aqui abortaria a requisição compartilhada pela
      // segunda montagem. A carga inicial só é cancelada por `dispose()`.
      if (controller.getState().status === "initializing") void controller.start();

      const revalidateIfVisible = () => {
        if (env.document.visibilityState === "hidden") return;
        void controller.revalidate();
      };
      for (const [target, type] of REVALIDATION_EVENTS) env[target].addEventListener(type, revalidateIfVisible);
      return () => {
        for (const [target, type] of REVALIDATION_EVENTS) env[target].removeEventListener(type, revalidateIfVisible);
      };
    },
  });
}
