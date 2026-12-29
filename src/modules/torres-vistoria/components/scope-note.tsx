import { Link } from "react-router-dom";
import { Button } from "@/shared/ui/button";
import { ROUTES } from "@/config/routes";

interface ScopeNoteProps {
  title: string;
  description: string;
}

/** Aviso de que a tela mostra só os dados da própria pessoa, com atalho para as vistorias dela. */
export function ScopeNote({ title, description }: ScopeNoteProps) {
  return (
    <div className="flex flex-col gap-x-4 gap-y-1 border-l-2 border-primary pl-4 text-sm sm:flex-row sm:items-center sm:justify-between">
      <p className="text-muted-foreground">
        <span className="font-semibold text-foreground">{title}</span> {description}
      </p>
      <Button
        asChild
        variant="ghost"
        size="sm"
        className="shrink-0 self-start px-0 text-foreground underline underline-offset-4 hover:bg-transparent sm:self-auto"
      >
        <Link to={ROUTES.inspections}>Ver minhas vistorias</Link>
      </Button>
    </div>
  );
}
