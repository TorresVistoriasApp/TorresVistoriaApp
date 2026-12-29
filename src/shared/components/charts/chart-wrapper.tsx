import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/shared/lib/utils";

export function ChartWrapper({
  title,
  description,
  children,
  className,
  icon: Icon,
}: {
  title?: string;
  description?: string;
  children: ReactNode;
  className?: string;
  icon?: LucideIcon;
}) {
  return (
    <div className={cn("ui-panel overflow-hidden", className)}>
      {(title || description) && (
        <div className="ui-panel-header">
          <div className="min-w-0">
            {title && <h3 className="text-base font-semibold">{title}</h3>}
            {description && <p className="mt-0.5 text-sm text-muted-foreground">{description}</p>}
          </div>
          {Icon && (
            <Icon
              className="mt-0.5 h-5 w-5 shrink-0 text-subtle-foreground"
              strokeWidth={1.75}
              aria-hidden
            />
          )}
        </div>
      )}
      <div className="ui-panel-body">{children}</div>
    </div>
  );
}
