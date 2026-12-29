import { ArrowRight } from "lucide-react";
import { Link } from "react-router-dom";
import { ROUTES } from "@/config/routes";
import { imageSrcSet, PUBLIC_IMAGES } from "@/shared/lib/public-images";
import { Button } from "@/shared/ui/button";
import { ScrollReveal } from "./scroll-reveal";
import { LandingSection } from "./landing-ui";

const FEATURES = [
  {
    title: "Checklist por etapa",
    description: "Itens organizados para não esquecer nada na inspeção.",
  },
  {
    title: "Fotos no celular",
    description: "O app orienta os ângulos e registra data e local.",
  },
  {
    title: "Laudo em PDF",
    description: "Documento com parecer técnico e fotos anexadas.",
  },
  {
    title: "Validação do laudo",
    description: "Quem recebe confere a autenticidade pelo site.",
  },
] as const;

const PATHS = [
  {
    product: "Torres Consulta",
    audience: "Vou comprar um carro",
    description: "Você informa a placa e recebe o histórico do veículo em um relatório.",
  },
  {
    product: "Torres Vistoria",
    audience: "Faço vistorias",
    description: "Você inspeciona o veículo, registra tudo e emite o laudo para o seu cliente.",
  },
] as const;

/** Apresenta a Torres Vistoria sobre o laranja da marca e explica a diferença entre os produtos. */
export function InspectorSection() {
  return (
    <LandingSection
      id="vistoriadores"
      tone="brand"
      aria-labelledby="vistoriadores-title"
      className="overflow-hidden"
    >
      <div className="grid items-center gap-12 lg:grid-cols-[0.85fr_1.15fr] lg:gap-16">
        <ScrollReveal>
          <img
            src={PUBLIC_IMAGES.brand.vistoria.onOrange}
            alt="Torres Vistoria"
            width={289}
            height={102}
            loading="lazy"
            decoding="async"
            className="h-14 w-auto"
          />
          <h2
            id="vistoriadores-title"
            className="mt-8 text-balance text-[2.25rem] font-semibold leading-[1.06] text-ink sm:text-5xl"
          >
            A plataforma de quem vive de vistoria
          </h2>
          <p className="mt-5 max-w-lg text-pretty text-lg leading-relaxed text-ink">
            Checklist, fotos, laudo e gestão da operação no mesmo lugar, para o vistoriador e para a
            empresa.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:flex-wrap">
            <Button size="lg" variant="ink" className="focus-visible:ring-ink" asChild>
              <Link to={ROUTES.vistoriaLogin}>
                Entrar na Torres Vistoria
                <ArrowRight className="h-4 w-4" aria-hidden />
              </Link>
            </Button>
            <Button
              size="lg"
              variant="outline"
              className="border-ink/60 bg-transparent text-ink hover:border-ink hover:bg-ink/10 focus-visible:ring-ink"
              asChild
            >
              <Link to={ROUTES.vistoriaRegister}>Criar conta profissional</Link>
            </Button>
          </div>
        </ScrollReveal>

        <ScrollReveal delayMs={80}>
          <img
            src={PUBLIC_IMAGES.studio.vistoriaPanel[1600]}
            srcSet={imageSrcSet(PUBLIC_IMAGES.studio.vistoriaPanel)}
            sizes="(min-width: 64rem) 48rem, 100vw"
            alt="Painel da Torres Vistoria com indicadores, gráficos e as últimas vistorias (dados fictícios)"
            width={1600}
            height={1000}
            loading="lazy"
            decoding="async"
            className="h-auto w-full rounded-lg shadow-[0_24px_60px_rgb(17_18_20_/_0.3)] lg:w-[128%] lg:max-w-none"
          />
        </ScrollReveal>
      </div>

      <dl className="mt-14 grid gap-x-8 gap-y-6 border-t border-ink/30 pt-8 sm:grid-cols-2 lg:mt-20 lg:grid-cols-4">
        {FEATURES.map((feature) => (
          <div key={feature.title}>
            <dt className="font-display text-xl font-semibold text-ink">{feature.title}</dt>
            <dd className="mt-1.5 text-[15px] leading-relaxed text-ink">{feature.description}</dd>
          </div>
        ))}
      </dl>

      <div id="para-quem" className="on-light mt-14 scroll-mt-28 rounded-xl bg-card p-6 sm:p-8">
        <h3 className="text-2xl font-semibold">Qual das duas é para você?</h3>
        <div className="mt-6 grid gap-6 md:grid-cols-2 md:gap-0 md:divide-x md:divide-border">
          {PATHS.map((path) => (
            <div key={path.product} className="md:px-8 md:first:pl-0 md:last:pr-0">
              <p className="text-sm text-muted-foreground">{path.audience}</p>
              <p className="mt-1 font-display text-xl font-semibold text-foreground">
                {path.product}
              </p>
              <p className="mt-2 text-base leading-relaxed text-muted-foreground">
                {path.description}
              </p>
            </div>
          ))}
        </div>
      </div>
    </LandingSection>
  );
}
