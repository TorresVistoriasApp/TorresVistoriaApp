import { useEffect, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { ChevronRight, Menu, X } from "lucide-react";
import { ROUTES } from "@/config/routes";
import {
  MARKETING_HEADER_NAV,
  MARKETING_PAGE_NAV,
} from "@/modules/torres-consulta/components/marketing/marketing-nav";
import { Button } from "@/shared/ui/button";
import { cn } from "@/shared/lib/utils";
import { ConsultaBrandLogo } from "./consulta-brand-logo";

/** Cabeçalho das páginas públicas: grafite sólido, igual em todas elas. */
export function LandingHeader() {
  const { pathname } = useLocation();
  const [mobileOpen, setMobileOpen] = useState(false);

  const closeMobileMenu = () => setMobileOpen(false);

  useEffect(() => {
    document.body.style.overflow = mobileOpen ? "hidden" : "";
    return () => {
      document.body.style.overflow = "";
    };
  }, [mobileOpen]);

  useEffect(() => {
    if (!mobileOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeMobileMenu();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [mobileOpen]);

  return (
    <>
      <header className="landing-header on-dark fixed inset-x-0 top-0 z-50 border-b border-white/10 bg-ink-deep">
        <div className="mx-auto flex h-16 max-w-7xl items-center gap-6 px-4 sm:h-[4.5rem] sm:px-6 lg:px-8">
          <Link
            to={ROUTES.consultaLanding}
            aria-label="Torres Consulta, início"
            className="shrink-0 rounded-sm"
          >
            <ConsultaBrandLogo size="sm" showSubtitle={false} onDark />
          </Link>

          <nav
            className="ml-6 hidden h-full items-stretch gap-1 lg:flex"
            aria-label="Navegação principal"
          >
            {MARKETING_HEADER_NAV.map((item) => {
              const isActive = pathname === item.to;
              return (
                <Link
                  key={item.to}
                  to={item.to}
                  aria-current={isActive ? "page" : undefined}
                  className={cn(
                    "relative inline-flex items-center px-3 text-[15px] font-medium transition-colors duration-150",
                    "after:absolute after:inset-x-3 after:bottom-0 after:h-0.5 after:bg-primary after:transition-opacity after:duration-150",
                    isActive
                      ? "text-white after:opacity-100"
                      : "text-ink-muted after:opacity-0 hover:text-white",
                  )}
                >
                  {item.label}
                </Link>
              );
            })}
          </nav>

          <div className="ml-auto flex items-center gap-2">
            <Button
              variant="ghost"
              className="hidden text-white hover:bg-white/10 hover:text-white sm:inline-flex"
              asChild
            >
              <Link to={ROUTES.consultaLogin}>Entrar</Link>
            </Button>
            <Button className="hidden lg:inline-flex" asChild>
              <Link to={ROUTES.consultar}>Consultar veículo</Link>
            </Button>
            <button
              type="button"
              className="flex h-11 w-11 items-center justify-center rounded-md text-white transition-colors duration-150 hover:bg-white/10 lg:hidden"
              onClick={() => setMobileOpen(!mobileOpen)}
              aria-expanded={mobileOpen}
              aria-controls="landing-mobile-menu"
              aria-label={mobileOpen ? "Fechar menu" : "Abrir menu"}
            >
              {mobileOpen ? <X className="h-6 w-6" /> : <Menu className="h-6 w-6" />}
            </button>
          </div>
        </div>
      </header>

      {mobileOpen && (
        <div
          id="landing-mobile-menu"
          className="on-dark fixed inset-0 z-[60] flex flex-col bg-ink-deep lg:hidden"
          role="dialog"
          aria-modal="true"
          aria-label="Menu de navegação"
        >
          <div className="flex h-16 shrink-0 items-center justify-between border-b border-white/10 px-4 sm:h-[4.5rem] sm:px-6">
            <ConsultaBrandLogo size="sm" showSubtitle={false} onDark />
            <button
              type="button"
              autoFocus
              className="flex h-11 w-11 items-center justify-center rounded-md text-white hover:bg-white/10"
              onClick={closeMobileMenu}
              aria-label="Fechar menu"
            >
              <X className="h-6 w-6" />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-4 pb-[max(1.25rem,env(safe-area-inset-bottom))] pt-4 sm:px-6">
            <nav aria-label="Navegação mobile">
              {MARKETING_PAGE_NAV.map((item) => {
                const isActive = pathname === item.to;
                return (
                  <Link
                    key={item.to}
                    to={item.to}
                    onClick={closeMobileMenu}
                    aria-current={isActive ? "page" : undefined}
                    className={cn(
                      "flex min-h-16 items-center justify-between border-b border-white/10 font-display text-2xl font-medium",
                      isActive ? "text-primary" : "text-white",
                    )}
                  >
                    {item.label}
                    <ChevronRight className="h-5 w-5 text-ink-subtle" aria-hidden />
                  </Link>
                );
              })}
              <Link
                to={ROUTES.vistoriaLogin}
                onClick={closeMobileMenu}
                className="flex min-h-16 items-center justify-between border-b border-white/10 font-display text-2xl font-medium text-white"
              >
                Sou vistoriador
                <ChevronRight className="h-5 w-5 text-ink-subtle" aria-hidden />
              </Link>
            </nav>

            <div className="mt-auto grid gap-3 pt-8">
              <Button size="lg" asChild>
                <Link to={ROUTES.consultar} onClick={closeMobileMenu}>
                  Consultar veículo
                </Link>
              </Button>
              <Button size="lg" variant="outlineOnDark" asChild>
                <Link to={ROUTES.consultaLogin} onClick={closeMobileMenu}>
                  Entrar na conta
                </Link>
              </Button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
