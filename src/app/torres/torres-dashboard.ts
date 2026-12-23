import { describeCatalogError } from "@/app/torres/torres-catalog";
import { formatDay, NOT_INFORMED, TORRES_INSPECTIONS_QUERY_KEY } from "@/app/torres/torres-inspections";
import { torresErrorKind } from "@/core/auth/torres";
import {
  DASHBOARD_YEAR_LIMITS,
  type TorresDashboardApi,
  type TorresDashboardMonthly,
  type TorresDashboardScope,
  type TorresDashboardSummary,
  type TorresInspectionSummary,
  type TorresVistoriaApi,
} from "@/infra/torres-api";
import { formatNumber } from "@/shared/lib/formatters";

/**
 * Dashboard no modo Torres (P1.7.2), sem React.
 *
 * - Dados só da API Torres (P1.7.1): totais, evolução mensal e marcas, mais as últimas vistorias da listagem. Nada
 *   é somado ou filtrado aqui: os números são os do backend, no escopo da sessão (`scope`).
 * - Consultas no React Query do modo Torres, esvaziado a cada fronteira de sessão e de empresa. As chaves ficam
 *   sob o prefixo das vistorias: criar, editar ou concluir uma vistoria (que invalidam esse prefixo) também
 *   atualiza o Dashboard. Nenhuma chave tem empresa, conta ou responsável.
 * - Receita, despesas e lucro não existem na API Torres: aparecem como indisponíveis, nunca como zero.
 */

export const TORRES_DASHBOARD_QUERY_KEY = [...TORRES_INSPECTIONS_QUERY_KEY, "dashboard"] as const;
/** Últimas vistorias mostradas no Dashboard (como no Dashboard original). */
export const RECENT_INSPECTIONS_LIMIT = 5;
/** Meses visíveis por vez no gráfico (como no Dashboard original). */
export const MONTHLY_CHART_WINDOW_SIZE = 6;
const STALE_TIME = 30_000;

export function dashboardSummaryQueryOptions(api: Pick<TorresDashboardApi, "getSummary">) {
  return {
    queryKey: [...TORRES_DASHBOARD_QUERY_KEY, "summary"] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.getSummary({ signal }),
    retry: false,
    staleTime: STALE_TIME,
  };
}

export function dashboardMonthlyQueryOptions(api: Pick<TorresDashboardApi, "getMonthly">, year: number) {
  return {
    queryKey: [...TORRES_DASHBOARD_QUERY_KEY, "monthly", year] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.getMonthly(year, { signal }),
    retry: false,
    staleTime: STALE_TIME,
  };
}

export function dashboardBrandsQueryOptions(api: Pick<TorresDashboardApi, "getBrands">) {
  return {
    queryKey: [...TORRES_DASHBOARD_QUERY_KEY, "brands"] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.getBrands({ signal }),
    retry: false,
    staleTime: STALE_TIME,
  };
}

/** Últimas vistorias do escopo da sessão (a listagem já devolve só as do responsável para INSPECTOR). */
export function recentInspectionsQueryOptions(api: Pick<TorresVistoriaApi, "listInspections">) {
  return {
    queryKey: [...TORRES_DASHBOARD_QUERY_KEY, "recent", { limit: RECENT_INSPECTIONS_LIMIT }] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<TorresInspectionSummary[]> =>
      (await api.listInspections({ limit: RECENT_INSPECTIONS_LIMIT, offset: 0, sort: "createdAt", signal })).items,
    retry: false,
    staleTime: STALE_TIME,
  };
}

// ---------------------------------------------------------------------------
// Ano corrente e janela do gráfico
// ---------------------------------------------------------------------------

/** Ano do aparelho (o mesmo critério do Dashboard original), limitado à faixa aceita pelo backend. */
export function dashboardYear(now: Date): number {
  return Math.min(DASHBOARD_YEAR_LIMITS.max, Math.max(DASHBOARD_YEAR_LIMITS.min, now.getFullYear()));
}

/** Maior espera aceita por `setTimeout` (≈ 24,8 dias); esperas maiores são feitas em etapas. */
export const MAX_TIMEOUT_DELAY = 2_147_483_647;

/** Quanto falta para o próximo 1º de janeiro (hora local), limitado ao máximo de `setTimeout`. */
export function delayUntilNextYear(now: Date): number {
  const next = new Date(now.getFullYear() + 1, 0, 1);
  return Math.min(Math.max(next.getTime() - now.getTime(), 0), MAX_TIMEOUT_DELAY);
}

