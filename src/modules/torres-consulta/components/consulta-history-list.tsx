import { Link } from "react-router-dom";
import { ChevronRight } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { cn } from "@/shared/lib/utils";
import { formatDateTime } from "@/shared/lib/formatters";
import { EmptyState } from "@/shared/components/empty-state";
import { getQueryLabel } from "@/modules/torres-consulta/domain/query-catalog";
import {
  formatPlate,
  maskChassisForDisplay,
} from "@/modules/torres-consulta/domain/value-objects";
import { ConsultaStatus, type Consulta } from "@/modules/torres-consulta/domain/entities/consulta";

const STATUS_STYLES: Record<ConsultaStatus, { label: string; className: string }> = {
  [ConsultaStatus.PROCESSING]: {
    label: "Processando",
    className: "ui-chip-warning",
  },
  [ConsultaStatus.COMPLETED]: {
    label: "Concluída",
    className: "ui-chip-positive",
  },
  [ConsultaStatus.FAILED]: {
    label: "Falhou",
    className: "ui-chip-negative",
  },
};

export function ConsultaHistoryList({ consultas }: { consultas: Consulta[] }) {
  if (consultas.length === 0) {
    return (
      <EmptyState
        title="Nenhuma consulta ainda"
        description="As consultas realizadas pela sua equipe aparecem aqui."
      />
    );
  }

  return (
    <ul className="ui-panel divide-y divide-border overflow-hidden">
      {consultas.map((consulta) => {
        const status = STATUS_STYLES[consulta.status];
        return (
          <li key={consulta.id}>
            <Link
              to={ROUTES.consultaDetail(consulta.id)}
              className="flex items-center gap-4 px-5 py-4 transition-colors duration-150 hover:bg-muted md:px-6"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate font-mono text-[15px] font-semibold tracking-wider">
                  {consulta.plate
                    ? formatPlate(consulta.plate)
                    : maskChassisForDisplay(consulta.chassis ?? "")}
                </p>
                <p className="mt-0.5 truncate text-sm text-muted-foreground">
                  {getQueryLabel(consulta.type)} · {formatDateTime(consulta.createdAt)}
                </p>
              </div>
              <span
                className={cn("shrink-0", status.className)}
              >
                {status.label}
              </span>
              <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />
            </Link>
          </li>
        );
      })}
    </ul>
  );
}
