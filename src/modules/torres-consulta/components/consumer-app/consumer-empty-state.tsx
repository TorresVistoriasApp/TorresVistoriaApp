import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { Button } from "@/shared/ui/button";

interface ConsumerEmptyStateProps {
  title: string;
  description: string;
}

/** Sem consultas ainda: mostra o que vai aparecer aqui e leva à primeira consulta. */
export function ConsumerEmptyState({ title, description }: ConsumerEmptyStateProps) {
  return (
    <div className="ui-panel flex flex-col items-start gap-6 border-dashed border-border-strong p-6 sm:flex-row sm:items-center sm:p-8">
      <span className="plate w-40 shrink-0 opacity-60" aria-hidden>
        <span className="plate-band h-4" />
        <span className="plate-code px-3 py-3 text-2xl leading-none text-subtle-foreground">
          ABC1D23
        </span>
      </span>
      <div className="min-w-0 flex-1">
        <p className="font-display text-xl font-semibold text-foreground">{title}</p>
        <p className="mt-1.5 max-w-md text-[15px] leading-relaxed text-muted-foreground">
          {description}
        </p>
      </div>
      <Button asChild className="w-full shrink-0 sm:w-auto">
        <Link to={ROUTES.consultaAppNovaConsulta}>
          Fazer uma consulta
          <ArrowRight className="h-4 w-4" aria-hidden />
        </Link>
      </Button>
    </div>
  );
}
