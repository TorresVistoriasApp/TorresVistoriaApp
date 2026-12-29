import { AlertTriangle, CheckCircle2, Minus } from "lucide-react";
import { ConsultaBrandLogo } from "@/modules/torres-consulta/components/landing/consulta-brand-logo";
import {
  SAMPLE_STATUS_CARDS,
  SAMPLE_TIMELINE,
  SAMPLE_VEHICLE,
  SAMPLE_VEHICLE_PHOTOS,
  SCORE_COLORS,
  SCORE_LABELS,
} from "@/modules/torres-consulta/data/sample-report";
import { cn } from "@/shared/lib/utils";

function StatusIcon({ status }: { status: "ok" | "warn" | "danger" }) {
  if (status === "ok") return <CheckCircle2 className="h-5 w-5 text-success" />;
  if (status === "warn") return <AlertTriangle className="h-5 w-5 text-warning" />;
  return <Minus className="h-5 w-5 text-destructive" />;
}

export function SampleReportDocument() {
  const vehicle = SAMPLE_VEHICLE;

  return (
    <div className="relative overflow-hidden rounded-xl border border-border bg-card">
      {/* Marca d'água */}
      <div
        className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-hidden"
        aria-hidden
      >
        <span className="-rotate-12 select-none text-[6rem] font-display font-bold uppercase tracking-[0.3em] text-ink/[0.035] sm:text-[8rem]">
          Exemplo
        </span>
      </div>

      <div className="relative on-dark bg-ink-deep px-5 py-7 sm:px-8">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <ConsultaBrandLogo size="sm" showSubtitle={false} onDark />
            <h2 className="mt-4 text-2xl font-semibold text-white sm:text-3xl">
              Relatório Veicular Completo
            </h2>
            <p className="mt-1 text-sm text-ink-muted">
              Protocolo {vehicle.protocolo}, {vehicle.consultaEm}
            </p>
          </div>
          <span className="rounded-md bg-primary px-3 py-1.5 text-sm font-semibold text-primary-foreground">
            Documento de exemplo
          </span>
        </div>
      </div>

      <div className="relative space-y-8 p-5 sm:p-8">
        {/* Resumo */}
        <section>
          <h3 className="font-display text-xl font-semibold text-foreground">Resumo do Veículo</h3>
          <dl className="mt-4 grid grid-cols-2 gap-x-6 gap-y-4 lg:grid-cols-4">
            {[
              ["Marca", vehicle.marca],
              ["Modelo", vehicle.modelo],
              ["Ano", vehicle.ano],
              ["Placa", vehicle.placa],
              ["Chassi", vehicle.chassi],
              ["Cor", vehicle.cor],
              ["Categoria", vehicle.categoria],
            ].map(([label, value]) => (
              <div key={label} className="border-t border-border pt-3">
                <dt className="text-sm text-muted-foreground">{label}</dt>
                <dd className="mt-0.5 font-semibold text-foreground">{value}</dd>
              </div>
            ))}
          </dl>
        </section>

        {/* Score */}
        <section className="rounded-lg bg-muted p-5 sm:p-7">
          <h3 className="font-display text-xl font-semibold text-foreground">Situação Geral</h3>
          <div className="mt-4 flex flex-col items-center gap-4 sm:flex-row sm:gap-8">
            <div className="relative flex h-32 w-32 items-center justify-center">
              <svg className="h-full w-full -rotate-90" viewBox="0 0 100 100">
                <circle
                  cx="50"
                  cy="50"
                  r="42"
                  fill="none"
                  stroke="var(--color-border-strong)"
                  strokeWidth="8"
                />
                <circle
                  cx="50"
                  cy="50"
                  r="42"
                  fill="none"
                  stroke="var(--color-primary)"
                  strokeWidth="8"
                  strokeDasharray={`${vehicle.score * 2.64} 264`}
                  strokeLinecap="round"
                />
              </svg>
              <div className="absolute text-center">
                <p className="ui-metric text-4xl font-semibold leading-none text-foreground">
                  {vehicle.score}
                </p>
                <p className="mt-1 text-xs text-muted-foreground">Score</p>
              </div>
            </div>
            <div>
              <p
                className={cn(
                  "font-display text-3xl font-semibold",
                  SCORE_COLORS[vehicle.scoreLevel],
                )}
              >
                {SCORE_LABELS[vehicle.scoreLevel]}
              </p>
              <p className="mt-2 max-w-sm text-sm text-muted-foreground">
                Veículo em boa situação geral, com pontos de atenção em sinistro leve e débito de
                IPVA. Recomendamos verificar os detalhes abaixo antes da compra.
              </p>
              <div className="mt-3 flex flex-wrap gap-2">
                {(["excelente", "bom", "atencao", "critico"] as const).map((level) => (
                  <span
                    key={level}
                    className={cn(
                      "rounded-md px-2.5 py-1 text-xs font-medium",
                      vehicle.scoreLevel === level
                        ? "bg-ink text-white"
                        : "bg-card text-muted-foreground",
                    )}
                  >
                    {SCORE_LABELS[level]}
                  </span>
                ))}
              </div>
            </div>
          </div>
        </section>

        {/* Cards status */}
        <section>
          <h3 className="font-display text-xl font-semibold text-foreground">Verificações</h3>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            {SAMPLE_STATUS_CARDS.map((card) => (
              <div key={card.id} className="rounded-lg border border-border bg-card p-4">
                <div className="flex items-center justify-between">
                  <p className="font-semibold text-foreground">{card.label}</p>
                  <StatusIcon status={card.status} />
                </div>
                <p className="mt-1.5 text-sm text-muted-foreground">{card.detail}</p>
              </div>
            ))}
          </div>
        </section>

        {/* Timeline */}
        <section>
          <h3 className="font-display text-xl font-semibold text-foreground">Linha do Tempo</h3>
          <ol className="relative mt-4 space-y-0 border-l-2 border-border pl-6">
            {SAMPLE_TIMELINE.map((item) => (
              <li key={item.date} className="relative pb-6 last:pb-0">
                <span
                  className={cn(
                    "absolute -left-[1.6rem] top-1 h-3 w-3 rounded-full ring-4 ring-white",
                    item.type === "ok" && "bg-success",
                    item.type === "warn" && "bg-warning",
                    item.type === "info" && "bg-ink",
                  )}
                />
                <p className="text-sm font-semibold text-foreground">{item.date}</p>
                <p className="mt-0.5 text-sm text-muted-foreground">{item.event}</p>
              </li>
            ))}
          </ol>
        </section>

        {/* Fotos */}
        <section>
          <h3 className="font-display text-xl font-semibold text-foreground">Fotos Históricas</h3>
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-4">
            {SAMPLE_VEHICLE_PHOTOS.map((photo) => (
              <figure
                key={photo.src}
                className="group overflow-hidden rounded-lg border border-border bg-card"
              >
                <div className="aspect-[4/3] overflow-hidden">
                  <img
                    src={photo.src}
                    alt={photo.alt}
                    loading="lazy"
                    decoding="async"
                    className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                  />
                </div>
                <figcaption className="border-t border-border/40 px-3 py-2 text-sm text-muted-foreground">
                  {photo.label}
                </figcaption>
              </figure>
            ))}
          </div>
        </section>

        {/* Observações */}
        <section className="rounded-lg border border-warning-border bg-warning-subtle p-5">
          <h3 className="font-semibold text-foreground">Observações</h3>
          <ul className="mt-2 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
            <li>Dados consolidados de múltiplas fontes oficiais e parceiros homologados.</li>
            <li>Sinistro registrado em 2019 classificado como de pequena monta.</li>
            <li>Recomenda-se vistoria presencial antes da conclusão da compra.</li>
            <li>Informações sujeitas a atualização conforme disponibilidade das bases.</li>
          </ul>
        </section>
      </div>

      <footer className="border-t border-border bg-muted px-5 py-4 text-center text-xs text-muted-foreground sm:px-8">
        <p>
          Este documento é apenas um exemplo ilustrativo. Os dados apresentados são fictícios e não
          representam um veículo real.
        </p>
        <p className="mt-2 text-xs leading-relaxed">
          Fotos do Volkswagen T-Cross via Wikimedia Commons (licenças Creative Commons).
        </p>
      </footer>
    </div>
  );
}
