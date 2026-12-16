import { Navigate } from "react-router-dom";
import { ROUTES } from "@/config/routes";
import { lazyRoute } from "@/routes/lazy-route";
import { PanelRedirect } from "@/routes/panel-redirect";
import type { ModuleRoutes } from "@/routes/route-contract";

/** Páginas institucionais: sem sessão e sem backend, iguais para todos os provedores. */
export const torresConsultaMarketingRoutes: ModuleRoutes = {
  marketing: [
    {
      path: ROUTES.consultaLanding,
      element: lazyRoute(() => import("@/modules/torres-consulta/pages/landing-page"), "LandingPage"),
    },
    { path: ROUTES.consulta, element: <PanelRedirect entry="consulta" /> },
    {
      path: ROUTES.relatorioExemplo,
      element: lazyRoute(
        () => import("@/modules/torres-consulta/pages/marketing/sample-report-page"),
        "SampleReportPage",
      ),
    },
    {
      path: ROUTES.sobre,
      element: lazyRoute(
        () => import("@/modules/torres-consulta/pages/marketing/about-page"),
        "AboutPage",
      ),
    },
    {
      path: ROUTES.ajuda,
      element: lazyRoute(
        () => import("@/modules/torres-consulta/pages/marketing/help-page"),
        "HelpPage",
      ),
    },
    {
      path: ROUTES.contato,
      element: lazyRoute(
        () => import("@/modules/torres-consulta/pages/marketing/contact-page"),
        "ContactPage",
      ),
    },
    {
      path: ROUTES.comoFunciona,
      element: lazyRoute(
        () => import("@/modules/torres-consulta/pages/marketing/how-it-works-page"),
        "HowItWorksPage",
      ),
    },
    {
      path: ROUTES.privacy,
      element: lazyRoute(
        () => import("@/modules/torres-consulta/pages/marketing/privacy-page"),
        "PrivacyPage",
      ),
    },
    {
      path: ROUTES.termos,
      element: lazyRoute(
        () => import("@/modules/torres-consulta/pages/marketing/terms-page"),
        "TermsPage",
      ),
    },
    {
      path: ROUTES.lgpd,
      element: lazyRoute(
        () => import("@/modules/torres-consulta/pages/marketing/lgpd-page"),
        "LgpdPage",
      ),
    },
    {
      path: ROUTES.cookies,
      element: lazyRoute(
        () => import("@/modules/torres-consulta/pages/marketing/cookies-page"),
        "CookiesPage",
      ),
    },
    { path: ROUTES.faq, element: <Navigate to={ROUTES.ajuda} replace /> },
  ],
};
