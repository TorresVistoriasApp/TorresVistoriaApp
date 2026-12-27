import { createElement, isValidElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createMemoryRouter, matchRoutes, Navigate, RouterProvider, type RouteObject } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTorresAuthRuntime, TorresAuthProvider, type TorresAuthRuntime } from "@/app/torres";
import { createTorresAppRoutes, TORRES_MODULES } from "@/app/torres/torres-app-routes";
import { TorresAppSessionProviders } from "@/app/torres/torres-app-session";
import { TORRES_FIRST_ACCESS_PATH, TORRES_TENANT_SELECTION_PATH } from "@/app/torres/torres-routes";
import { ROUTES } from "@/config/routes";
import { authRoutes } from "@/core/auth/routes";
import type { TorresAuthPort, TorresSessionView } from "@/core/auth/torres";
import { RequireAnyPermission, RequirePermission } from "@/core/rbac/components/require-permission";
import { UserRole } from "@/core/rbac/roles";
import { INSPECTION_CONTENT_FIELDS, type TorresIdentity } from "@/infra/torres-api";
import { adminRoutes } from "@/modules/admin/routes";
import { torresConsultaRoutes } from "@/modules/torres-consulta/routes";
import { torresVistoriaRoutes } from "@/modules/torres-vistoria/routes";
import type { ModuleRoutes } from "@/routes/route-contract";

/**
 * P1.5.3.3 — o modo Torres oferece as MESMAS rotas e permissões do aplicativo.
 * Os manifestos originais são importados só aqui, para comparação.
 */

const AREAS = ["marketing", "public", "auth", "platform", "consumer", "standalone", "client"] as const;

interface FlatRoute {
  path: string;
  permissions: string[];
  redirectTo: string | null;
}

function flatten(routes: RouteObject[], base = ""): FlatRoute[] {
  return routes.flatMap((route) => {
    const path = route.path?.startsWith("/") ? route.path : [base, route.path].filter(Boolean).join("/");
    if (route.children) return flatten(route.children, path);
    const element = route.element;
    let permissions: string[] = [];
    let redirectTo: string | null = null;
    if (isValidElement(element)) {
      const { type, props } = element as ReactElement<{ permission?: string; permissions?: string[]; to?: string }>;
      if (type === RequirePermission) permissions = [props.permission!];
      if (type === RequireAnyPermission) permissions = props.permissions!.map((name) => `?${name}`);
      if (type === Navigate) redirectTo = props.to!;
    }
    return [{ path: path.startsWith("/") ? path : `/${path}`, permissions, redirectTo }];
  });
}
const area = (modules: readonly ModuleRoutes[], name: (typeof AREAS)[number]) =>
  flatten(modules.flatMap((module) => module[name] ?? [])).sort((a, b) => a.path.localeCompare(b.path));

describe("paridade com os manifestos do aplicativo", () => {
  const original = [authRoutes, torresVistoriaRoutes, torresConsultaRoutes, adminRoutes];
  const settingsRedirects: string[] = [ROUTES.settingsCompany, ROUTES.settingsProfile]; // na origem, a página só redireciona

  it.each(AREAS)("área %s: mesmos caminhos, permissões e redirecionamentos", (name) => {
    const torres = area(TORRES_MODULES, name).filter((route) => !([TORRES_TENANT_SELECTION_PATH, TORRES_FIRST_ACCESS_PATH] as string[]).includes(route.path));
    const expected = area(original, name);
    expect(expected.length).toBeGreaterThan(0);
    expect(torres.map((route) => (settingsRedirects.includes(route.path) ? { ...route, redirectTo: null } : route))).toEqual(expected);
  });

  it("só duas rotas a mais: a seleção de empresa, que exige sessão, e o primeiro acesso, na área de login", () => {
    expect(area(TORRES_MODULES, "standalone").map((route) => route.path)).toContain(TORRES_TENANT_SELECTION_PATH);
    expect(area(TORRES_MODULES, "auth").map((route) => route.path)).toContain(TORRES_FIRST_ACCESS_PATH);
    const originals = AREAS.flatMap((name) => area(original, name).map((route) => route.path));
    expect(originals).not.toContain(TORRES_FIRST_ACCESS_PATH);
    const extra = AREAS.flatMap((name) => area(TORRES_MODULES, name).map((route) => route.path)).filter((path) => !originals.includes(path));
    expect(extra.sort()).toEqual([TORRES_FIRST_ACCESS_PATH, TORRES_TENANT_SELECTION_PATH].sort());
  });
});

