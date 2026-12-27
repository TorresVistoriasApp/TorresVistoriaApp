import type { ReactElement } from "react";
import { Navigate, Outlet, type RouteObject } from "react-router-dom";
import { ROUTE_PATTERNS, ROUTES } from "@/config/routes";
import { TORRES_FIRST_ACCESS_PATH, TORRES_TENANT_SELECTION_PATH } from "@/app/torres/torres-routes";
import { TorresDashboardPage } from "@/app/torres/torres-dashboard-page";
import { TorresInspectionCreatePage } from "@/app/torres/torres-inspection-create-page";
import { TorresInspectionChecklistPage } from "@/app/torres/torres-inspection-checklist-page";
import { TorresInspectionDetailPage } from "@/app/torres/torres-inspection-detail-page";
import { TorresInspectionEditPage } from "@/app/torres/torres-inspection-edit-page";
import { TorresInspectionsPage } from "@/app/torres/torres-inspections-page";
import { TorresInspectionLaudoPage } from "@/app/torres/torres-inspection-laudo-page";
import { TorresInspectionPhotosPage } from "@/app/torres/torres-inspection-photos-page";
import { TorresLaudoValidationPage } from "@/app/torres/torres-laudo-validation-page";
import { TorresRoot } from "@/app/torres/torres-root";
import { TorresSettingsPage } from "@/app/torres/torres-settings-page";
import { TorresTenantGuard, TorresTenantSelectionPage, TorresTenantSwitchLink } from "@/app/torres/torres-tenant-selection";
import { TorresMfaEnrollUnavailableScreen, TorresUnavailablePage } from "@/app/torres/torres-unavailable";
import { TenantAuthLayout } from "@/core/auth/layouts/tenant-auth-layout";
import { AppShell } from "@/layouts/components/app-shell";
import { torresConsultaMarketingRoutes } from "@/modules/torres-consulta/marketing-routes";
import { createAppRoutes } from "@/routes/app-routes";
import { TenantAuthRoute } from "@/routes/guards/tenant-auth-route";
import { lazyRoute, withRouteAccess } from "@/routes/lazy-route";
import type { ModuleRoutes, RouteAccess } from "@/routes/route-contract";

/**
 * Rotas do aplicativo no modo Torres (P1.5.3.3).
 *
 * A hierarquia, os guards e os layouts são os do aplicativo (`createAppRoutes`);
 * aqui só os manifestos. Os caminhos e as permissões são os mesmos dos
 * manifestos originais (conferido por tests/unit/app/torres/torres-app-routes.test.ts),
 * mas este arquivo NUNCA importa aqueles manifestos nem as páginas deles: elas
 * dependem do Supabase. Módulo ainda não integrado → `TorresUnavailablePage`.
 * Ao integrar um módulo, troque só a entrada dele.
 */

const HOME = { to: ROUTES.home, label: "Ir para a página inicial" } as const;
const LOGIN = { to: ROUTES.login, label: "Voltar ao login" } as const;
const SETTINGS = { to: ROUTES.settings, label: "Ver dados disponíveis em Configurações" } as const;

const unavailable = (path: string, title: string, backTo?: { to: string; label: string }, access?: RouteAccess): RouteObject => ({
  path,
  element: withRouteAccess(<TorresUnavailablePage title={title} {...(backTo ? { backTo } : {})} />, access),
});
/** Área da empresa. */
const pending = (path: string, title: string, access?: RouteAccess) => unavailable(path, title, SETTINGS, access);
const redirect = (path: string, to: string): RouteObject => ({ path, element: <Navigate to={to} replace /> });

const CONSULTA_READ: RouteAccess = { anyOf: ["consulta.read.all", "consulta.read.own"] };

const torresAuthRoutes: ModuleRoutes = {
  auth: [
    {
      element: <TenantAuthRoute />,
      children: [
        {
          element: <TenantAuthLayout />,
          children: [
            { path: ROUTES.login, element: lazyRoute(() => import("@/app/torres/torres-login-page"), "TorresLoginPage") },
            unavailable(ROUTES.forgotPassword, "Recuperação de senha", LOGIN),
            unavailable(ROUTES.resetPassword, "Redefinição de senha", LOGIN),
            unavailable(ROUTES.vistoriaRegister, "Cadastro de vistoriador", LOGIN),
            unavailable(ROUTES.vistoriaPendingApproval, "Cadastro em análise", LOGIN),
          ],
        },
        // Fora do layout de login, que monta o conteúdo duas vezes: o segredo e os códigos existem numa tela só.
        { path: TORRES_FIRST_ACCESS_PATH, element: lazyRoute(() => import("@/app/torres/torres-first-access-page"), "TorresFirstAccessPage") },
      ],
    },
  ],
  standalone: [
    { path: TORRES_TENANT_SELECTION_PATH, element: <TorresTenantSelectionPage /> },
    unavailable(ROUTES.changePassword, "Troca de senha", { to: ROUTES.dashboard, label: "Voltar" }),
  ],
};

