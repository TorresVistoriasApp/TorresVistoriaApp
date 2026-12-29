import { Link } from "react-router-dom";
import { ArrowRight, Check, TriangleAlert } from "lucide-react";
import { ROUTES } from "@/config/routes";
import {
  SAMPLE_STATUS_CARDS,
  SAMPLE_TIMELINE,
  SAMPLE_VEHICLE,
  SAMPLE_VEHICLE_PHOTOS,
  SCORE_LABELS,
} from "@/modules/torres-consulta/data/sample-report";
import { PlateTag } from "@/shared/components/plate-tag";
import { Button } from "@/shared/ui/button";
import { cn } from "@/shared/lib/utils";
import { ScrollReveal } from "./scroll-reveal";
import { SectionHeader } from "./section-header";
import { LandingSection } from "./landing-ui";

const PHOTO = SAMPLE_VEHICLE_PHOTOS[0];

/** Recorte do relatório de exemplo: usa os mesmos dados da página completa. */
export function ReportPreviewSection() {
  const vehicle = SAMPLE_VEHICLE;

  return (
    <LandingSection id="relatorio" tone="ink" aria-labelledby="preview-title">
      <div className="grid gap-12 lg:grid-cols-[0.8fr_1.2fr] lg:gap-16">
        <ScrollReveal className="lg:sticky lg:top-28 lg:self-start">
          <SectionHeader
            align="left"
            onDark
            title="É isto que você recebe"
            description="A situação geral primeiro, depois cada verificação e a linha do tempo do veículo. O que pede atenção aparece destacado."
            titleId="preview-title"
          />
          <Button size="lg" className="mt-8" asChild>
            <Link to={ROUTES.relatorioExemplo}>
              Ver relatório de exemplo
              <ArrowRight className="h-4 w-4" aria-hidden />
            </Link>
          </Button>
          <p className="mt-4 max-w-sm text-sm text-ink-subtle">
            Dados fictícios. Foto: Wikimedia Commons (Creative Commons).
          </p>
        </ScrollReveal>

        <ScrollReveal delayMs={80}>
          <div className="on-light overflow-hidden rounded-xl bg-card">
            <div className="grid sm:grid-cols-[15rem_1fr]">
              <img
                src={PHOTO.src}
                alt={PHOTO.alt}
                width={960}
                height={720}
                loading="lazy"
                decoding="async"
                className="h-44 w-full object-cover sm:h-full"
              />
              <div className="p-5 sm:p-6">
                <div className="flex flex-wrap items-start justify-between gap-4">
                  <div>
                    <p className="font-display text-xl font-semibold leading-tight">
                      {vehicle.marca} {vehicle.modelo}
                    </p>
                    <p className="mt-1 text-sm text-muted-foreground">
                      {vehicle.ano}, {vehicle.categoria}
                    </p>
                  </div>
                  <PlateTag plate={vehicle.placa} />
                </div>

                <div className="mt-6">
                  <div className="flex items-end justify-between gap-4">
                    <p className="text-sm text-muted-foreground">Score veicular</p>
                    <p className="text-sm font-semibold text-foreground">
                      {SCORE_LABELS[vehicle.scoreLevel]}
                    </p>
                  </div>
                  <div className="mt-1 flex items-center gap-4">
                    <p className="ui-metric text-5xl font-semibold leading-none">{vehicle.score}</p>
                    <div className="h-2 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden>
                      <div className="h-full bg-primary" style={{ width: `${vehicle.score}%` }} />
                    </div>
                    <p className="text-sm text-muted-foreground">de 100</p>
                  </div>
                </div>
              </div>
            </div>

            <ul className="grid border-t border-border sm:grid-cols-2">
              {SAMPLE_STATUS_CARDS.map((card, index) => {
                const ok = card.status === "ok";
                const Icon = ok ? Check : TriangleAlert;
                return (
                  <li
                    key={card.id}
                    className={cn(
                      "flex items-center gap-3 border-b border-border px-5 py-3.5 sm:px-6",
                      index % 2 === 0 && "sm:border-r",
                      !ok && "bg-warning-subtle",
                    )}
                  >
                    <Icon
                      className={cn("h-5 w-5 shrink-0", ok ? "text-success" : "text-warning")}
                      strokeWidth={2.25}
                      aria-hidden
                    />
                    <span className="min-w-0">
                      <span className="block text-sm font-semibold text-foreground">
                        {card.label}
                      </span>
                      <span
                        className={cn(
                          "block text-sm",
                          ok ? "text-muted-foreground" : "text-warning",
                        )}
                      >
                        {card.detail}
                      </span>
                    </span>
                  </li>
                );
              })}
            </ul>

            <div className="p-5 sm:p-6">
              <p className="font-display text-lg font-semibold">Linha do tempo</p>
              <ol className="mt-4 space-y-3">
                {SAMPLE_TIMELINE.map((item) => (
                  <li
                    key={item.date}
                    className="grid grid-cols-[4.5rem_1fr] items-baseline gap-3 text-sm"
                  >
                    <span className="tabular font-semibold text-foreground">{item.date}</span>
                    <span
                      className={
                        item.type === "warn" ? "font-medium text-warning" : "text-muted-foreground"
                      }
                    >
                      {item.event}
                    </span>
                  </li>
                ))}
              </ol>
            </div>
          </div>
        </ScrollReveal>
      </div>
    </LandingSection>
  );
}
