import type { Inspection } from "@/modules/torres-vistoria/services/inspection-service";
import { VistoriaCard } from "@/modules/torres-vistoria/components/vistoria/vistoria-card";
import { EmptyState } from "@/shared/components/empty-state";
import { LoadingSpinner } from "@/shared/components/loading-spinner";

export function VistoriaList({
  inspections,
  loading,
}: {
  inspections: Inspection[];
  loading: boolean;
}) {
  if (loading) {
    return (
      <div className="flex justify-center py-12">
        <LoadingSpinner />
      </div>
    );
  }

  if (inspections.length === 0) {
    return <EmptyState title="Nenhuma vistoria" description="Crie a primeira vistoria cautelar." />;
  }

  return (
    <div className="ui-panel overflow-hidden">
      <div
        className="hidden grid-cols-[7rem_1.4fr_1fr_6.5rem_7rem_2.75rem] gap-x-4 border-b border-border bg-muted px-5 py-2.5 md:grid"
        aria-hidden
      >
        {["Placa", "Veículo", "Cliente", "Data", "Status"].map((column) => (
          <span key={column} className="ui-microlabel">
            {column}
          </span>
        ))}
      </div>
      <ul className="divide-y divide-border" aria-label="Vistorias">
        {inspections.map((inspection) => (
          <VistoriaCard key={inspection.id} inspection={inspection} />
        ))}
      </ul>
    </div>
  );
}
