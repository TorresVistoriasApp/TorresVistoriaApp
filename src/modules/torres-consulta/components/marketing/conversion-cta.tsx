import { Link } from "react-router-dom";
import { ArrowRight, FileSearch } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { Button } from "@/shared/ui/button";
import { cn } from "@/shared/lib/utils";

interface ConversionCtaProps {
  title?: string;
  description?: string;
  className?: string;
  showSampleLink?: boolean;
}

export function ConversionCta({
  title = "Não feche negócio no escuro",
  description = "Na Torres Consulta você vê o histórico completo em poucos minutos e compra com mais tranquilidade.",
  className,
  showSampleLink = true,
}: ConversionCtaProps) {
  return (
    <section
      className={cn(
        "on-dark rounded-xl bg-ink p-7 sm:p-10 md:flex md:items-end md:justify-between md:gap-10",
        className,
      )}
    >
      <div className="max-w-xl">
        <h2 className="text-2xl font-semibold text-white sm:text-[2rem]">{title}</h2>
        <p className="mt-3 text-base leading-relaxed text-ink-muted">{description}</p>
      </div>
      <div className="mt-6 flex shrink-0 flex-col gap-3 sm:flex-row md:mt-0">
        <Button size="lg" asChild>
          <Link to={ROUTES.consultaLanding}>
            Consultar meu veículo
            <ArrowRight className="h-4 w-4" />
          </Link>
        </Button>
        {showSampleLink && (
          <Button variant="outlineOnDark" size="lg" asChild>
            <Link to={ROUTES.relatorioExemplo}>
              <FileSearch className="h-4 w-4" />
              Ver relatório de exemplo
            </Link>
          </Button>
        )}
      </div>
    </section>
  );
}
