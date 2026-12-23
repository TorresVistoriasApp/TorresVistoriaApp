import { useQuery } from "@tanstack/react-query";
import { BarChart3, ChevronRight, ClipboardList, Clock3, DollarSign, Info, PieChart, Plus, TrendingUp } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { catalogRetryAction } from "@/app/torres/torres-catalog";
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
  MONTHLY_CHART_WINDOW_SIZE,
  monthlyChartPoints,
  recentInspectionsQueryOptions,
  REVENUE_UNAVAILABLE_MESSAGE,
  shiftMonthlyWindow,
} from "@/app/torres/torres-dashboard";
import { ROUTES } from "@/config/routes";
import { usePermission } from "@/core/rbac/use-permission";
import {
  createTorresDashboardApi,
  createTorresVistoriaApi,
  type TorresDashboardBrands,
  type TorresDashboardMonthly,
  type TorresDashboardScope,
  type TorresDashboardSummary,
  type TorresInspectionSummary,
} from "@/infra/torres-api";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { ChartWrapper } from "@/shared/components/charts/chart-wrapper";
import { StatsGrid, type StatItem } from "@/shared/components/charts/stats-grid";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { PageHeader } from "@/shared/components/page-header";
import { Button } from "@/shared/ui/button";

const MonthlyOverview = lazy(() =>
  import("@/modules/torres-vistoria/components/dashboard/monthly-overview").then((m) => ({ default: m.MonthlyOverview })),
);
const InspectionsPieChart = lazy(() =>
  import("@/modules/torres-vistoria/components/charts/inspections-pie-chart").then((m) => ({ default: m.InspectionsPieChart })),
);

/**
 * Dashboard da empresa da sessão no modo Torres (P1.7.2). Mesmo layout do Dashboard original
 * (modules/torres-vistoria/pages/dashboard-page.tsx), com os dados da API Torres (P1.7.1): totais, evolução mensal,
 * marcas e últimas vistorias. Cada bloco tem o próprio carregamento, erro com nova tentativa e estado vazio. Receita
 * aparece como indisponível (não existe na API Torres). O ano acompanha o relógio: na virada, a evolução mensal passa
 * para o ano novo sozinha.
 */
export function TorresDashboardPage() {
  const { revalidate } = useTorresAuth();
  const { can } = usePermission();
  const [dashboard] = useState(() => createTorresDashboardApi());
  const [vistoria] = useState(() => createTorresVistoriaApi());
  const year = useDashboardYear();
  const summary = useQuery(dashboardSummaryQueryOptions(dashboard));
  const monthly = useQuery(dashboardMonthlyQueryOptions(dashboard, year));
  const brands = useQuery(dashboardBrandsQueryOptions(dashboard));
  const recent = useQuery(recentInspectionsQueryOptions(vistoria));
  // A janela do gráfico é do ano em que foi escolhida: na troca de ano, volta à janela padrão do ano novo.
  const [monthlyWindow, setMonthlyWindow] = useState(() => ({ year, start: defaultMonthlyWindowStart(new Date(), year) }));
  const windowStart = monthlyWindow.year === year ? monthlyWindow.start : defaultMonthlyWindowStart(new Date(), year);

  const retry = (query: { error: unknown; refetch: () => unknown }) => () =>
    void (catalogRetryAction(query.error) === "revalidate" ? revalidate() : query.refetch());
  // O escopo é o da API; antes da primeira resposta, só os textos usam o papel da sessão.
  const scope: TorresDashboardScope =
    summary.data?.scope ?? monthly.data?.scope ?? brands.data?.scope ?? (can("inspections.read.all") ? "TENANT" : "OWN");

  return (
    <TorresDashboardView
      scope={scope}
      canCreate={can("inspections.create")}
      year={year}
      summary={{ data: summary.data, error: summary.error, onRetry: retry(summary) }}
      monthly={{ data: monthly.data, error: monthly.error, onRetry: retry(monthly) }}
      brands={{ data: brands.data, error: brands.error, onRetry: retry(brands) }}
      recent={{ data: recent.data, error: recent.error, onRetry: retry(recent) }}
      windowStart={windowStart}
      onWindow={(direction) => setMonthlyWindow({ year, start: shiftMonthlyWindow(windowStart, direction) })}
    />
  );
}

/** Ano corrente do aparelho; muda sozinho no 1º de janeiro (esperas longas em etapas). */
function useDashboardYear(): number {
  const [year, setYear] = useState(() => dashboardYear(new Date()));
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      timer = setTimeout(() => {
        const next = dashboardYear(new Date());
        if (next !== year) setYear(next);
        else schedule();
      }, delayUntilNextYear(new Date()));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [year]);
  return year;
}

