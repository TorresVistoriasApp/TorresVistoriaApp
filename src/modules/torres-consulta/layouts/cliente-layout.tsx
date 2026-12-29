import { Link, NavLink, Outlet } from "react-router-dom";
import { Plus } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { useAuth } from "@/core/auth/use-auth";
import { usePrincipal } from "@/core/auth/use-principal";
import { PrincipalType } from "@/core/rbac/roles";
import { Button } from "@/shared/ui/button";
import { ConsultaBrandLogo } from "@/modules/torres-consulta/components/landing/consulta-brand-logo";
import { ConsumerAccountMenu } from "@/modules/torres-consulta/components/consumer-app/consumer-account-menu";
import { ConsumerBottomNav } from "@/modules/torres-consulta/components/consumer-app/consumer-bottom-nav";
import { MAIN_CONTENT_ID, SkipLink } from "@/shared/components/skip-link";
import { cn } from "@/shared/lib/utils";

const DESKTOP_NAV = [
  { to: ROUTES.consultaApp, label: "Início", end: true },
  { to: ROUTES.consultaAppConsultas, label: "Consultas", end: false },
  { to: ROUTES.consultaAppMinhaConta, label: "Minha conta", end: false },
] as const;

export function ClienteLayout() {
  const { signOut } = useAuth();
  const { resolution } = usePrincipal();

  const displayName =
    resolution.status === "resolved" && resolution.principalType === PrincipalType.CUSTOMER
      ? resolution.consumerProfile.full_name
      : "Cliente";

  return (
    <div className="consulta-page min-h-dvh text-foreground">
      <SkipLink />
      <header className="on-dark sticky top-0 z-40 border-b border-white/10 bg-ink-deep">
        <div className="mx-auto flex h-16 max-w-6xl items-center gap-3 px-4 lg:gap-6 sm:px-6 lg:px-8">
          <Link
            to={ROUTES.consultaApp}
            className="shrink-0 rounded-sm"
            aria-label="Torres Consulta, início"
          >
            <ConsultaBrandLogo size="sm" showSubtitle={false} onDark />
          </Link>

          <nav
            className="hidden h-full lg:ml-4 items-stretch gap-1 md:flex"
            aria-label="Navegação da conta"
          >
            {DESKTOP_NAV.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                end={item.end}
                className={({ isActive }) =>
                  cn(
                    "relative inline-flex items-center whitespace-nowrap px-2.5 lg:px-3 text-[15px] font-medium transition-colors duration-150",
                    "after:absolute after:inset-x-2.5 after:bottom-0 lg:after:inset-x-3 after:h-0.5 after:bg-primary",
                    isActive
                      ? "text-white after:opacity-100"
                      : "text-ink-muted after:opacity-0 hover:text-white",
                  )
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>

          <div className="ml-auto flex items-center gap-2 sm:gap-3">
            <Button className="hidden md:inline-flex" asChild>
              <Link to={ROUTES.consultaAppNovaConsulta}>
                <Plus className="h-4 w-4" aria-hidden />
                Nova consulta
              </Link>
            </Button>
            <ConsumerAccountMenu displayName={displayName} onSignOut={signOut} />
          </div>
        </div>
      </header>

      <main
        id={MAIN_CONTENT_ID}
        className="mx-auto max-w-6xl px-4 pb-28 pt-6 sm:px-6 sm:pt-8 md:pb-16 lg:px-8 lg:pt-10"
        tabIndex={-1}
      >
        <Outlet />
      </main>

      <ConsumerBottomNav />
    </div>
  );
}
