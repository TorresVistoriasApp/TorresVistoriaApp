import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { PRICING_PLANS } from "@/modules/torres-consulta/components/landing/pricing-carousel";
import { ConsumerSectionHeading } from "@/modules/torres-consulta/components/consumer-app/consumer-page-header";
import type { ConsumerPlanName } from "@/modules/torres-consulta/domain/consumer-plan-catalog";

const PLAN_HIGHLIGHTS: Record<ConsumerPlanName, string> = {
  Básico: "Histórico básico e relatório em PDF",
  Completo: "Sinistros, leilão e score veicular",
  Premium: "Chassi decodificado, fotos e histórico completo",
};

/** Planos avulsos em uma tabela de três linhas: comparar preço e conteúdo em uma olhada. */
export function ConsumerPlanOffersSection() {
  return (
    <section aria-label="Planos avulsos">
      <ConsumerSectionHeading
        title="Planos avulsos"
        description="Pague só pela consulta, no cartão ou PIX."
      />

      <ul className="ui-grid-hairline">
        {PRICING_PLANS.map((plan) => (
          <li key={plan.name} className="bg-card">
            <Link
              to={`${ROUTES.consultaAppNovaConsulta}?plano=${encodeURIComponent(plan.name)}`}
              className="group flex h-full items-center gap-4 px-5 py-4 transition-colors duration-150 hover:bg-muted"
            >
              <span className="min-w-0 flex-1">
                <span className="flex flex-wrap items-center gap-2">
                  <span className="font-display text-lg font-semibold text-foreground">
                    {plan.name}
                  </span>
                  {plan.highlighted && <span className="ui-badge py-0.5!">Recomendado</span>}
                </span>
                <span className="mt-0.5 block text-sm leading-snug text-muted-foreground">
                  {PLAN_HIGHLIGHTS[plan.name]}
                </span>
              </span>
              <span className="shrink-0 text-right">
                <span className="ui-metric block text-xl font-semibold text-foreground">
                  R$ {plan.price}
                </span>
                {plan.originalPrice && (
                  <span className="block text-[13px] text-subtle-foreground">
                    <span className="sr-only">Preço anterior: </span>
                    <s>R$ {plan.originalPrice}</s>
                  </span>
                )}
              </span>
              <ArrowRight
                className="h-5 w-5 shrink-0 text-subtle-foreground transition-transform duration-150 group-hover:translate-x-0.5 group-hover:text-primary"
                aria-hidden
              />
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
