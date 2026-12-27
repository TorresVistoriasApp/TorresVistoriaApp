import { describe, expect, it } from "vitest";
import { TORRES_FIRST_ACCESS_PATH } from "@/app/torres/torres-routes";
import { getBrandArea } from "@/config/brand-area";
import { ROUTES } from "@/config/routes";

describe("getBrandArea", () => {
  it.each([
    ROUTES.home,
    ROUTES.privacy,
    ROUTES.sobre,
    ROUTES.relatorioExemplo,
    ROUTES.consultaLogin,
    ROUTES.consultaRegister,
    ROUTES.consultaResetPassword,
    ROUTES.consultaApp,
    ROUTES.consultaAppConsultaDetail("1"),
    ROUTES.clienteLogin,
    "/endereco-desconhecido",
  ])("%s → Torres Consulta", (path) => {
    expect(getBrandArea(path)).toBe("consulta");
  });

  it.each([
    ROUTES.login,
    `${ROUTES.login}/`,
    ROUTES.forgotPassword,
    ROUTES.resetPassword,
    ROUTES.vistoriaRegister,
    ROUTES.vistoriaPendingApproval,
    ROUTES.changePassword,
    ROUTES.dashboard,
    ROUTES.inspectionReport("1"),
    ROUTES.financialRevenue,
    ROUTES.reports,
    ROUTES.settingsCompany,
    ROUTES.users,
    ROUTES.audit,
    ROUTES.adminCompanies,
    TORRES_FIRST_ACCESS_PATH,
    ROUTES.validateReport("ABC"),
    // Consulta feita dentro do painel da empresa: o menu é o da Vistoria.
    ROUTES.consultaNew,
    ROUTES.consultaDetail("1"),
  ])("%s → Torres Vistoria", (path) => {
    expect(getBrandArea(path)).toBe("vistoria");
  });
});
