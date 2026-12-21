import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTorresAuthRuntime, TorresAuthProvider, type TorresAuthRuntime } from "@/app/torres";
import {
  CATALOG_PAGE_SIZE,
  catalogPagination,
  catalogRetryAction,
  describeCatalogError,
  formatInspectionTypePrice,
  inspectionTypesQueryOptions,
  TORRES_INSPECTION_TYPES_QUERY_KEY,
} from "@/app/torres/torres-catalog";
import { TorresInspectionTypesCatalog } from "@/app/torres/torres-inspection-types";
import type { TorresAuthPort, TorresSessionResponse, TorresSessionView } from "@/core/auth/torres";
import { UserRole } from "@/core/rbac/roles";
import { TorresApiError, type TorresApiErrorKind, type TorresInspectionTypePage } from "@/infra/torres-api";

/**
 * P1.4.4.2 — catálogo de tipos de vistoria no modo Torres.
 *
 * LIMITAÇÃO (a mesma das etapas anteriores): sem jsdom/Testing Library, nada
 * de clique ou carregamento real no navegador. A lógica está em
 * torres-catalog.ts e é testada direto; a tela é renderizada com
 * react-dom/server, com o cache do React Query preenchido pelo teste quando é
 * preciso mostrar dados. O isolamento entre empresas é garantido no BACKEND e
 * no PostgreSQL (tests/server/inspection-types*.test.ts), não aqui.
 */

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const EXPIRES = { idleExpiresAt: "2026-12-08T20:00:00.000Z", absoluteExpiresAt: "2026-12-09T08:00:00.000Z" };
const member: TorresSessionView = {
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: TENANT_A,
  role: UserRole.INSPECTOR,
  tenantSelectionRequired: false,
  mfaVerified: false,
  ...EXPIRES,
};
const page = (items: TorresInspectionTypePage["items"], meta: Partial<TorresInspectionTypePage["page"]> = {}): TorresInspectionTypePage => ({
  items,
  page: { limit: CATALOG_PAGE_SIZE, offset: 0, total: items.length, ...meta },
});
const TYPES = [
  { id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b", name: "Vistoria Cautelar", price: "350.00", sortOrder: 1 },
  { id: "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c", name: "Vistoria Leilão", price: "1280.50", sortOrder: 2 },
];
const apiError = (kind: TorresApiErrorKind) => new TorresApiError({ kind, status: null, code: `TESTE_${kind}`, path: "/vistoria/inspection-types" });

function fakePort(response: TorresSessionResponse) {
  return {
    getSession: vi.fn(async () => response),
    login: vi.fn(async () => member),
    verifyMfa: vi.fn(),
    switchTenant: vi.fn(async (tenantId: string) => ({ activeTenantId: tenantId, ...EXPIRES })),
    logout: vi.fn(async () => undefined),
  } satisfies TorresAuthPort;
}

const runtimes: TorresAuthRuntime[] = [];
afterEach(() => {
  while (runtimes.length) runtimes.pop()!.dispose();
  vi.unstubAllGlobals();
});

async function authenticatedRuntime() {
  const runtime = createTorresAuthRuntime({ api: fakePort(member) });
  runtimes.push(runtime);
  await runtime.controller.start();
  return runtime;
}
const render = (runtime: TorresAuthRuntime) => renderToStaticMarkup(createElement(TorresAuthProvider, { runtime }, createElement(TorresInspectionTypesCatalog)));

describe("lógica do catálogo", () => {
  it("consulta: chave só com a página (nunca a empresa), limite fixo, sinal repassado, sem nova tentativa automática", async () => {
    const api = { listInspectionTypes: vi.fn(async () => page(TYPES)) };
    const options = inspectionTypesQueryOptions(api, 40);
    expect(options.queryKey).toEqual([...TORRES_INSPECTION_TYPES_QUERY_KEY, { limit: CATALOG_PAGE_SIZE, offset: 40 }]);
    expect(JSON.stringify(options.queryKey)).not.toMatch(/tenant/i);
    expect(options.retry).toBe(false);
    const signal = new AbortController().signal;
    await options.queryFn({ signal });
    expect(api.listInspectionTypes).toHaveBeenCalledWith({ limit: CATALOG_PAGE_SIZE, offset: 40, sort: "sortOrder", signal });
  });

  it("preço em reais a partir do texto com 2 casas", () => {
    expect(formatInspectionTypePrice("350.00").replace(/\s/g, " ")).toBe("R$ 350,00");
    expect(formatInspectionTypePrice("1280.50").replace(/\s/g, " ")).toBe("R$ 1.280,50");
    expect(formatInspectionTypePrice("0.00").replace(/\s/g, " ")).toBe("R$ 0,00");
  });

  it("paginação: posições exibidas, anterior e próxima", () => {
    expect(catalogPagination(page(TYPES, { total: 2 }))).toEqual({ from: 1, to: 2, total: 2, previousOffset: null, nextOffset: null });
    const middle = page(TYPES, { limit: 2, offset: 2, total: 7 });
    expect(catalogPagination(middle)).toEqual({ from: 3, to: 4, total: 7, previousOffset: 0, nextOffset: 4 });
    expect(catalogPagination(page([], { offset: 20, total: 3 }))).toMatchObject({ from: 0, to: 20, previousOffset: 0, nextOffset: null });
  });

  it("erros: mensagens sem detalhe técnico; sessão inválida revalida, o resto tenta de novo", () => {
    expect(describeCatalogError(apiError("unauthorized"))).toBe("Sua sessão não é mais válida.");
    expect(describeCatalogError(apiError("forbidden"))).toBe("Seu acesso não permite ver o catálogo desta empresa.");
    expect(describeCatalogError(apiError("server"))).toBe("Não foi possível carregar os tipos de vistoria. Tente novamente.");
    expect(describeCatalogError(apiError("server"))).not.toContain("TESTE_");
    expect(catalogRetryAction(apiError("unauthorized"))).toBe("revalidate");
    expect(catalogRetryAction(apiError("network"))).toBe("refetch");
  });
});

describe("catálogo em Configurações (react-dom/server)", () => {
  it("renderização inicial: só o carregamento, sem requisição durante a renderização", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const markup = render(await authenticatedRuntime());
    expect(markup).toMatch(/<h2[^>]*>Tipos de vistoria<\/h2>/);
    expect(markup).toContain("Carregando tipos de vistoria…");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("com dados no cache: lista nome e preço, posição e botões de página", async () => {
    const runtime = await authenticatedRuntime();
    runtime.queryClient.setQueryData(inspectionTypesQueryOptions({ listInspectionTypes: vi.fn() }, 0).queryKey, page(TYPES, { total: 25 }));
    const markup = render(runtime).replace(/\s/g, " ");
    expect(markup).toContain("Vistoria Cautelar · R$ 350,00");
    expect(markup).toContain("Vistoria Leilão · R$ 1.280,50");
    expect(markup).toMatch(/Mostrando (<!-- -->)?1(<!-- -->)?–(<!-- -->)?2(<!-- -->)? de (<!-- -->)?25/);
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Anterior<\/button>/);
    expect(markup).toMatch(/<button(?![^>]*disabled="")[^>]*>Próxima<\/button>/);
  });

  it("catálogo vazio: mensagem explícita", async () => {
    const runtime = await authenticatedRuntime();
    runtime.queryClient.setQueryData(inspectionTypesQueryOptions({ listInspectionTypes: vi.fn() }, 0).queryKey, page([], { total: 0 }));
    expect(render(runtime)).toContain("Nenhum tipo de vistoria ativo cadastrado para esta empresa.");
  });

  it("troca de empresa: a fronteira limpa o cache, e a área nova não mostra o catálogo anterior", async () => {
    const runtime = await authenticatedRuntime();
    runtime.queryClient.setQueryData(inspectionTypesQueryOptions({ listInspectionTypes: vi.fn() }, 0).queryKey, page(TYPES));
    expect(render(runtime)).toContain("Vistoria Cautelar");
    await runtime.controller.switchTenant("22222222-2222-4222-8222-222222222222");
    expect(runtime.queryClient.getQueryData([...TORRES_INSPECTION_TYPES_QUERY_KEY, { limit: CATALOG_PAGE_SIZE, offset: 0 }])).toBeUndefined();
    expect(render(runtime)).not.toContain("Vistoria Cautelar");
  });
});
