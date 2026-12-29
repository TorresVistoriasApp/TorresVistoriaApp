import { Outlet } from "react-router-dom";
import type { ReactNode } from "react";
import { Header } from "@/layouts/components/header";
import { Sidebar } from "@/layouts/components/sidebar";
import { MobileNav } from "@/layouts/components/mobile-nav";
import { MobileDrawer } from "@/layouts/components/mobile-drawer";
import { Footer } from "@/layouts/components/footer";
import { useUiStore } from "@/shared/stores/ui-store";
import { MAIN_CONTENT_ID, SkipLink } from "@/shared/components/skip-link";
import { cn } from "@/shared/lib/utils";

export function AppShell({
  children,
  headerActions,
}: {
  children?: ReactNode;
  headerActions?: ReactNode;
}) {
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);

  return (
    <div className="min-h-dvh overflow-x-clip bg-canvas">
      <SkipLink />
      <aside
        className={cn(
          "sidebar-panel on-dark fixed inset-y-0 left-0 z-30 hidden flex-col overflow-visible transition-[width] duration-200 ease-out md:flex",
          sidebarCollapsed ? "w-[76px]" : "w-[256px]",
        )}
      >
        <div
          className={cn(
            "flex h-full w-full flex-col overflow-y-auto overflow-x-visible",
            sidebarCollapsed ? "items-center px-2.5 pb-4 pt-2" : "px-3 pb-4 pt-0",
          )}
        >
          <Sidebar />
        </div>
      </aside>

      <div
        className={cn(
          "flex min-h-dvh w-full min-w-0 flex-col overflow-x-clip transition-[padding] duration-200 ease-out",
          sidebarCollapsed ? "md:pl-[76px]" : "md:pl-[256px]",
        )}
      >
        <Header actions={headerActions} />
        <main
          id={MAIN_CONTENT_ID}
          className="w-full min-w-0 max-w-full flex-1 overflow-x-clip px-4 py-6 pb-28 sm:px-6 md:pb-10 lg:px-8 lg:py-8"
          tabIndex={-1}
        >
          {children ?? <Outlet />}
        </main>
        <Footer />
      </div>

      <MobileDrawer />
      <MobileNav />
    </div>
  );
}
