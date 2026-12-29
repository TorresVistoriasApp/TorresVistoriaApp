import { imageSrcSet, PUBLIC_IMAGES } from "@/shared/lib/public-images";
import { HeroConsultaForm } from "./hero-consulta-form";

const { hero, heroMobile } = PUBLIC_IMAGES.studio;

/**
 * Hero da landing: promessa e busca à esquerda, carro à direita.
 * A placa do carro é a mesma do relatório de exemplo, e o campo de busca é uma placa.
 */
export function HeroSection() {
  return (
    <section
      id="inicio"
      className="landing-hero-cinematic on-dark relative flex flex-col overflow-hidden pt-16 sm:pt-[4.5rem] lg:min-h-[min(100svh,54rem)]"
    >
      <div className="relative z-10 mx-auto flex w-full max-w-7xl flex-1 flex-col justify-center px-4 pt-10 sm:px-6 sm:pt-16 lg:px-8 lg:py-16">
        <div className="max-w-[36rem]">
          <h1 className="landing-hero-enter text-balance text-[2.5rem] font-semibold leading-[1.04] sm:text-[3.5rem] lg:text-[4rem]">
            O passado do carro, antes de você fechar negócio.
          </h1>
          <p className="landing-hero-enter landing-hero-enter-delay-2 mt-5 max-w-[30rem] text-pretty text-base leading-relaxed text-ink-muted sm:mt-6 sm:text-lg">
            Leilão, sinistro, roubo e restrições em um relatório claro. Informe a placa ou o chassi
            e pague só pela consulta que precisar.
          </p>
          <div className="landing-hero-enter landing-hero-enter-delay-4 mt-8 sm:mt-10">
            <HeroConsultaForm />
          </div>
        </div>
      </div>

      <div
        className="pointer-events-none relative -mt-2 sm:mx-auto sm:max-w-2xl lg:absolute lg:inset-0 lg:mt-0 lg:max-w-none"
        aria-hidden
      >
        <picture>
          <source media="(min-width: 64rem)" srcSet={imageSrcSet(hero)} sizes="100vw" type="image/webp" />
          <img
            src={hero[1600]}
            srcSet={imageSrcSet(heroMobile)}
            sizes="(min-width: 40rem) 42rem, 100vw"
            alt=""
            width={1200}
            height={960}
            decoding="async"
            fetchPriority="high"
            className="landing-hero-photo h-auto w-full lg:h-full lg:object-cover lg:object-[25%_50%]"
          />
        </picture>
        <div className="landing-hero-cinematic-veil absolute inset-0 hidden lg:block" />
      </div>
    </section>
  );
}
