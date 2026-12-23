import { readFileSync } from "node:fs";
import path from "node:path";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  dashboardBrandsQueryOptions,
  dashboardMonthlyQueryOptions,
  dashboardScopeLabels,
  dashboardStatValues,
  dashboardSummaryQueryOptions,
  dashboardYear,
  defaultMonthlyWindowStart,
  delayUntilNextYear,
  describeDashboardError,
  describeRecentInspection,
  isMonthlyEmpty,
  MAX_TIMEOUT_DELAY,
  monthlyChartPoints,
  recentInspectionsQueryOptions,
  REVENUE_UNAVAILABLE,
  shiftMonthlyWindow,
  TORRES_DASHBOARD_QUERY_KEY,
} from "@/app/torres/torres-dashboard";
import { TorresDashboardView, type TorresDashboardViewProps } from "@/app/torres/torres-dashboard-page";
import { TORRES_INSPECTIONS_QUERY_KEY } from "@/app/torres/torres-inspections";
import {
  TorresApiError,
  type TorresApiErrorKind,
  type TorresDashboardBrands,
  type TorresDashboardMonthly,
  type TorresDashboardSummary,
  type TorresInspectionSummary,
} from "@/infra/torres-api";

/** P1.7.2 — Dashboard no modo Torres: consultas, lógica e tela (react-dom/server; o projeto não tem jsdom). */

const SUMMARY: TorresDashboardSummary = { scope: "TENANT", inspections: { total: 1234, draft: 3, completed: 1230, archived: 1 } };
const months = (year: number, counts: Record<number, number> = {}) =>
  Array.from({ length: 12 }, (_, i) => ({ month: `${year}-${String(i + 1).padStart(2, "0")}`, inspections: counts[i + 1] ?? 0 }));
const monthly = (year: number, counts: Record<number, number> = {}, scope: "TENANT" | "OWN" = "TENANT"): TorresDashboardMonthly => ({ scope, year, months: months(year, counts) });
const BRANDS: TorresDashboardBrands = { scope: "TENANT", items: [{ brand: "Fiat", count: 3 }, { brand: "Volkswagen", count: 2 }], others: 0, unknown: 1, total: 6 };
const INSPECTION: TorresInspectionSummary = {
  id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b",
  number: 42,
  status: "COMPLETED",
  inspectionTypeId: null,
  responsibleAccountId: "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c",
  inspectionDate: "2026-01-01",
  clientName: "Ana",
  plate: "ABC1D23",
  brand: "Fiat",
  model: "Argo",
  situation: null,
  createdAt: "2026-01-01T12:00:00.000Z",
  updatedAt: "2026-01-01T12:00:00.000Z",
};
const apiError = (kind: TorresApiErrorKind) => new TorresApiError({ kind, status: null, code: `TESTE_${kind}`, path: "/vistoria/dashboard/summary" });

const block = <T,>(data: T | undefined, error: unknown = null) => ({ data, error, onRetry: vi.fn() });
const props = (overrides: Partial<TorresDashboardViewProps> = {}): TorresDashboardViewProps => ({
  scope: "TENANT",
  canCreate: true,
  year: 2026,
  summary: block(SUMMARY),
  monthly: block(monthly(2026, { 1: 2, 12: 1 })),
  brands: block(BRANDS),
  recent: block([INSPECTION]),
  windowStart: 0,
  onWindow: vi.fn(),
  ...overrides,
});
const render = (overrides: Partial<TorresDashboardViewProps> = {}) =>
  renderToStaticMarkup(createElement(MemoryRouter, null, createElement(TorresDashboardView, props(overrides))));

const clients: QueryClient[] = [];
afterEach(() => {
  while (clients.length) clients.pop()!.clear();
  vi.useRealTimers();
});
const queryClient = () => {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 60_000, retry: 1, refetchOnWindowFocus: false } } });
  clients.push(client);
  return client;
};

