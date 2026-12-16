import { createBrowserRouter } from "react-router-dom";
import { RootLayout } from "@/layouts/root-layout";
import { ClientLayout } from "@/layouts/client-layout";
import { authRoutes } from "@/core/auth/routes";
import { consumerAuthService } from "@/core/auth/services/consumer-auth-service";
import { MfaEnrollScreen } from "@/core/auth/components/mfa-enroll-screen";
import { complianceRoutes } from "@/core/compliance/routes";
import { torresVistoriaRoutes } from "@/modules/torres-vistoria/routes";
import { torresConsultaRoutes } from "@/modules/torres-consulta/routes";
import { adminRoutes } from "@/modules/admin/routes";
import { createAppRoutes } from "@/routes/app-routes";
import type { ModuleRoutes } from "@/routes/route-contract";

/** Roteador do aplicativo com o provedor Supabase. O do modo Torres fica em `src/app/torres`. */
const MODULES: ModuleRoutes[] = [
  authRoutes,
  complianceRoutes,
  torresVistoriaRoutes,
  torresConsultaRoutes,
  adminRoutes,
];

export const router = createBrowserRouter(
  createAppRoutes({
    root: <RootLayout />,
    modules: MODULES,
    clientLayout: <ClientLayout />,
    mfaEnrollScreen: MfaEnrollScreen,
    endInvalidConsumerSession: () => consumerAuthService.signOut(),
  }),
);
