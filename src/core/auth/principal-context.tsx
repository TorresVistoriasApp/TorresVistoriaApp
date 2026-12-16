import { createContext, useContext } from "react";
import type { getPrincipalType, PrincipalResolution } from "@/core/auth/principal";

export interface PrincipalContextValue {
  resolution: PrincipalResolution;
  principalType: ReturnType<typeof getPrincipalType>;
  loading: boolean;
  isPlatformAdmin: boolean;
  isTenantMember: boolean;
  isCustomer: boolean;
  refreshIdentity: () => Promise<void>;
}

/** Preenchido pelo provedor de autenticação da composição (Supabase ou Torres). */
export const PrincipalContext = createContext<PrincipalContextValue | undefined>(undefined);

export function usePrincipal(): PrincipalContextValue {
  const context = useContext(PrincipalContext);
  if (!context) {
    throw new Error("usePrincipal deve ser usado dentro de PrincipalProvider");
  }
  return context;
}
