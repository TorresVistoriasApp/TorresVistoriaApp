import { createContext, useContext } from "react";
import type { AuthSession, AuthUser } from "@/core/auth/session-types";

export interface SessionContextValue {
  session: AuthSession | null;
  user: AuthUser | null;
  loading: boolean;
}

/** Preenchido pelo provedor de autenticação da composição (Supabase ou Torres). */
export const SessionContext = createContext<SessionContextValue | undefined>(undefined);

export function useSessionContext() {
  const context = useContext(SessionContext);
  if (!context) {
    throw new Error("useSession deve ser usado dentro de SessionProvider");
  }
  return context;
}

export const useSession = useSessionContext;