/** Estado de um bloco: sem dado e sem erro = carregando. */
export interface DashboardBlock<T> {
  data: T | undefined;
  error: unknown;
  onRetry: () => void;
}

export interface TorresDashboardViewProps {
  scope: TorresDashboardScope;
  canCreate: boolean;
  year: number;
  summary: DashboardBlock<TorresDashboardSummary>;
  monthly: DashboardBlock<TorresDashboardMonthly>;
  brands: DashboardBlock<TorresDashboardBrands>;
  recent: DashboardBlock<TorresInspectionSummary[]>;
  windowStart: number;
  onWindow: (direction: "prev" | "next") => void;
}

export function TorresDashboardView({ scope, canCreate, year, summary, monthly, brands, recent, windowStart, onWindow }: TorresDashboardViewProps) {
  const labels = dashboardScopeLabels(scope);
  const values = dashboardStatValues(summary.data);
  const loadingSummary = !summary.data && !summary.error;
  const stats: StatItem[] = [
    { title: labels.total, value: values.total, icon: ClipboardList, isLoading: loadingSummary },
    { title: labels.pending, value: values.pending, icon: Clock3, isLoading: loadingSummary },
    { title: labels.revenue, value: values.revenue, icon: DollarSign },
  ];

  return (
    <div className="min-w-0 space-y-6 lg:space-y-8">
      <PageHeader
        title="Dashboard"
        badge={labels.badge}
        description={labels.description}
        testId="dashboard-heading"
        actions={
          canCreate ? (
            <Button asChild className="w-full sm:w-auto" size="lg">
              <Link to={ROUTES.inspectionNew}>
                <Plus className="h-4 w-4" />
                Nova vistoria
              </Link>
            </Button>
          ) : null
        }
      />

      {scope === "OWN" ? <PersonalScopeBanner /> : null}

      {summary.error ? (
        <div className="surface p-6" data-testid="dashboard-summary-error">
          <BlockError error={summary.error} onRetry={summary.onRetry} />
        </div>
      ) : (
        <StatsGrid items={stats} />
      )}

      <div className="grid gap-4 lg:gap-5 xl:grid-cols-12">
        <ChartWrapper className="xl:col-span-6" title="Visão mensal" description={labels.monthly} icon={BarChart3}>
          <MonthlyBlock block={monthly} year={year} windowStart={windowStart} onWindow={onWindow} />
        </ChartWrapper>

        <ChartWrapper className="xl:col-span-6" title="Receita" description={REVENUE_UNAVAILABLE_MESSAGE} icon={TrendingUp}>
          <p className="flex h-full min-h-[200px] items-center justify-center text-center text-sm text-muted-foreground" data-testid="dashboard-revenue-unavailable">
            {REVENUE_UNAVAILABLE_MESSAGE}
          </p>
        </ChartWrapper>

        <ChartWrapper className="xl:col-span-5" title="Vistorias por marca" description={labels.brands} icon={PieChart}>
          <BrandsBlock block={brands} />
        </ChartWrapper>

        <div className="xl:col-span-7">
          <RecentInspectionsPanel block={recent} title={labels.recentTitle} description={labels.recentDescription} />
        </div>
      </div>
    </div>
  );
}

/** Mesmo aviso do Dashboard original (dashboard-scope-banner.tsx), decidido pelo escopo da API e não pelo papel. */
function PersonalScopeBanner() {
  return (
    <div className="ui-panel flex flex-col gap-3 p-4 sm:flex-row sm:items-center sm:justify-between sm:p-5" data-testid="dashboard-personal-scope">
      <div className="flex items-start gap-3">
        <span className="ui-icon-box h-9 w-9">
          <Info className="h-4 w-4" strokeWidth={1.75} aria-hidden />
        </span>
        <div className="min-w-0">
          <p className="text-[15px] font-bold text-foreground">Seu painel pessoal</p>
          <p className="mt-0.5 text-[13px] leading-relaxed text-muted-foreground">Métricas, gráficos e histórico limitados às vistorias sob sua responsabilidade.</p>
        </div>
      </div>
      <Button asChild variant="outline" size="sm" className="shrink-0">
        <Link to={ROUTES.inspections}>Ver minhas vistorias</Link>
      </Button>
    </div>
  );
}

function ChartFallback() {
  return (
    <div className="flex h-[260px] items-center justify-center">
      <LoadingSpinner label="Carregando gráfico..." />
    </div>
  );
}

function BlockError({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <div className="space-y-4">
      <p role="alert" className="text-sm text-destructive">
        {describeDashboardError(error)}
      </p>
      <Button type="button" variant="outline" size="sm" onClick={onRetry}>
        Tentar novamente
      </Button>
    </div>
  );
}