/** Janela inicial: o semestre do mês atual quando o ano exibido é o atual; senão, o primeiro semestre. */
export function defaultMonthlyWindowStart(now: Date, year: number): number {
  return year === now.getFullYear() && now.getMonth() >= MONTHLY_CHART_WINDOW_SIZE ? MONTHLY_CHART_WINDOW_SIZE : 0;
}

/** Desloca a janela uma página para trás ou para frente, sem sair dos 12 meses. */
export function shiftMonthlyWindow(start: number, direction: "prev" | "next"): number {
  const maxStart = 12 - MONTHLY_CHART_WINDOW_SIZE;
  return direction === "prev" ? Math.max(start - MONTHLY_CHART_WINDOW_SIZE, 0) : Math.min(start + MONTHLY_CHART_WINDOW_SIZE, maxStart);
}

// ---------------------------------------------------------------------------
// Apresentação
// ---------------------------------------------------------------------------

/** Rótulos por escopo: o escopo vem da API; antes da resposta, do papel da sessão (só para os textos). */
export function dashboardScopeLabels(scope: TorresDashboardScope) {
  const company = scope === "TENANT";
  return {
    company,
    badge: company ? "Empresa" : "Pessoal",
    description: company
      ? "Visão da empresa: vistorias, indicadores e histórico recente"
      : "Suas vistorias, estatísticas pessoais e histórico recente",
    total: company ? "Total vistorias" : "Suas vistorias",
    pending: company ? "Em andamento" : "Suas em andamento",
    revenue: company ? "Faturamento (ano)" : "Seu faturamento (ano)",
    monthly: company ? "Evolução de todas as vistorias da empresa" : "Evolução das suas vistorias por mês",
    brands: company ? "Participação por fabricante na empresa" : "Marcas das suas vistorias",
    recentTitle: company ? "Últimas vistorias da empresa" : "Suas últimas vistorias",
    recentDescription: company ? "Acesso rápido às vistorias mais recentes da equipe" : "Acesso rápido aos seus laudos recentes",
  };
}

/** Valor exibido nos cartões de receita: o dado não existe no modo Torres. */
export const REVENUE_UNAVAILABLE = "Indisponível";
export const REVENUE_UNAVAILABLE_MESSAGE = "Receitas ainda não estão disponíveis no modo Torres.";

/** Cartões de indicadores: total e em andamento (rascunhos), como no Dashboard original; receita indisponível. */
export function dashboardStatValues(summary: TorresDashboardSummary | undefined) {
  return {
    total: formatNumber(summary?.inspections.total ?? 0),
    pending: formatNumber(summary?.inspections.draft ?? 0),
    revenue: REVENUE_UNAVAILABLE,
  };
}

/** Série do gráfico (formato do componente original). Receita fica de fora: não existe na API Torres. */
export function monthlyChartPoints(monthly: TorresDashboardMonthly): Array<{ month: string; count: number }> {
  return monthly.months.map((point) => ({ month: point.month, count: point.inspections }));
}

/** Nenhuma vistoria com data no ano. */
export const isMonthlyEmpty = (monthly: TorresDashboardMonthly) => monthly.months.every((point) => point.inspections === 0);

/** O que a linha das últimas vistorias mostra: nada é deduzido; vazio aparece como "Não informado". */
export function describeRecentInspection(inspection: TorresInspectionSummary) {
  return {
    number: `#${inspection.number}`,
    vehicle: [inspection.brand, inspection.model].filter(Boolean).join(" ") || NOT_INFORMED,
    plate: inspection.plate || NOT_INFORMED,
    client: inspection.clientName || NOT_INFORMED,
    date: inspection.inspectionDate ? formatDay(inspection.inspectionDate) : NOT_INFORMED,
  };
}

/** Mensagem do erro de carregamento de um indicador (sem detalhes técnicos). */
export function describeDashboardError(error: unknown): string {
  switch (torresErrorKind(error)) {
    case "unauthorized":
    case "session_changed":
    case "network":
    case "unavailable":
    case "rate_limited":
      return describeCatalogError(error);
    case "forbidden":
      return "Seu acesso não permite ver os indicadores desta empresa.";
    default:
      return "Não foi possível carregar os indicadores. Tente novamente.";
  }
}
