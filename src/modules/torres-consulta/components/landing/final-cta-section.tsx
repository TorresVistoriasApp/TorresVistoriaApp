import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { imageSrcSet, PUBLIC_IMAGES } from "@/shared/lib/public-images";
import { Button } from "@/shared/ui/button";
import { ScrollReveal } from "./scroll-reveal";

export function FinalCtaSection() {
  return (
    <section
      aria-labelledby="final-cta-title"
      className="on-dark relative overflow-hidden bg-ink-deep"
    >
      <div className="mx-auto max-w-7xl px-4 sm:px-6 lg:px-8">
        <ScrollReveal className="relative z-10 pt-20 md:max-w-[50%] md:py-36">
          <h2
            id="final-cta-title"
            className="text-balance text-[2.5rem] font-semibold leading-[1.04] text-white sm:text-[3.25rem]"
          >
            Não feche negócio no escuro.
          </h2>
          <p className="mt-5 max-w-md text-pretty text-lg leading-relaxed text-ink-muted">
            Informe a placa ou o chassi e veja o histórico do carro antes de assinar.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:flex-wrap">
            <Button size="lg" asChild>
              <Link to={ROUTES.consultar}>
                Consultar meu veículo
                <ArrowRight className="h-4 w-4" aria-hidden />
              </Link>
            </Button>
            <Button size="lg" variant="outlineOnDark" asChild>
              <Link to={ROUTES.relatorioExemplo}>Ver relatório de exemplo</Link>
            </Button>
          </div>
        </ScrollReveal>
      </div>
      <img
        src={PUBLIC_IMAGES.studio.front[1400]}
        srcSet={imageSrcSet(PUBLIC_IMAGES.studio.front)}
        sizes="(min-width: 48rem) 50vw, 100vw"
        alt=""
        width={1400}
        height={1400}
        loading="lazy"
        decoding="async"
        className="aspect-[5/4] w-full object-cover object-[50%_75%] md:absolute md:inset-y-0 md:right-0 md:aspect-auto md:h-full md:w-1/2"
      />
    </section>
  );
}