function MonthlyBlock({ block, year, windowStart, onWindow }: { block: DashboardBlock<TorresDashboardMonthly>; year: number; windowStart: number; onWindow: (direction: "prev" | "next") => void }) {
  if (block.error) return <BlockError error={block.error} onRetry={block.onRetry} />;
  // Só o ano pedido: ao trocar de ano, os meses do ano anterior não ficam na tela enquanto o novo carrega.
  if (!block.data || block.data.year !== year) return <ChartFallback />;
  if (isMonthlyEmpty(block.data)) {
    return <p className="flex h-full min-h-[200px] items-center justify-center text-sm text-muted-foreground">{`Sem vistorias registradas em ${year}`}</p>;
  }
  const maxStart = 12 - MONTHLY_CHART_WINDOW_SIZE;
  return (
    <Suspense fallback={<ChartFallback />}>
      <MonthlyOverview
        data={monthlyChartPoints(block.data)}
        visibleStart={windowStart}
        visibleSize={MONTHLY_CHART_WINDOW_SIZE}
        canPrevious={windowStart > 0}
        canNext={windowStart < maxStart}
        onPrevious={() => onWindow("prev")}
        onNext={() => onWindow("next")}
      />
    </Suspense>
  );
}

function BrandsBlock({ block }: { block: DashboardBlock<TorresDashboardBrands> }) {
  if (block.error) return <BlockError error={block.error} onRetry={block.onRetry} />;
  if (!block.data) return <ChartFallback />;
  if (block.data.items.length === 0) {
    // Mesmo texto e espaço do estado vazio do gráfico original; sem vistoria nenhuma ou só sem marca informada.
    return (
      <p className="flex min-h-[220px] items-center justify-center text-sm text-muted-foreground">
        {block.data.total > 0 ? "As vistorias ainda não têm marca informada." : "Sem dados ainda"}
      </p>
    );
  }
  return (
    <Suspense fallback={<ChartFallback />}>
      <InspectionsPieChart data={block.data.items} />
    </Suspense>
  );
}

/** Mesmo painel das últimas vistorias do Dashboard original, com os dados da listagem Torres. */
function RecentInspectionsPanel({ block, title, description }: { block: DashboardBlock<TorresInspectionSummary[]>; title: string; description: string }) {
  return (
    <div className="ui-panel ui-panel-interactive flex h-full flex-col overflow-hidden">
      <div className="ui-panel-header items-center">
        <div className="flex min-w-0 items-center gap-3">
          <span className="ui-icon-box h-10 w-10">
            <ClipboardList className="h-[18px] w-[18px]" strokeWidth={1.75} aria-hidden />
          </span>
          <div className="min-w-0">
            <h3 className="text-[17px] font-bold text-foreground">{title}</h3>
            <p className="mt-1 text-[13px] leading-relaxed text-muted-foreground">{description}</p>
          </div>
        </div>
      </div>

      {block.error ? (
        <div className="p-5 md:p-6">
          <BlockError error={block.error} onRetry={block.onRetry} />
        </div>
      ) : (
        <div className="divide-y divide-border">
          {!block.data ? (
            Array.from({ length: 3 }).map((_, i) => <div key={i} className="h-[76px] bg-muted" aria-hidden />)
          ) : block.data.length === 0 ? (
            <p className="py-12 text-center text-sm text-muted-foreground">Nenhuma vistoria encontrada</p>
          ) : (
            block.data.map((inspection) => <RecentInspectionRow key={inspection.id} inspection={inspection} />)
          )}
        </div>
      )}
    </div>
  );
}

function RecentInspectionRow({ inspection }: { inspection: TorresInspectionSummary }) {
  const { number, vehicle, plate, client, date } = describeRecentInspection(inspection);
  return (
    <Link
      to={ROUTES.inspection(inspection.id)}
      className="group flex items-center justify-between gap-4 px-5 py-4 transition-colors duration-150 hover:bg-brand-subtle md:px-6"
    >
      <div className="flex min-w-0 items-center gap-4">
        <span className="ui-icon-box ui-metric h-11 w-11 text-[13px] font-bold">{number}</span>
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-bold">{vehicle}</span>
            <VistoriaStatusBadge status={inspection.status} />
          </div>
          <p className="truncate text-xs text-muted-foreground">
            <span className="font-mono font-semibold uppercase tracking-[0.08em] text-foreground">{plate}</span>
            {" · "}
            {client}
          </p>
          <p className="text-[11px] text-muted-foreground">{date}</p>
        </div>
      </div>
      <ChevronRight className="h-5 w-5 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-primary" />
    </Link>
  );
}
