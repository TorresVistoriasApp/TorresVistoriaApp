import type { ComponentType, ReactElement } from "react";
import { Navigate, Outlet, type RouteObject } from "react-router-dom";
import { ROUTES } from "@/config/routes";
import { AuthLayout } from "@/layouts/auth-layout";
import { PublicLayout } from "@/layouts/public-layout";
import { AdminLayout } from "@/layouts/admin-layout";
import { ProtectedRoute } from "@/routes/guards/protected-route";
import { ConsumerProtectedRoute } from "@/routes/guards/consumer-protected-route";
import { ConsumerInactiveAccountRoute } from "@/routes/guards/consumer-inactive-account-route";
import { PlatformAdminRoute } from "@/routes/guards/platform-admin-route";
import { RequirePasswordChanged } from "@/routes/guards/require-password-changed";
import { RequirePrivilegedMfa, type MfaEnrollScreenProps } from "@/routes/guards/require-privileged-mfa";
import { TenantGuard } from "@/core/tenant/tenant-guard";
import type { ModuleRoutes } from "@/routes/route-contract";
import { PanelRedirect } from "@/routes/panel-redirect";

/**
 * O que muda entre provedores de autenticação. A hierarquia de rotas, os guards
 * e os layouts são os mesmos; quem compõe entrega só estas peças.
 */
export interface AppComposition {
  /** Providers da árvore inteira (com `Outlet`). */
  root: ReactElement;
  modules: readonly ModuleRoutes[];
  /** Shell da área da empresa (com `Outlet`). */
  clientLayout: ReactElement;
  mfaEnrollScreen: ComponentType<MfaEnrollScreenProps>;
  /** Padrão: `TenantGuard`. */
  tenantGuard?: ReactElement;
  /** Ver `ConsumerProtectedRoute`. */
  endInvalidConsumerSession?: () => Promise<void>;
}

export function createAppRoutes({
  root,
  modules,
  clientLayout,
  mfaEnrollScreen,
  tenantGuard = <TenantGuard />,
  endInvalidConsumerSession,
}: AppComposition): RouteObject[] {
  const collect = (area: keyof ModuleRoutes): RouteObject[] => modules.flatMap((module) => module[area] ?? []);

  return [
    {
      element: root,
      children: [
        { path: ROUTES.vistoriaLogin, element: <Navigate to={ROUTES.login} replace /> },

        // Marketing / landing B2C — layout próprio por página.
        { element: <Outlet />, children: collect("marketing") },

        // Área pública — sem sessão.
        { element: <PublicLayout />, children: collect("public") },

        // Área de autenticação — sem sessão, shell mínimo.
        { element: <AuthLayout />, children: collect("auth") },

        // Área administrativa da plataforma — operador do SaaS.
        {
          element: <PlatformAdminRoute />,
          children: [
            {
              element: <RequirePrivilegedMfa enrollScreen={mfaEnrollScreen} />,
              children: [{ element: <AdminLayout />, children: collect("platform") }],
            },
          ],
        },

        // Área autenticada do consumidor (B2C) — sem tenant.
        {
          element: <ConsumerProtectedRoute endInvalidSession={endInvalidConsumerSession} />,
          children: [
            {
              element: <ConsumerInactiveAccountRoute />,
              children: collect("consumer"),
            },
          ],
        },

        // Área autenticada do tenant.
        //
        // `standalone` fica fora do TenantGuard de propósito: trocar senha precisa
        // funcionar mesmo quando a empresa não carregou, senão o usuário fica preso.
        {
          element: <ProtectedRoute />,
          children: [
            ...collect("standalone"),
            {
              element: <RequirePasswordChanged />,
              children: [
                {
                  element: <RequirePrivilegedMfa enrollScreen={mfaEnrollScreen} />,
                  children: [
                    {
                      element: tenantGuard,
                      children: [{ element: clientLayout, children: collect("client") }],
                    },
                  ],
                },
              ],
            },
          ],
        },

        { path: "*", element: <PanelRedirect /> },
      ],
    },
  ];
}