describe("consultas", () => {
  it("chaves sob o prefixo das vistorias (as mutações existentes atualizam o Dashboard); nunca empresa nem responsável", () => {
    const api = { getSummary: vi.fn(), getMonthly: vi.fn(), getBrands: vi.fn(), listInspections: vi.fn() };
    const keys = [
      dashboardSummaryQueryOptions(api).queryKey,
      dashboardMonthlyQueryOptions(api, 2026).queryKey,
      dashboardBrandsQueryOptions(api).queryKey,
      recentInspectionsQueryOptions(api).queryKey,
    ];
    expect(keys).toEqual([
      ["torres", "vistoria", "inspections", "dashboard", "summary"],
      ["torres", "vistoria", "inspections", "dashboard", "monthly", 2026],
      ["torres", "vistoria", "inspections", "dashboard", "brands"],
      ["torres", "vistoria", "inspections", "dashboard", "recent", { limit: 5 }],
    ]);
    for (const key of keys) {
      expect(key.slice(0, 3)).toEqual([...TORRES_INSPECTIONS_QUERY_KEY]);
      expect(JSON.stringify(key)).not.toMatch(/tenant|account|responsible/i);
    }
    expect(dashboardSummaryQueryOptions(api).retry).toBe(false);
  });

  it("sinal repassado; últimas vistorias: 5 mais recentes da listagem, sem filtros", async () => {
    const api = {
      getSummary: vi.fn(async () => SUMMARY),
      getMonthly: vi.fn(async () => monthly(2026)),
      getBrands: vi.fn(async () => BRANDS),
      listInspections: vi.fn(async () => ({ items: [INSPECTION], page: { limit: 5, offset: 0, total: 1 } })),
    };
    const signal = new AbortController().signal;
    await dashboardSummaryQueryOptions(api).queryFn({ signal });
    await dashboardMonthlyQueryOptions(api, 2026).queryFn({ signal });
    await dashboardBrandsQueryOptions(api).queryFn({ signal });
    expect(await recentInspectionsQueryOptions(api).queryFn({ signal })).toEqual([INSPECTION]);
    expect(api.getSummary).toHaveBeenCalledWith({ signal });
    expect(api.getMonthly).toHaveBeenCalledWith(2026, { signal });
    expect(api.getBrands).toHaveBeenCalledWith({ signal });
    expect(api.listInspections).toHaveBeenCalledWith({ limit: 5, offset: 0, sort: "createdAt", signal });
  });

  it("sem requisições duplicadas: vários observadores do mesmo indicador → uma chamada", async () => {
    const client = queryClient();
    const api = { getSummary: vi.fn(async () => SUMMARY) };
    const observers = [1, 2, 3].map(() => new QueryObserver(client, dashboardSummaryQueryOptions(api)));
    const results = observers.map((observer) => new Promise((resolve) => observer.subscribe((result) => result.data && resolve(result.data))));
    expect(await Promise.all(results)).toEqual([SUMMARY, SUMMARY, SUMMARY]);
    expect(api.getSummary).toHaveBeenCalledTimes(1);
    // Dado novo dentro do staleTime: remontar não pede de novo.
    await client.fetchQuery(dashboardSummaryQueryOptions(api));
    expect(api.getSummary).toHaveBeenCalledTimes(1);
  });

  it("troca de ano: nova chave e nova chamada; nada do ano anterior aparece no novo; voltar usa o cache", async () => {
    const client = queryClient();
    const api = { getMonthly: vi.fn(async (year: number) => monthly(year, { 1: year - 2000 })) };
    const observer = new QueryObserver(client, dashboardMonthlyQueryOptions(api, 2026));
    const seen: Array<number | undefined> = [];
    const unsubscribe = observer.subscribe((result) => seen.push(result.data?.year));
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.year).toBe(2026));
    observer.setOptions(dashboardMonthlyQueryOptions(api, 2027));
    expect(observer.getCurrentResult().data).toBeUndefined(); // sem dado do ano anterior enquanto o novo carrega
    await vi.waitFor(() => expect(observer.getCurrentResult().data?.year).toBe(2027));
    observer.setOptions(dashboardMonthlyQueryOptions(api, 2026));
    expect(observer.getCurrentResult().data?.year).toBe(2026);
    unsubscribe();
    expect(api.getMonthly.mock.calls.map(([year]) => year)).toEqual([2026, 2027]);
    expect(seen.filter((year) => year !== undefined)).toEqual(expect.arrayContaining([2026, 2027]));
  });

  it("invalidar o prefixo das vistorias (como criar/editar/concluir fazem) invalida o Dashboard", async () => {
    const client = queryClient();
    const api = { getSummary: vi.fn(async () => SUMMARY), getBrands: vi.fn(async () => BRANDS) };
    await client.fetchQuery(dashboardSummaryQueryOptions(api));
    await client.fetchQuery(dashboardBrandsQueryOptions(api));
    await client.invalidateQueries({ queryKey: TORRES_INSPECTIONS_QUERY_KEY });
    for (const query of client.getQueryCache().findAll({ queryKey: TORRES_DASHBOARD_QUERY_KEY })) expect(query.state.isInvalidated).toBe(true);
  });
});

