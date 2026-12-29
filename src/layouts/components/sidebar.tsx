import { cn } from "@/shared/lib/utils";
import { APP_NAME } from "@/config/app";
import { getNavSections } from "@/routes/navigation";
import { usePermission } from "@/core/rbac/use-permission";
import { BrandLogo } from "@/shared/components/brand-logo";
import { SidebarProfile } from "@/layouts/components/sidebar-profile";
import { SidebarCollapseToggle } from "@/layouts/components/sidebar-collapse-toggle";
import { SidebarNav } from "@/layouts/components/sidebar-nav";
import { useUiStore } from "@/shared/stores/ui-store";

interface SidebarProps {
  className?: string;
  onNavigate?: () => void;
  embedded?: boolean;
}

export function Sidebar({ className, onNavigate, embedded }: SidebarProps) {
  const { has, hasAny } = usePermission();
  const sidebarCollapsed = useUiStore((s) => s.sidebarCollapsed);
  const toggleSidebarCollapsed = useUiStore((s) => s.toggleSidebarCollapsed);
  const collapsed = !embedded && sidebarCollapsed;
  const navSections = getNavSections({ has, hasAny });

  return (
    <aside className={cn("flex h-full w-full flex-col", className)}>
      {!embedded &&
        (collapsed ? (
          <div className="mb-2 flex w-full shrink-0 flex-col items-center gap-1">
            <BrandLogo variant="mark" align="center" className="h-11 w-11" onDark />
            <SidebarCollapseToggle collapsed onToggle={toggleSidebarCollapsed} />
          </div>
        ) : (
          <div className="relative mb-3 flex h-16 w-full shrink-0 items-center justify-between gap-2 border-b border-white/10 pl-2">
            <BrandLogo size="sm" variant="full" align="left" onDark />
            <SidebarCollapseToggle
              collapsed={false}
              onToggle={toggleSidebarCollapsed}
              className="hidden md:inline-flex"
            />
          </div>
        ))}

      <nav aria-label="Navegação do painel" className={cn("flex-1", collapsed && "space-y-1.5")}>
        <SidebarNav sections={navSections} collapsed={collapsed} onNavigate={onNavigate} />
      </nav>

      <SidebarProfile className="mt-6" collapsed={collapsed} />
      {!collapsed && <p className="mt-3 px-2 text-xs text-ink-subtle">{APP_NAME} · v0.1</p>}
    </aside>
  );
}
