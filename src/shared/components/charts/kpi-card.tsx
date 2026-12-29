import { TrendingDown, TrendingUp, type LucideIcon } from "lucide-react";
import { cn } from "@/shared/lib/utils";

interface KpiCardProps {
  label?: string;
  title?: string;
  value: string;
  icon?: LucideIcon;
  isLoading?: boolean;
  trend?: string;
  trendUp?: boolean;
  /** Card isolado, fora de um StatsGrid: desenha a própria superfície */
  standalone?: boolean;
  className?: string;
}

export function KpiCard({
  label,
  title,
  value,
  icon: Icon,
  isLoading,
  trend,
  trendUp,
  standalone,
  className,
}: KpiCardProps) {
  const heading = title ?? label ?? "";

  return (
    <div
      className={cn(
        "relative flex h-full min-w-0 flex-col justify-center bg-card px-5 py-5 sm:px-6",
        standalone && "ui-panel",
        className,
      )}
    >
      {Icon && (
        <Icon
          className="absolute right-5 top-5 h-5 w-5 text-subtle-foreground"
          strokeWidth={1.75}
          aria-hidden
        />
      )}

      <div className="flex w-full min-w-0 flex-col items-start gap-2">
        <p className={cn("ui-microlabel text-sm!", Icon && "pr-8")}>{heading}</p>

        {isLoading ? (
          <div className="h-8 w-28 rounded-md bg-muted" />
        ) : (
          <>
            <p className="ui-metric text-[2rem] font-semibold leading-none text-foreground sm:text-[2.25rem]">
              {value}
            </p>
            {trend && (
              <span className={trendUp ? "ui-chip-positive" : "ui-chip-negative"}>
                {trendUp ? (
                  <TrendingUp className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                ) : (
                  <TrendingDown className="h-3.5 w-3.5" strokeWidth={2} aria-hidden />
                )}
                {trend}
              </span>
            )}
          </>
        )}
      </div>
    </div>
  );
}
