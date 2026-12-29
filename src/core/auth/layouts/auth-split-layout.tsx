import type { ReactNode } from "react";
import { Link, Outlet } from "react-router-dom";
import { ROUTES } from "@/config/routes";
import { imageSrcSet, PUBLIC_IMAGES } from "@/shared/lib/public-images";
import { MAIN_CONTENT_ID, SkipLink } from "@/shared/components/skip-link";

interface AuthSplitLayoutProps {
  logo: ReactNode;
  logoAriaLabel: string;
  title: string;
  description: string;
}

/**
 * Acesso dos dois produtos: apresentação no grafite à esquerda, formulário à direita.
 * No celular a apresentação vira uma faixa com a marca e o formulário aparece de imediato.
 */
export function AuthSplitLayout({ logo, logoAriaLabel, title, description }: AuthSplitLayoutProps) {
  return (
    <div className="flex min-h-dvh flex-col bg-card md:grid md:grid-cols-[1fr_minmax(24rem,1fr)] lg:grid-cols-[1.15fr_1fr]">
      <SkipLink />

      <div className="on-dark relative overflow-hidden bg-ink-deep md:min-h-dvh">
        <img
          src={PUBLIC_IMAGES.studio.front[1400]}
          srcSet={imageSrcSet(PUBLIC_IMAGES.studio.front)}
          sizes="(min-width: 64rem) 54vw, 50vw"
          alt=""
          width={1400}
          height={1400}
          loading="lazy"
          decoding="async"
          className="absolute inset-x-0 bottom-0 hidden h-[72%] w-full object-cover object-[50%_60%] md:block"
        />
        <div className="relative px-5 py-4 sm:px-6 md:p-10 lg:p-14">
          <Link to={ROUTES.consultaLanding} aria-label={logoAriaLabel} className="block w-fit rounded-sm">
            {logo}
          </Link>
          <div className="hidden max-w-lg md:mt-14 md:block lg:mt-20">
            <p className="text-balance font-display text-[2.25rem] font-semibold leading-[1.06] tracking-[-0.02em] text-white lg:text-[3rem]">
              {title}
            </p>
            <p className="mt-4 max-w-md text-pretty text-base leading-relaxed text-ink-muted lg:text-lg">
              {description}
            </p>
          </div>
        </div>
      </div>

      <main
        id={MAIN_CONTENT_ID}
        tabIndex={-1}
        className="mx-auto flex w-full max-w-md flex-1 flex-col px-5 pb-[max(2rem,env(safe-area-inset-bottom))] pt-8 sm:px-6 md:justify-center md:py-12"
      >
        <Outlet />
      </main>
    </div>
  );
}
