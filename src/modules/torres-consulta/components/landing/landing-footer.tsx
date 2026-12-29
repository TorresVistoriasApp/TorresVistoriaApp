import { Link } from "react-router-dom";
import { ROUTES } from "@/config/routes";
import { MARKETING_FOOTER } from "@/modules/torres-consulta/components/marketing/marketing-nav";
import { ConsultaBrandLogo } from "./consulta-brand-logo";

function FooterColumn({
  title,
  links,
}: {
  title: string;
  links: readonly { label: string; to: string }[];
}) {
  return (
    <div>
      <h3 className="text-sm font-semibold text-white">{title}</h3>
      <ul className="mt-2 lg:mt-3">
        {links.map((link) => (
          <li key={link.label}>
            <Link
              to={link.to}
              className="inline-flex min-h-11 items-center text-sm text-ink-muted transition-colors hover:text-white lg:min-h-9"
            >
              {link.label}
            </Link>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function LandingFooter() {
  return (
    <footer className="on-dark border-t border-white/10 bg-ink-deep">
      <div className="mx-auto max-w-7xl px-4 pb-8 pt-14 sm:px-6 sm:pt-16 lg:px-8">
        <div className="grid grid-cols-2 gap-x-6 gap-y-10 md:grid-cols-4 lg:grid-cols-[1.6fr_repeat(4,1fr)]">
          <div className="col-span-2 md:col-span-4 lg:col-span-1">
            <ConsultaBrandLogo size="md" showSubtitle={false} onDark />
            <p className="mt-5 max-w-xs text-sm leading-relaxed text-ink-muted">
              Consulta veicular por placa ou chassi, para quem quer comprar um usado sabendo o que
              está levando.
            </p>
          </div>

          <FooterColumn title="Produto" links={MARKETING_FOOTER.produto} />
          <FooterColumn title="Empresa" links={MARKETING_FOOTER.empresa} />
          <FooterColumn title="Acesso" links={MARKETING_FOOTER.suporte} />
          <FooterColumn title="Legal" links={MARKETING_FOOTER.legal} />
        </div>

        <div className="mt-12 flex flex-col gap-3 border-t border-white/10 pt-6 text-[13px] text-ink-subtle md:flex-row md:justify-between">
          <p>© {new Date().getFullYear()} Torres Consulta. Todos os direitos reservados.</p>
          <p>
            Parte do Ecossistema Torres. Conheça também a{" "}
            <Link
              to={ROUTES.vistoriaLogin}
              className="font-medium text-ink-foreground underline-offset-4 hover:underline"
            >
              Torres Vistoria
            </Link>
            .
          </p>
        </div>
        <p className="mt-3 text-xs text-ink-subtle">
          Imagem do carro: adaptada do modelo 3D{" "}
          <a
            href="https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/CarConcept"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2 hover:text-white"
          >
            CarConcept
          </a>
          , © 2024 Darmstadt Graphics Group GmbH e Eric Chadwick,{" "}
          <a
            href="https://creativecommons.org/licenses/by/4.0/deed.pt-br"
            target="_blank"
            rel="noreferrer"
            className="underline underline-offset-2 hover:text-white"
          >
            CC BY 4.0
          </a>
          .
        </p>
      </div>
    </footer>
  );
}
