import { NavLink } from "react-router-dom";
import { cn } from "@/shared/lib/utils";
import type { NavLinkItem, NavSection } from "@/routes/navigation";

interface SidebarNavProps {
  sections: NavSection[];
  collapsed: boolean;
  onNavigate?: () => void;
}

function SidebarNavLink({
  item,
  collapsed,
  onNavigate,
}: {
  item: NavLinkItem;
  collapsed: boolean;
  onNavigate?: () => void;
}) {
  const { to, label, icon: Icon, end } = item;

  return (
    <NavLink
      to={to}
      end={end ?? to === "/"}
      onClick={onNavigate}
      title={collapsed ? label : undefined}
      aria-label={collapsed ? label : undefined}
      className={({ isActive }) =>
        cn(
          "relative flex items-center rounded-md text-sm font-medium transition-colors duration-150",
          collapsed
            ? cn(
                "mx-auto h-11 w-11 justify-center p-0",
                isActive
                  ? "bg-white/10 text-primary"
                  : "text-ink-muted hover:bg-white/5 hover:text-white",
              )
            : cn(
                "min-h-11 gap-3 px-3 py-2",
                isActive
                  ? "bg-white/10 text-white before:absolute before:inset-y-2 before:left-0 before:w-[3px] before:rounded-r-sm before:bg-primary"
                  : "text-ink-muted hover:bg-white/5 hover:text-white",
              ),
        )
      }
    >
      {({ isActive }) =>
        collapsed ? (
          <Icon className="h-[18px] w-[18px]" strokeWidth={isActive ? 2.25 : 2} />
        ) : (
          <>
            <Icon
              className={cn("h-[18px] w-[18px] shrink-0", isActive && "text-primary")}
              strokeWidth={2}
              aria-hidden
            />
            {label}
          </>
        )
      }
    </NavLink>
  );
}

export function SidebarNav({ sections, collapsed, onNavigate }: SidebarNavProps) {
  return (
    <>
      {sections.map((section, index) => (
        <div
          key={section.title}
          className={cn(
            "space-y-0.5",
            index > 0 && (collapsed ? "mt-2 border-t border-white/10 pt-2" : "mt-5"),
          )}
        >
          {!collapsed && (
            <p className="mb-1 px-3 text-xs font-medium text-ink-subtle">{section.title}</p>
          )}

          {section.items.map((item) => (
            <SidebarNavLink
              key={item.to}
              item={item}
              collapsed={collapsed}
              onNavigate={onNavigate}
            />
          ))}
        </div>
      ))}
    </>
  );
}
