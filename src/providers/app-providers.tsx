import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { ReactQueryDevtools } from "@tanstack/react-query-devtools";
import { SupabaseAuthProvider } from "@/core/auth/supabase/supabase-auth-provider";
import { SupabasePrincipalProvider } from "@/core/auth/supabase/supabase-principal-provider";
import { SupabaseSessionProvider } from "@/core/auth/supabase/supabase-session-provider";
import { UserProvider } from "@/core/auth/user-context";
import { SupabaseTenantProvider } from "@/core/tenant/supabase-tenant-provider";
import { bindCacheClient } from "@/core/cache";
import { PermissionProvider } from "@/core/rbac/permission-context";
import { ErrorBoundary } from "@/core/errors/error-boundary";
import { ToastViewport } from "@/shared/components/toast-viewport";
import { LgpdConsentBanner } from "@/core/compliance/components/lgpd-consent-banner";
import { queryClient } from "@/infra/query/query-client";

bindCacheClient(queryClient);

/** Providers do aplicativo com o provedor Supabase. Os do modo Torres ficam em `src/app/torres`. */
export function AppProviders({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      <SupabaseSessionProvider>
        <SupabasePrincipalProvider>
          <SupabaseAuthProvider>
            <UserProvider>
              <SupabaseTenantProvider>
                <PermissionProvider>
                  <ErrorBoundary>
                    {children}
                    <ToastViewport />
                    <LgpdConsentBanner />
                    {import.meta.env.DEV && <ReactQueryDevtools initialIsOpen={false} />}
                  </ErrorBoundary>
                </PermissionProvider>
              </SupabaseTenantProvider>
            </UserProvider>
          </SupabaseAuthProvider>
        </SupabasePrincipalProvider>
      </SupabaseSessionProvider>
    </QueryClientProvider>
  );
}