describe("ano e janela do gráfico", () => {
  it("ano do aparelho, limitado à faixa do backend", () => {
    expect(dashboardYear(new Date(2026, 11, 31, 23, 59))).toBe(2026);
    expect(dashboardYear(new Date(2027, 0, 1, 0, 0))).toBe(2027);
    expect(dashboardYear(new Date(1995, 5, 1))).toBe(2000);
    expect(dashboardYear(new Date(2150, 5, 1))).toBe(2100);
  });

  it("espera até o próximo 1º de janeiro, limitada ao máximo de setTimeout", () => {
    expect(delayUntilNextYear(new Date(2026, 11, 31, 23, 59, 0))).toBe(60_000);
    expect(delayUntilNextYear(new Date(2026, 0, 1))).toBe(MAX_TIMEOUT_DELAY);
  });

  it("janela inicial: semestre atual no ano corrente; primeiro semestre nos demais; navegação dentro dos 12 meses", () => {
    expect(defaultMonthlyWindowStart(new Date(2026, 2, 1), 2026)).toBe(0);
    expect(defaultMonthlyWindowStart(new Date(2026, 8, 1), 2026)).toBe(6);
    expect(defaultMonthlyWindowStart(new Date(2026, 8, 1), 2025)).toBe(0);
    expect(shiftMonthlyWindow(0, "next")).toBe(6);
    expect(shiftMonthlyWindow(6, "next")).toBe(6);
    expect(shiftMonthlyWindow(6, "prev")).toBe(0);
    expect(shiftMonthlyWindow(0, "prev")).toBe(0);
  });
});

describe("apresentação: números da API, sem cálculo próprio", () => {
  it("cartões: total e em andamento (rascunhos) como vieram; receita indisponível, nunca zero", () => {
    expect(dashboardStatValues(SUMMARY)).toEqual({ total: "1.234", pending: "3", revenue: REVENUE_UNAVAILABLE });
    expect(dashboardStatValues(undefined).revenue).toBe(REVENUE_UNAVAILABLE);
  });

  it("série mensal no formato do gráfico original, sem receita", () => {
    const points = monthlyChartPoints(monthly(2026, { 3: 5 }));
    expect(points).toHaveLength(12);
    expect(points[2]).toEqual({ month: "2026-03", count: 5 });
    expect(points.every((point) => !("revenue" in point))).toBe(true);
    expect(isMonthlyEmpty(monthly(2026))).toBe(true);
    expect(isMonthlyEmpty(monthly(2026, { 12: 1 }))).toBe(false);
  });

  it("rótulos pelo escopo da API", () => {
    expect(dashboardScopeLabels("TENANT")).toMatchObject({ badge: "Empresa", total: "Total vistorias", recentTitle: "Últimas vistorias da empresa" });
    expect(dashboardScopeLabels("OWN")).toMatchObject({ badge: "Pessoal", total: "Suas vistorias", recentTitle: "Suas últimas vistorias" });
  });

  it('últimas vistorias: vazio vira "Não informado"; a data não muda com o fuso', () => {
    expect(describeRecentInspection(INSPECTION)).toEqual({ number: "#42", vehicle: "Fiat Argo", plate: "ABC1D23", client: "Ana", date: "01/01/2026" });
    expect(describeRecentInspection({ ...INSPECTION, brand: null, model: null, plate: null, clientName: null, inspectionDate: null })).toMatchObject({
      vehicle: "Não informado",
      plate: "Não informado",
      client: "Não informado",
      date: "Não informado",
    });
  });

  it("erros: mensagem própria, sem detalhe técnico", () => {
    expect(describeDashboardError(apiError("forbidden"))).toBe("Seu acesso não permite ver os indicadores desta empresa.");
    expect(describeDashboardError(apiError("network"))).toMatch(/conexão/);
    expect(describeDashboardError(apiError("rate_limited"))).toMatch(/Muitas requisições/);
    expect(describeDashboardError(apiError("invalid_response"))).toBe("Não foi possível carregar os indicadores. Tente novamente.");
    expect(describeDashboardError(new Error("SELECT boom"))).not.toMatch(/SELECT/);
  });
});

