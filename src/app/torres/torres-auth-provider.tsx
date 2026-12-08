import { QueryClientProvider } from "@tanstack/react-query";
import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { createTorresAuthApi } from "@/infra/torres-api";
import { TorresAuthContext, type TorresAuthContextValue } from "@/app/torres/torres-auth-context";
import { createTorresAuthBindings } from "@/app/torres/torres-auth-session";
import type { TorresAuthRuntime } from "@/app/torres/torres-auth-runtime";

export interface TorresAuthProviderProps {
  /** Runtime criado UMA vez pela entrada, fora do React (`createTorresAuthRuntime()`). */
  runtime: TorresAuthRuntime;
  children?: ReactNode;
}

/**
 * Provider React do modo Torres (P1.4.3.4c.3). A lógica está em
 * `torres-auth-session.ts`; aqui só a ligação com o React:
 *
 * - estado por `useSyncExternalStore` (`controller.subscribe`/`getState`);
 * - efeito: inicia o controlador (se ainda `initializing`) e instala a
 *   revalidação (foco, visibilidade, `online`); a limpeza só remove os ouvintes;
 * - nunca chama `dispose()` (StrictMode desmonta e remonta: o runtime continua);
 * - `QueryClientProvider` com exatamente `runtime.queryClient`;
 * - `listTenants` pelo cliente HTTP real criado aqui (`createTorresAuthApi()`,
 *   sem requisição ao ser criado).
 */
export function TorresAuthProvider({ runtime, children }: TorresAuthProviderProps) {
  const bindings = useMemo(() => createTorresAuthBindings(runtime, createTorresAuthApi()), [runtime]);
  const snapshot = useSyncExternalStore(bindings.subscribe, bindings.getSnapshot, bindings.getSnapshot);

  useEffect(() => bindings.connect({ window, document }), [bindings]);

  const value = useMemo<TorresAuthContextValue>(() => ({ ...snapshot, ...bindings.actions }), [snapshot, bindings]);

  return (
    <QueryClientProvider client={runtime.queryClient}>
      <TorresAuthContext.Provider value={value}>{children}</TorresAuthContext.Provider>
    </QueryClientProvider>
  );
}
