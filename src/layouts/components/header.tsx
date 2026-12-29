import type { ReactNode } from "react";
import { ChevronDown, LogOut, Menu } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { ProductCrossLink } from "@/modules/torres-consulta/components/landing/product-cross-link";
import { isEnabled } from "@/core/feature-flags";
import { useAuth } from "@/core/auth/use-auth";
import { useUser } from "@/core/auth/user-context";
import { Button } from "@/shared/ui/button";
import { UserAvatar } from "@/shared/components/user-avatar";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/shared/ui/dropdown-menu";
import { useUiStore } from "@/shared/stores/ui-store";
import { cn } from "@/shared/lib/utils";

/** `actions`: itens do provedor (sincronização, notificações, empresa), antes do menu da conta. */
export function Header({ actions }: { actions?: ReactNode }) {
  const { signOut } = useAuth();
  const { fullName, email, avatarUrl } = useUser();
  const setSidebarOpen = useUiStore((s) => s.setSidebarOpen);
  const displayName = fullName ?? email ?? "Usuário";
  const consultaEnabled = isEnabled("torres-consulta");

  return (
    <>
      <header className="fixed inset-x-0 top-0 z-20 max-w-full overflow-x-clip border-b border-border bg-card md:sticky">
        <div className="flex h-16 items-center justify-between gap-2 px-4 sm:gap-4 sm:px-6 lg:px-8">
          <div className="flex min-w-0 flex-1 items-center gap-1.5 sm:gap-2">
            <Button
              variant="ghost"
              size="icon"
              onClick={() => setSidebarOpen(true)}
              aria-label="Abrir menu"
              className="shrink-0 md:hidden"
            >
              <Menu className="h-5 w-5" />
            </Button>
            <p className="truncate font-display text-base font-medium text-foreground">
              Boas vindas, {displayName}!
            </p>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <ProductCrossLink
              to={consultaEnabled ? ROUTES.consultaNew : ROUTES.consultaLanding}
              label={consultaEnabled ? "Torres Consulta" : "Conhecer Torres Consulta"}
              className="hidden min-h-11 px-3 text-sm font-medium lg:inline-flex"
            />
            {actions}
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button
                  type="button"
                  aria-label="Abrir menu da conta"
                  className={cn(
                    "group flex items-center gap-2 rounded-md px-1.5 py-1",
                    "transition-colors duration-150 hover:bg-muted",
                    "data-[state=open]:bg-muted",
                    "sm:gap-2.5 sm:px-2",
                  )}
                >
                  <UserAvatar name={fullName ?? email} avatarUrl={avatarUrl} size="sm" />
                  <div className="hidden min-w-0 max-w-44 text-left xl:block">
                    <p className="truncate text-sm font-medium">{displayName}</p>
                  </div>
                  <ChevronDown
                    className="h-4 w-4 shrink-0 text-muted-foreground transition-transform duration-200 group-data-[state=open]:rotate-180"
                    aria-hidden
                  />
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                <DropdownMenuItem
                  onClick={() => void signOut()}
                  className="text-destructive focus:bg-destructive/10 focus:text-destructive"
                >
                  <LogOut className="h-4 w-4" />
                  Sair
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>
      </header>
      <div className="h-16 shrink-0 md:hidden" aria-hidden="true" />
    </>
  );
}
