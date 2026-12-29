import { NavLink } from "react-router-dom";
import { FileSearch, Home, Search, User } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { cn } from "@/shared/lib/utils";

const NAV_ITEMS = [
  { to: ROUTES.consultaApp, label: "Início", icon: Home, end: true },
  { to: ROUTES.consultaAppNovaConsulta, label: "Consultar", icon: Search, end: true },
  { to: ROUTES.consultaAppConsultas, label: "Consultas", icon: FileSearch, end: false },
  { to: ROUTES.consultaAppMinhaConta, label: "Conta", icon: User, end: false },
] as const;

/** Barra inferior do celular, no mesmo desenho da usada no painel Torres Vistoria. */
export function ConsumerBottomNav() {
  return (
    <nav
      className="safe-area-inset-bottom fixed inset-x-0 bottom-0 z-40 border-t border-border bg-card md:hidden"
      aria-label="Navegação principal"
    >
      <div className="mx-auto flex max-w-lg items-stretch px-1">
        {NAV_ITEMS.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.end}
            className={({ isActive }) =>
              cn(
                "relative flex min-h-[60px] min-w-0 flex-1 basis-0 flex-col items-center justify-center gap-1 px-0.5 py-1.5 text-xs font-medium leading-tight transition-colors duration-150",
                isActive
                  ? "font-semibold text-foreground before:absolute before:inset-x-5 before:top-0 before:h-[3px] before:bg-primary [&>svg]:text-primary"
                  : "text-muted-foreground hover:text-foreground",
              )
            }
          >
            <item.icon className="h-5 w-5 shrink-0" strokeWidth={2} aria-hidden />
            {item.label}
          </NavLink>
        ))}
      </div>
    </nav>
  );
}
