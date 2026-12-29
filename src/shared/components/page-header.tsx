import type { ReactNode } from "react";
import { cn } from "@/shared/lib/utils";

interface PageHeaderProps {
  title: string;
  description?: string;
  actions?: ReactNode;
  className?: string;
  testId?: string;
  badge?: string;
}

export function PageHeader({
  title,
  description,
  actions,
  className,
  testId,
  badge,
}: PageHeaderProps) {
  return (
    <div className={cn("min-w-0", className)}>
      <div className="flex min-w-0 flex-col gap-4 sm:flex-row sm:items-end sm:justify-between">
        <div className="min-w-0">
          {badge && <p className="mb-1 text-sm font-medium text-muted-foreground">{badge}</p>}
          <h1
            className="text-balance text-[1.75rem] font-semibold leading-[1.1] sm:text-[2.125rem]"
            data-testid={testId}
          >
            {title}
          </h1>
          {description && (
            <p className="mt-1.5 max-w-2xl text-pretty text-base leading-relaxed text-muted-foreground">
              {description}
            </p>
          )}
        </div>
        {actions && (
          <div className="flex w-full min-w-0 max-w-full shrink-0 flex-wrap items-stretch gap-2 sm:w-auto sm:items-center">
            {actions}
          </div>
        )}
      </div>
    </div>
  );
}
