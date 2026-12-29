import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/shared/lib/utils";

interface SidebarCollapseToggleProps {
  collapsed: boolean;
  onToggle: () => void;
  className?: string;
}

export function SidebarCollapseToggle({
  collapsed,
  onToggle,
  className,
}: SidebarCollapseToggleProps) {
  const label = collapsed ? "Expandir menu" : "Recolher menu";

  return (
    <button
      type="button"
      onClick={onToggle}
      aria-label={label}
      title={label}
      className={cn(
        "group flex h-9 min-h-9 w-9 shrink-0 items-center justify-center rounded-md",
        "text-ink-muted",
        "transition-colors duration-150",
        "hover:bg-white/10 hover:text-white",
        className,
      )}
    >
      {collapsed ? (
        <ChevronRight
          className="h-4 w-4 transition-transform group-hover:translate-x-0.5"
          aria-hidden
        />
      ) : (
        <ChevronLeft
          className="h-4 w-4 transition-transform group-hover:-translate-x-0.5"
          aria-hidden
        />
      )}
    </button>
  );
}