const TENANT = "11111111-1111-4111-8111-111111111111";
const ACCOUNT = "33333333-3333-4333-8333-333333333333";
const member = (role: UserRole): TorresSessionView => ({
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: TENANT,
  role,
  tenantSelectionRequired: false,
  mfaVerified: false,
  idleExpiresAt: "2026-12-16T20:00:00.000Z",
  absoluteExpiresAt: "2026-12-17T08:00:00.000Z",
});
const identity = (role: UserRole): TorresIdentity => ({
  account: { id: ACCOUNT, email: "conta@exemplo.test", name: null },
  tenant: { id: TENANT, displayName: "Empresa Alfa", role },
});

const runtimes: TorresAuthRuntime[] = [];
afterEach(() => {
  while (runtimes.length) runtimes.pop()!.dispose();
  vi.unstubAllGlobals();
});

/** Renderização inicial (sem efeitos: `Navigate` aparece como tela vazia). */
async function renderAt(path: string, role: UserRole | null) {
  const fetchMock = vi.fn();
  vi.stubGlobal("fetch", fetchMock);
  const session = role ? member(role) : ({ authenticated: false } as const);
  const port = {
    getSession: vi.fn(async () => session),
    login: vi.fn(),
    switchTenant: vi.fn(),
    logout: vi.fn(),
  } as unknown as TorresAuthPort;
  const runtime = createTorresAuthRuntime({ api: port });
  runtimes.push(runtime);
  await runtime.controller.start();
  const router = createMemoryRouter(createTorresAppRoutes(), { initialEntries: [path] });
  const markup = renderToStaticMarkup(
    createElement(
      TorresAuthProvider,
      { runtime },
      createElement(
        TorresAppSessionProviders,
        { current: role ? { session: member(role), identity: identity(role) } : null, children: createElement(RouterProvider, { router }) },
      ),
    ),
  );
  router.dispose();
  expect(fetchMock).not.toHaveBeenCalled();
  return markup;
}

