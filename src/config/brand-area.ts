import { ROUTES, ROUTE_SLUGS } from "@/config/routes";

/** Identidade visual exibida na aba do navegador: cada URL pertence a um dos dois produtos. */
export type BrandArea = "consulta" | "vistoria";

/** Primeiro segmento das telas da Torres Vistoria (acesso, painel da empresa, plataforma e validação de laudo). */
const VISTORIA_ROOTS: ReadonlySet<string> = new Set([
  ROUTE_SLUGS.login,
  ROUTE_SLUGS.forgotPassword,
  ROUTE_SLUGS.resetPassword,
  ROUTE_SLUGS.changePassword,
  ROUTE_SLUGS.vistoria,
  ROUTE_SLUGS.validate,
  ROUTE_SLUGS.dashboard,
  ROUTE_SLUGS.inspections,
  ROUTE_SLUGS.financial,
  ROUTE_SLUGS.reports,
  ROUTE_SLUGS.settings,
  ROUTE_SLUGS.users,
  ROUTE_SLUGS.audit,
  ROUTE_SLUGS.admin,
  // Só no modo Torres (TORRES_FIRST_ACCESS_PATH).
  "primeiro-acesso",
]);

/** Telas do consumidor sob `/consulta`; as demais (`/consulta/nova`, `/consulta/:id`...) ficam no painel da empresa. */
const CONSUMER_ROOTS = [
  ROUTES.consultaApp,
  ROUTES.consultaLogin,
  ROUTES.consultaRegister,
  ROUTES.consultaForgotPassword,
  ROUTES.consultaResetPassword,
];

/** Produto dono da URL. Endereço desconhecido fica com a Torres Consulta, o produto principal do domínio. */
export function getBrandArea(pathname: string): BrandArea {
  const segments = pathname.split("/").filter(Boolean);
  const [root, child] = segments;
  if (!root) return "consulta";
  if (root === ROUTE_SLUGS.consulta && child) {
    return CONSUMER_ROOTS.includes(`/${root}/${child}`) ? "consulta" : "vistoria";
  }
  return VISTORIA_ROOTS.has(root) ? "vistoria" : "consulta";
}
