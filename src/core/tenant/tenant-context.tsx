import { createContext, useContext } from "react";
import type { CompanySettings, TenantCompany } from "@/core/tenant/company-types";

/**
 * Estado do tenant ativo na sessão.
 *
 * A entidade de negócio continua sendo `companies` no banco; este contexto é a
 * API pública de isolamento multi-tenant no frontend.
 */
export interface TenantContextValue {
  tenantId: string | null;
  company: TenantCompany | null;
  settings: CompanySettings | null;
  /** Plano SaaS da empresa (`companies.subscription_plan`). */
  plan: string | null;
  loading: boolean;
  error: string | null;
  refreshTenant: () => Promise<void>;
}

/** Preenchido pelo provedor da composição (Supabase ou Torres). */
export const TenantContext = createContext<TenantContextValue | undefined>(undefined);

export function useTenantContext() {
  const context = useContext(TenantContext);
  if (!context) {
    throw new Error("useTenantContext deve ser usado dentro de TenantProvider");
  }
  return context;
}
