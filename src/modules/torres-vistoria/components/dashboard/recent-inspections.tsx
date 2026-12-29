import { useRecentInspections } from "@/modules/torres-vistoria/hooks/use-dashboard";
import { useDashboardScope } from "@/modules/torres-vistoria/hooks/use-dashboard-scope";
import { formatDate } from "@/shared/lib/formatters";
import { ROUTES } from "@/config/routes";
import {
  InspectionRow,
  InspectionRowsSkeleton,
} from "@/modules/torres-vistoria/components/vistoria/inspection-row";

export function RecentInspections() {
  const { isCompanyView } = useDashboardScope();
  const { data: recent = [], isLoading } = useRecentInspections();

  return (
    <div className="ui-panel flex h-full flex-col overflow-hidden">
      <div className="ui-panel-header">
        <div className="min-w-0">
          <h3 className="text-base font-semibold">
            {isCompanyView ? "Últimas vistorias da empresa" : "Suas últimas vistorias"}
          </h3>
          <p className="mt-0.5 text-sm text-muted-foreground">
            {isCompanyView
              ? "Acesso rápido às vistorias mais recentes da equipe"
              : "Acesso rápido aos seus laudos recentes"}
          </p>
        </div>
      </div>

      <div className="divide-y divide-border">
        {isLoading ? (
          <InspectionRowsSkeleton />
        ) : recent.length === 0 ? (
          <p className="py-12 text-center text-sm text-muted-foreground">
            Nenhuma vistoria encontrada
          </p>
        ) : (
          recent.map((inspection) => (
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
          ))
        )}
      </div>
    </div>
  );
}
