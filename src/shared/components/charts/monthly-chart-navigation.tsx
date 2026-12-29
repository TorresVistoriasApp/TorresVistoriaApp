import { ChevronLeft, ChevronRight } from "lucide-react";

const navButtonClass =
  "inline-flex h-9 min-h-9 w-9 items-center justify-center rounded-md border border-border-strong bg-card text-muted-foreground transition-colors duration-150 hover:bg-muted hover:text-foreground disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-card disabled:hover:text-muted-foreground";

interface MonthlyChartNavigationProps {
  rangeLabel: string;
  canPrevious: boolean;
  canNext: boolean;
  onPrevious: () => void;
  onNext: () => void;
}

export function MonthlyChartNavigation({
  rangeLabel,
  canPrevious,
  canNext,
  onPrevious,
  onNext,
}: MonthlyChartNavigationProps) {
  return (
    <div className="mb-4 flex items-center justify-between gap-3">
      <div className="min-w-0">
        <span className="sr-only">Período: </span>
        <span className="ui-metric block truncate text-sm font-medium text-foreground">
          {rangeLabel}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          className={navButtonClass}
          onClick={onPrevious}
          disabled={!canPrevious}
          aria-label="Ver meses anteriores"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>
        <button
          type="button"
          className={navButtonClass}
          onClick={onNext}
          disabled={!canNext}
          aria-label="Ver próximos meses"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
      </div>
    </div>
  );
}
