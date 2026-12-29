import { Link } from "react-router-dom";
import { Plus } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { Button } from "@/shared/ui/button";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { ConsumerConsultaListItem } from "@/modules/torres-consulta/components/consumer-app/consumer-consulta-list-item";
import { ConsumerEmptyState } from "@/modules/torres-consulta/components/consumer-app/consumer-empty-state";
import { ConsumerPageHeader } from "@/modules/torres-consulta/components/consumer-app/consumer-page-header";
import { ConsumerSurface } from "@/modules/torres-consulta/components/consumer-app/consumer-surface";
import { useConsumerConsultas } from "@/modules/torres-consulta/hooks/use-consumer-consultas";

export function ClienteConsultasPage() {
  const { data: consultas, isLoading } = useConsumerConsultas();

  if (isLoading) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <LoadingSpinner />
      </div>
    );
  }

  if (!consultas?.length) {
    return (
      <div className="space-y-6">
        <ConsumerPageHeader
          title="Minhas consultas"
          subtitle="Histórico completo de consultas veiculares realizadas."
        />
        <ConsumerEmptyState
          title="Nenhuma consulta realizada"
          description="Realize sua primeira consulta veicular para ver o histórico aqui."
        />
      </div>
    );
  }

  return (
    <div className="space-y-6">
      <ConsumerPageHeader
        title="Minhas consultas"
        subtitle={`${consultas.length} ${
          consultas.length === 1 ? "consulta realizada" : "consultas realizadas"
        }. Abra uma linha para ver os detalhes.`}
        actions={
          <Button asChild className="w-full sm:w-auto">
            <Link to={ROUTES.consultaAppNovaConsulta}>
              <Plus className="h-4 w-4" aria-hidden />
              Nova consulta
            </Link>
          </Button>
        }
      />

      <ConsumerSurface padding="none" className="divide-y divide-border overflow-hidden">
        {consultas.map((consulta) => (
          <ConsumerConsultaListItem key={consulta.id} consulta={consulta} />
        ))}
      </ConsumerSurface>
    </div>
  );
}