describe("aplicativo completo no modo Torres (react-dom/server)", () => {
  it.each([
    [ROUTES.financial, "Financeiro"],
    [ROUTES.reports, "Relatórios"],
    [ROUTES.users, "Usuários"],
    [ROUTES.audit, "Auditoria"],
  ])("%s: shell do aplicativo com aviso de indisponibilidade", async (path, title) => {
    const markup = await renderAt(path, UserRole.SUPER_ADMIN);
    expect(markup).toContain("Ainda não disponível no modo Torres");
    expect(markup).toMatch(new RegExp(`<h1[^>]*>${title}</h1>`));
    // Menu completo, empresa e conta reais.
    for (const label of ["Dashboard", "Vistorias", "Relatórios", "Financeiro", "Usuários", "Configurações"]) expect(markup).toContain(label);
    expect(markup).toContain("Empresa Alfa");
    expect(markup).toContain("conta@exemplo.test");
  });

  it.each([
    [UserRole.SUPER_ADMIN, "Empresa", "Total vistorias"],
    [UserRole.INSPECTOR, "Pessoal", "Suas vistorias"],
  ])("Dashboard (%s): integrado (P1.7.2), com os blocos carregando e receita indisponível", async (role, badge, total) => {
    const markup = await renderAt(ROUTES.dashboard, role);
    expect(markup).toMatch(/<h1[^>]*>Dashboard<\/h1>/);
    for (const text of [badge, total, "Visão mensal", "Vistorias por marca", "Carregando gráfico...", "Receitas ainda não estão disponíveis no modo Torres."]) {
      expect(markup).toContain(text);
    }
    expect(markup).not.toContain("Ainda não disponível no modo Torres");
  });

  it.each([
    [UserRole.SUPER_ADMIN, "Vistorias da empresa."],
    [UserRole.INSPECTOR, "Vistorias sob sua responsabilidade."],
  ])("Vistorias (%s): listagem integrada, com filtros e carregamento", async (role, description) => {
    const markup = await renderAt(ROUTES.inspections, role);
    expect(markup).toMatch(/<h1[^>]*>Vistorias<\/h1>/);
    expect(markup).toContain(description);
    expect(markup).toMatch(new RegExp(`<a[^>]*href="${ROUTES.inspectionNew}"`));
    for (const text of ["Não arquivadas", "Começo da placa", "Nome do cliente", "Carregando vistorias…"]) expect(markup).toContain(text);
    expect(markup).not.toContain("Ainda não disponível no modo Torres");
  });

  it("nova vistoria: formulário integrado, com os 20 campos vazios e o catálogo carregando", async () => {
    const markup = await renderAt(ROUTES.inspectionNew, UserRole.INSPECTOR);
    expect(markup).toMatch(/<h1[^>]*>Nova vistoria<\/h1>/);
    for (const text of ["Dados da vistoria", "Cliente", "Veículo", "Carregando tipos…", "Cancelar", "Criar vistoria"]) expect(markup).toContain(text);
    const form = /<form[\s\S]*<\/form>/.exec(markup)![0];
    const names = [...form.matchAll(/<(?:input|select)[^>]*\bname="([^"]+)"/g)].map((match) => match[1]);
    expect(names.sort()).toEqual([...INSPECTION_CONTENT_FIELDS].sort());
    expect(form).not.toMatch(/value="[^"]+"[^>]*name=|N\/A/);
    expect(markup).not.toContain("Ainda não disponível no modo Torres");
  });

  it("detalhe da vistoria: página integrada, com retorno à listagem", async () => {
    const markup = await renderAt(ROUTES.inspection("6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b"), UserRole.INSPECTOR);
    expect(markup).toContain("Carregando vistoria…");
    expect(markup).toMatch(new RegExp(`<a[^>]*href="${ROUTES.inspections}"[^>]*>.*?Voltar para Vistorias`));
    expect(markup).not.toContain("Ainda não disponível no modo Torres");
  });

  it("edição da vistoria: página integrada; nada editável antes de os dados chegarem", async () => {
    const id = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
    const markup = await renderAt(ROUTES.inspectionEdit(id), UserRole.INSPECTOR);
    expect(markup).toContain("Carregando vistoria…");
    expect(markup).toMatch(new RegExp(`<a[^>]*href="${ROUTES.inspection(id)}"[^>]*>.*?Voltar para a vistoria`));
    expect(markup).not.toMatch(/<form|Ainda não disponível no modo Torres/);
  });

  it("permissões valem também para módulos indisponíveis: vistoriador não abre Usuários", async () => {
    const markup = await renderAt(ROUTES.users, UserRole.INSPECTOR);
    expect(markup).not.toMatch(/<h1[^>]*>Usuários<\/h1>/);
  });

  it("Configurações: dados reais da sessão e catálogo; o que falta aparece como não informado", async () => {
    const markup = await renderAt(ROUTES.settings, UserRole.INSPECTOR);
    expect(markup).toContain("Empresa Alfa");
    expect(markup).toContain("Não informado");
    expect(markup).toContain("Tipos de vistoria");
    expect(markup).not.toContain("Ainda não disponível no modo Torres");
  });

  it("sem sessão: nada da área da empresa nem da plataforma é renderizado", async () => {
    for (const path of [ROUTES.dashboard, ROUTES.settings, ROUTES.adminCompanies, TORRES_TENANT_SELECTION_PATH, ROUTES.changePassword]) {
      expect(await renderAt(path, null), path).not.toMatch(/Ainda não disponível|Configurações|Seleção de empresa|Sair/);
    }
  });

  it.each([
    ["sem sessão", null],
    ["com sessão", UserRole.INSPECTOR],
  ] as const)("validação pública do laudo (%s): página integrada (P1.7.4), pública e carregando", async (_label, role) => {
    const markup = await renderAt(ROUTES.validateReport("TV-K7M2-9XQH-4NWP"), role);
    expect(markup).toContain('data-testid="laudo-validation"');
    expect(markup).toContain('data-state="loading"');
    expect(markup).toContain("Verificando laudo...");
    expect(markup).not.toContain("Ainda não disponível no modo Torres");
    // Página pública: nada da área da empresa.
    expect(markup).not.toMatch(/Configurações|Sair|conta@exemplo\.test/);
  });

  it("membro de empresa não entra na área da plataforma", async () => {
    expect(await renderAt(ROUTES.adminCompanies, UserRole.SUPER_ADMIN)).not.toContain("Painel da plataforma");
  });

  it("toda rota conhecida casa com a árvore (nenhuma cai no redirecionamento genérico)", () => {
    const routes = createTorresAppRoutes();
    for (const name of AREAS) {
      for (const { path } of area(TORRES_MODULES, name)) {
        const match = matchRoutes(routes, path.replace(/:\w+/g, "x"));
        expect(match?.at(-1)?.route.path, path).not.toBe("*");
      }
    }
  });
});