/** Integrado: Dashboard (P1.7.2), listagem (P1.6.2), detalhe só leitura (P1.6.3), criação (P1.6.4.3), edição (P1.6.4.4), checklist (P1.6.5), fotos (P1.6.7), laudo (P1.6.10) e validação pública do laudo (P1.7.4). As demais telas continuam indisponíveis. */
const torresVistoriaRoutes: ModuleRoutes = {
  public: [{ path: ROUTE_PATTERNS.validateReport, element: <TorresLaudoValidationPage /> }],
  client: [
    { path: ROUTES.dashboard, element: <TorresDashboardPage /> },
    { path: ROUTES.inspections, element: <TorresInspectionsPage /> },
    { path: ROUTES.inspectionNew, element: <TorresInspectionCreatePage /> },
    { path: ROUTE_PATTERNS.inspection, element: <TorresInspectionDetailPage /> },
    { path: ROUTE_PATTERNS.inspectionEdit, element: <TorresInspectionEditPage /> },
    { path: ROUTE_PATTERNS.inspectionPhotos, element: <TorresInspectionPhotosPage /> },
    { path: ROUTE_PATTERNS.inspectionChecklist, element: <TorresInspectionChecklistPage /> },
    { path: ROUTE_PATTERNS.inspectionReport, element: <TorresInspectionLaudoPage /> },
    pending(ROUTES.financial, "Financeiro", { anyOf: ["financial.manage", "financial.read.own"] }),
    pending(ROUTES.financialRevenue, "Receitas", { permission: "financial.manage" }),
    pending(ROUTES.financialExpenses, "Despesas", { permission: "financial.manage" }),
    pending(ROUTES.reports, "Relatórios", { permission: "reports.export" }),
  ],
};

const torresAdminRoutes: ModuleRoutes = {
  client: [
    { path: ROUTES.settings, element: <TorresSettingsPage /> },
    redirect(ROUTES.settingsCompany, ROUTES.settings),
    redirect(ROUTES.settingsProfile, ROUTES.settings),
    pending(ROUTES.users, "Usuários", { permission: "users.manage" }),
    pending(ROUTES.usersPendingRegistrations, "Cadastros pendentes", { permission: "users.manage" }),
    pending(ROUTES.audit, "Auditoria", { permission: "users.manage" }),
    redirect(ROUTES.legacySettingsUsers, ROUTES.users),
    redirect(ROUTES.legacySettingsAudit, ROUTES.audit),
  ],
  platform: [
    redirect(ROUTES.admin, ROUTES.adminCompanies),
    unavailable(ROUTES.adminCompanies, "Empresas"),
    unavailable(ROUTES.adminInspectorRegistrations, "Cadastros de vistoriadores"),
  ],
};

const torresConsultaPendingRoutes: ModuleRoutes = {
  marketing: torresConsultaMarketingRoutes.marketing,
  auth: [
    unavailable(ROUTES.consultaLogin, "Acesso ao Torres Consulta", HOME),
    unavailable(ROUTES.consultaForgotPassword, "Recuperação de senha", HOME),
    unavailable(ROUTES.consultaResetPassword, "Redefinição de senha", HOME),
    unavailable(ROUTES.consultaRegister, "Cadastro no Torres Consulta", HOME),
    redirect(ROUTES.cliente, ROUTES.consultaLogin),
    redirect(ROUTES.clienteLogin, ROUTES.consultaLogin),
    redirect(ROUTES.clienteRegister, ROUTES.consultaRegister),
    redirect(ROUTES.clienteForgotPassword, ROUTES.consultaForgotPassword),
    redirect(ROUTES.clienteResetPassword, ROUTES.consultaResetPassword),
  ],
  consumer: [
    unavailable(ROUTES.consultaApp, "Torres Consulta", HOME),
    unavailable(ROUTES.consultaAppConsultas, "Minhas consultas", HOME),
    unavailable(ROUTE_PATTERNS.consultaAppConsultaDetail, "Consulta", HOME),
    unavailable(ROUTES.consultaAppNovaConsulta, "Nova consulta", HOME),
    unavailable(ROUTES.consultaAppMinhaConta, "Minha conta", HOME),
    redirect(ROUTES.clienteDashboard, ROUTES.consultaApp),
    redirect(ROUTES.clienteConsultas, ROUTES.consultaAppConsultas),
    redirect(ROUTES.clienteProfile, ROUTES.consultaAppMinhaConta),
    redirect(ROUTES.clienteSettings, ROUTES.consultaAppMinhaConta),
  ],
  client: [
    pending(ROUTES.consultaNew, "Nova consulta", { permission: "consulta.create" }),
    pending(ROUTES.consultaHistory, "Histórico de consultas", CONSULTA_READ),
    pending(ROUTES.consultaServices, "Serviços de consulta", CONSULTA_READ),
    pending(ROUTE_PATTERNS.consultaDetail, "Consulta", CONSULTA_READ),
  ],
};

export const TORRES_MODULES: readonly ModuleRoutes[] = [
  torresAuthRoutes,
  torresVistoriaRoutes,
  torresConsultaPendingRoutes,
  torresAdminRoutes,
];

const clientLayout: ReactElement = (
  <AppShell headerActions={<TorresTenantSwitchLink />}>
    <Outlet />
  </AppShell>
);

export function createTorresAppRoutes(): RouteObject[] {
  return createAppRoutes({
    root: <TorresRoot />,
    modules: TORRES_MODULES,
    clientLayout,
    mfaEnrollScreen: TorresMfaEnrollUnavailableScreen,
    tenantGuard: <TorresTenantGuard />,
  });
}
