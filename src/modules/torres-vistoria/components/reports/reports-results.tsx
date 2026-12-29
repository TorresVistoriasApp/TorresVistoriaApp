import { Link } from "react-router-dom";
import { ChevronRight, FileSearch } from "lucide-react";
import type { Inspection } from "@/modules/torres-vistoria/services/inspection-service";
import {
  InspectionPlate,
  InspectionRow,
  InspectionRowsSkeleton,
} from "@/modules/torres-vistoria/components/vistoria/inspection-row";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { EmptyState } from "@/shared/components/empty-state";
import { formatDate } from "@/shared/lib/formatters";
import { ROUTES } from "@/config/routes";
import { cn } from "@/shared/lib/utils";

type ReportsResultsProps = {
  inspections: Inspection[];
  isLoading?: boolean;
};

export function ReportsResults({ inspections, isLoading }: ReportsResultsProps) {
  const countLabel = `${inspections.length} vistoria${inspections.length !== 1 ? "s" : ""}`;

  return (
    <div className="ui-panel overflow-hidden">
      <div className="flex flex-col gap-3 border-b border-border px-5 py-3 sm:flex-row sm:items-center sm:justify-between md:px-6">
        <div>
          <h3 className="text-base font-semibold">Resultados</h3>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {isLoading ? "Carregando registros..." : countLabel}
          </p>
        </div>
        {!isLoading && inspections.length > 0 && (
          <p className="text-sm text-muted-foreground sm:text-right">
            Clique em uma linha para abrir o laudo
          </p>
        )}
      </div>

      {isLoading ? (
        <div className="divide-y divide-border">
          <InspectionRowsSkeleton rows={4} />
        </div>
      ) : inspections.length === 0 ? (
        <div className="p-5 md:p-6">
          <EmptyState
            title="Nenhuma vistoria encontrada"
            description="Ajuste os filtros ou limpe a busca para visualizar mais registros."
          />
        </div>
      ) : (
        <>
          <div className="hidden lg:block">
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="border-b border-border bg-muted">
                    {["#", "Veículo", "Placa", "Cliente", "Data", "Status", ""].map((header) => (
                      <th
                        key={header || "action"}
                        className={cn(
                          "ui-microlabel px-5 py-2.5 text-left md:px-6",
                          header === "" && "w-10",
                        )}
                      >
                        {header}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody className="divide-y divide-border">
                  {inspections.map((inspection) => (
                    <tr
                      key={inspection.id}
                      className="group transition-colors duration-150 hover:bg-muted"
                    >
                      <td className="px-5 py-3 md:px-6">
                        <span className="ui-metric text-muted-foreground">
                          #{inspection.inspection_number}
                        </span>
                      </td>
                      <td className="px-5 py-3 font-medium md:px-6">
                        <div className="space-y-0.5">
                          <p>
                            {inspection.brand} {inspection.model}
                          </p>
                          {inspection.inspection_purpose && (
                            <p className="text-xs text-muted-foreground">
                              {inspection.inspection_purpose}
                            </p>
                          )}
                        </div>
                      </td>
                      <td className="px-5 py-3 md:px-6">
                        <InspectionPlate plate={inspection.plate} />
                      </td>
                      <td className="max-w-[220px] truncate px-5 py-3 text-muted-foreground md:px-6">
                        {inspection.client_name}
                      </td>
                      <td className="whitespace-nowrap px-5 py-3 text-muted-foreground md:px-6">
                        {formatDate(inspection.inspection_date)}
                      </td>
                      <td className="px-5 py-3 md:px-6">
                        <VistoriaStatusBadge status={inspection.status} />
                      </td>
                      <td className="px-3 py-4 md:px-4">
                        <Link
                          to={ROUTES.inspection(inspection.id)}
                          className="inline-flex h-9 min-h-0 min-w-9 items-center justify-center rounded-md text-subtle-foreground transition-colors duration-150 hover:text-foreground group-hover:text-foreground"
                          aria-label={`Abrir vistoria #${inspection.inspection_number}`}
                        >
                          <ChevronRight className="h-4 w-4" />
                        </Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          <div className="divide-y divide-border lg:hidden">
            {inspections.map((inspection) => (
              <InspectionRow
                key={inspection.id}
                to={ROUTES.inspection(inspection.id)}
                number={`#${inspection.inspection_number}`}
                vehicle={`${inspection.brand} ${inspection.model}`}
                plate={inspection.plate}
                client={inspection.client_name}
                date={formatDate(inspection.inspection_date)}
                status={inspection.status}
              />
            ))}
          </div>
        </>
      )}

      {!isLoading && inspections.length > 0 && (
        <div className="flex items-center gap-2 border-t border-border bg-muted px-5 py-3 text-[13px] text-muted-foreground md:px-6">
          <FileSearch className="h-3.5 w-3.5 shrink-0" />
          <span>Os arquivos exportados incluem marca, modelo e demais campos do laudo.</span>
        </div>
      )}
    </div>
  );
}
