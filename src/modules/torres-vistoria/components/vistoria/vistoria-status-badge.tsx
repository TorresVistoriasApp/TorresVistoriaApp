import { InspectionStatus } from "@/modules/torres-vistoria/domain/enums";
import { cn } from "@/shared/lib/utils";

const labels: Record<string, string> = {
  [InspectionStatus.DRAFT]: "Rascunho",
  [InspectionStatus.COMPLETED]: "Concluída",
  [InspectionStatus.ARCHIVED]: "Arquivada",
};

const styles: Record<string, { box: string; dot: string }> = {
  [InspectionStatus.DRAFT]: {
    box: "bg-warning-subtle text-warning",
    dot: "bg-warning",
  },
  [InspectionStatus.COMPLETED]: {
    box: "bg-success-subtle text-success",
    dot: "bg-success",
  },
};

const neutral = {
  box: "bg-muted text-muted-foreground",
  dot: "bg-subtle-foreground",
};

export function VistoriaStatusBadge({ status }: { status: string }) {
  const style = styles[status] ?? neutral;
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap rounded-md px-2 py-1 text-xs font-semibold leading-none",
        style.box,
      )}
    >
      <span className={cn("h-1.5 w-1.5 rounded-full", style.dot)} aria-hidden />
      {labels[status] ?? status}
    </span>
  );
}
