import { Link } from "react-router-dom";
import { ChevronRight, Search } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { usePrincipal } from "@/core/auth/use-principal";
import { PrincipalType } from "@/core/rbac/roles";
import { ConsumerConsultaListItem } from "@/modules/torres-consulta/components/consumer-app/consumer-consulta-list-item";
import { ConsumerDashboardSkeleton } from "@/modules/torres-consulta/components/consumer-app/consumer-dashboard-skeleton";
import { ConsumerEmptyState } from "@/modules/torres-consulta/components/consumer-app/consumer-empty-state";
import { ConsumerPlanOffersSection } from "@/modules/torres-consulta/components/consumer-app/consumer-plan-offers";
import { ConsumerSectionHeading } from "@/modules/torres-consulta/components/consumer-app/consumer-page-header";
import { ConsumerSurface } from "@/modules/torres-consulta/components/consumer-app/consumer-surface";
import {
  useConsumerConsultas,
  useConsumerDashboardSummary,
} from "@/modules/torres-consulta/hooks/use-consumer-consultas";
import { getConsumerConsultaIdentifier } from "@/modules/torres-consulta/utils/consumer-consulta-presentation";
import { KpiCard } from "@/shared/components/charts/kpi-card";
import { PlateTag } from "@/shared/components/plate-tag";
import { imageSrcSet, PUBLIC_IMAGES } from "@/shared/lib/public-images";
import { Button } from "@/shared/ui/button";

function getGreeting(): string {
  const hour = new Date().getHours();
  if (hour < 12) return "Bom dia";
  if (hour < 18) return "Boa tarde";
  return "Boa noite";
}

export function ClienteDashboardPage() {
  const { resolution } = usePrincipal();
  const { data: summary, isLoading: summaryLoading } = useConsumerDashboardSummary();
  const { data: consultas, isLoading: consultasLoading } = useConsumerConsultas();

  const firstName =
    resolution.status === "resolved" && resolution.principalType === PrincipalType.CUSTOMER
      ? resolution.consumerProfile.full_name.split(" ")[0]
      : null;

  const recentConsultas = consultas?.slice(0, 5) ?? [];
  const isLoading = summaryLoading || consultasLoading;
  const hasConsultas = recentConsultas.length > 0;
  const lastConsulta = summary?.lastConsulta;

  if (isLoading) {
    return <ConsumerDashboardSkeleton />;
  }

  return (
    <div className="space-y-8 md:space-y-10">
      <section className="on-dark relative isolate overflow-hidden rounded-2xl bg-ink-deep">
        <img
          src={PUBLIC_IMAGES.studio.front[1400]}
          srcSet={imageSrcSet(PUBLIC_IMAGES.studio.front)}
          sizes="(min-width: 48rem) 560px, 1px"
          alt=""
          width={1400}
          height={1050}
          decoding="async"
          className="absolute inset-y-0 right-0 -z-10 hidden h-full w-1/2 object-cover object-center md:block"
        />
        <div className="px-6 py-8 sm:px-10 sm:py-12 md:w-3/5 lg:w-1/2">
          <h1 className="text-balance text-[1.75rem] font-semibold leading-[1.1] sm:text-[2.25rem]">
            {firstName ? `${getGreeting()}, ${firstName}` : "Sua área"}
          </h1>
          <p className="mt-3 max-w-md text-pretty text-base leading-relaxed text-ink-muted">
            Consulte veículos com preço fixo por plano. Você paga só quando for consultar.
          </p>
          <div className="mt-7 flex flex-col gap-3 sm:items-start lg:flex-row lg:items-center lg:gap-5">
            <Button asChild size="lg">
              <Link to={ROUTES.consultaAppNovaConsulta}>
                <Search className="h-5 w-5" aria-hidden />
                Nova consulta
              </Link>
            </Button>
            <p className="text-sm text-ink-muted">A partir de R$ 19,90, no PIX ou cartão</p>
          </div>
        </div>
      </section>

      <section aria-label="Resumo da conta">
        <ConsumerSectionHeading title="Sua atividade" />
        <div className="ui-grid-hairline grid-cols-2 lg:grid-cols-4">
          <KpiCard label="Consultas" value={String(summary?.totalConsultas ?? 0)} />
          <KpiCard label="Relatórios prontos" value={String(summary?.completedConsultas ?? 0)} />
          <KpiCard label="Em andamento" value={String(summary?.processingConsultas ?? 0)} />
          <div className="flex min-w-0 flex-col items-start justify-center gap-2 bg-card px-5 py-5 sm:px-6">
            <p className="ui-microlabel text-sm!">Último veículo</p>
            {!lastConsulta ? (
              <p className="text-base font-medium text-foreground">Nenhum ainda</p>
            ) : lastConsulta.plate ? (
              <PlateTag plate={getConsumerConsultaIdentifier(lastConsulta)} size="sm" />
            ) : (
              <p className="max-w-full truncate font-mono text-sm font-semibold text-foreground">
                {getConsumerConsultaIdentifier(lastConsulta)}
              </p>
            )}
          </div>
        </div>
      </section>

      <div className="grid gap-8 lg:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)] lg:items-start">
        <section aria-label="Consultas recentes" className="min-w-0">
          <ConsumerSectionHeading
            title="Consultas recentes"
            description={hasConsultas ? "Abra uma linha para ver o relatório." : undefined}
            action={
              hasConsultas ? (
                <Link
                  to={ROUTES.consultaAppConsultas}
                  className="inline-flex min-h-11 items-center gap-0.5 text-sm font-semibold text-primary underline-offset-4 hover:underline"
                >
                  Ver todas
                  <ChevronRight className="h-4 w-4" aria-hidden />
                </Link>
              ) : undefined
            }
          />

          {!hasConsultas ? (
            <ConsumerEmptyState
              title="Nenhuma consulta ainda"
              description="Escolha um plano avulso e receba o relatório em PDF logo após o pagamento."
            />
          ) : (
            <ConsumerSurface padding="none" className="divide-y divide-border overflow-hidden">
              {recentConsultas.map((consulta) => (
                <ConsumerConsultaListItem key={consulta.id} consulta={consulta} />
              ))}
            </ConsumerSurface>
          )}
        </section>

        <ConsumerPlanOffersSection />
      </div>
    </div>
  );
}
