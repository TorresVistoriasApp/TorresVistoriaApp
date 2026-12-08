import { createContext, useContext } from "react";
import type { TorresAuthActions, TorresAuthSnapshot } from "@/app/torres/torres-auth-session";

/**
 * Contexto público do modo Torres (P1.4.3.4c.3): estado do controlador, operação
 * pendente e as operações. Sem senha, token, cookie ou cabeçalhos.
 */
export type TorresAuthContextValue = TorresAuthSnapshot & TorresAuthActions;

export const TorresAuthContext = createContext<TorresAuthContextValue | null>(null);

/** Acesso ao contexto Torres; fora de `TorresAuthProvider` → erro. */
export function useTorresAuth(): TorresAuthContextValue {
  const value = useContext(TorresAuthContext);
  if (!value) throw new Error("useTorresAuth deve ser usado dentro de TorresAuthProvider.");
  return value;
}