describe("tela (react-dom/server)", () => {
  it("dados: indicadores, gráficos, marcas e últimas vistorias com link para o detalhe", () => {
    const markup = render();
    expect(markup).toMatch(/<h1[^>]*>Dashboard<\/h1>/);
    for (const text of ["Empresa", "Total vistorias", "1.234", "Em andamento", "Faturamento (ano)", REVENUE_UNAVAILABLE, "Visão mensal", "Vistorias por marca"]) {
      expect(markup).toContain(text);
    }
    expect(markup).toContain("Últimas vistorias da empresa");
    expect(markup).toMatch(new RegExp(`href="/vistorias/${INSPECTION.id}"`));
    expect(markup).toContain("#42");
    expect(markup).toContain("Fiat Argo");
    expect(markup).not.toContain("Seu painel pessoal");
    expect(markup).not.toMatch(/R\$\s?0,00|Lucro líquido/);
  });

  it("escopo OWN da API: textos pessoais e aviso do painel pessoal", () => {
    const markup = render({ scope: "OWN", summary: block({ ...SUMMARY, scope: "OWN" }) });
    for (const text of ["Pessoal", "Suas vistorias", "Suas em andamento", "Seu faturamento (ano)", "Seu painel pessoal", "Suas últimas vistorias"]) {
      expect(markup).toContain(text);
    }
    expect(markup).not.toContain("Total vistorias");
  });

  it("carregando: cartões e gráficos em carregamento, sem números", () => {
    const markup = render({ summary: block(undefined), monthly: block(undefined), brands: block(undefined), recent: block(undefined) });
    expect(markup).toContain("Carregando gráfico...");
    expect(markup).not.toContain("1.234");
    expect(markup).not.toContain("Nenhuma vistoria encontrada");
    expect(markup).not.toContain('role="alert"');
  });

  it("erro em cada bloco: mensagem e nova tentativa, sem dado antigo", () => {
    const markup = render({
      summary: block(undefined, apiError("network")),
      monthly: block(undefined, apiError("unavailable")),
      brands: block(undefined, apiError("forbidden")),
      recent: block(undefined, apiError("invalid_response")),
    });
    expect(markup.match(/role="alert"/g)).toHaveLength(4);
    expect(markup.match(/Tentar novamente/g)).toHaveLength(4);
    expect(markup).toContain("Seu acesso não permite ver os indicadores desta empresa.");
    expect(markup).not.toContain("1.234");
  });

  it("sem dados: ano sem vistorias, sem marcas, só sem marca informada e sem vistorias recentes", () => {
    const empty = render({
      summary: block({ scope: "TENANT", inspections: { total: 0, draft: 0, completed: 0, archived: 0 } }),
      monthly: block(monthly(2026)),
      brands: block({ scope: "TENANT", items: [], others: 0, unknown: 0, total: 0 }),
      recent: block([]),
    });
    expect(empty).toContain("Sem vistorias registradas em 2026");
    expect(empty).toContain("Sem dados ainda");
    expect(empty).toContain("Nenhuma vistoria encontrada");
    const unknownOnly = render({ brands: block({ scope: "TENANT", items: [], others: 0, unknown: 4, total: 4 }) });
    expect(unknownOnly).toContain("As vistorias ainda não têm marca informada.");
  });

  it("evolução mensal de outro ano (troca em andamento) não é mostrada: carregando", () => {
    const markup = render({ year: 2027, monthly: block(monthly(2026, { 1: 9 })) });
    expect(markup).toContain("Carregando gráfico...");
    expect(markup).not.toContain("Sem vistorias registradas");
  });

  it("sem permissão de criar: sem o botão Nova vistoria", () => {
    expect(render()).toContain("Nova vistoria");
    expect(render({ canCreate: false })).not.toContain("Nova vistoria");
  });
});

describe("arquitetura", () => {
  const read = (file: string) => readFileSync(path.resolve(__dirname, "../../../../src/app/torres", file), "utf8");

  it("sem Supabase, sem o serviço/hooks do Dashboard original e sem o módulo financeiro", () => {
    for (const file of ["torres-dashboard.ts", "torres-dashboard-page.tsx"]) {
      const source = read(file);
      expect(source, file).not.toMatch(/supabase/i);
      expect(source, file).not.toMatch(/use-dashboard|dashboard-service|recent-inspections"|financial|revenue-chart/);
    }
  });

  it("nenhum indicador calculado no frontend: sem soma ou filtro sobre os dados da API", () => {
    const source = read("torres-dashboard.ts");
    expect(source).not.toMatch(/\.reduce\(|\.filter\(\(?\w*\)?\s*=>\s*\w+\.(responsible|tenant)/);
  });
});
