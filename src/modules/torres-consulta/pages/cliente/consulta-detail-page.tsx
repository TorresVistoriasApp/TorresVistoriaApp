import { useParams, Link } from "react-router-dom";
import { Download } from "lucide-react";
import { ROUTES } from "@/config/routes";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { PlateTag } from "@/shared/components/plate-tag";
import { Button } from "@/shared/ui/button";
import { ConsumerPageHeader } from "@/modules/torres-consulta/components/consumer-app/consumer-page-header";
import { ConsumerSurface } from "@/modules/torres-consulta/components/consumer-app/consumer-surface";
import { useConsumerConsulta } from "@/modules/torres-consulta/hooks/use-consumer-consultas";
import { ConsultaStatus } from "@/modules/torres-consulta/domain/entities/consulta";
import {
  canDownloadConsumerConsulta,
  formatConsumerConsultaDate,
  getConsumerConsultaIdentifier,
  getConsumerConsultaStatusClass,
  getConsumerConsultaStatusLabel,
} from "@/modules/torres-consulta/utils/consumer-consulta-presentation";

export function ClienteConsultaDetailPage() {
  const { id } = useParams<{ id: string }>();
  const { data: consulta, isLoading } = useConsumerConsulta(id);

  if (isLoading) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center">
        <LoadingSpinner />
      </div>
    );
  }

  if (!consulta) {
    return (
      <div className="space-y-6">
        <ConsumerPageHeader
          title="Consulta não encontrada"
          subtitle="Ela pode ter sido removida ou não pertence à sua conta."
          backTo={ROUTES.consultaAppConsultas}
          backLabel="Minhas consultas"
        />
        <ConsumerSurface className="border-dashed border-border-strong px-6 py-10 text-center">
          <p className="font-display text-xl font-semibold text-foreground">Nada por aqui</p>
          <p className="mx-auto mt-2 max-w-sm text-sm leading-relaxed text-muted-foreground">
            Volte ao histórico para ver suas consultas.
          </p>
          <div className="mt-6">
            <Button asChild variant="outline">
              <Link to={ROUTES.consultaAppConsultas}>Voltar ao histórico</Link>
            </Button>
          </div>
        </ConsumerSurface>
      </div>
    );
  }

  const identifier = getConsumerConsultaIdentifier(consulta, { revealChassis: true });
  const statusLabel = getConsumerConsultaStatusLabel(consulta.status);

  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <ConsumerPageHeader
        title="Detalhe da consulta"
        backTo={ROUTES.consultaAppConsultas}
        backLabel="Minhas consultas"
      />

      <ConsumerSurface>
        <div className="flex flex-wrap items-center justify-between gap-4">
          {consulta.plate ? (
            <PlateTag plate={identifier} size="lg" />
          ) : (
            <p className="min-w-0 break-all font-mono text-lg font-semibold tracking-[0.04em] text-foreground">
              {identifier}
            </p>
          )}
          <span className={getConsumerConsultaStatusClass(consulta.status)}>{statusLabel}</span>
        </div>

        <dl className="mt-6 grid grid-cols-2 gap-4 border-t border-border pt-5">
          <div>
            <dt className="text-sm text-muted-foreground">Plano</dt>
            <dd className="mt-1 text-base font-semibold text-foreground">{consulta.planName}</dd>
          </div>
          <div>
            <dt className="text-sm text-muted-foreground">Data</dt>
            <dd className="mt-1 text-base font-semibold text-foreground">
              {formatConsumerConsultaDate(consulta.createdAt)}
            </dd>
          </div>
        </dl>

        {consulta.status === ConsultaStatus.PROCESSING && (
          <p className="mt-4 rounded-lg border border-warning-border bg-warning-subtle px-4 py-3 text-sm leading-relaxed text-foreground">
            Sua consulta está em processamento. O relatório será exibido aqui quando estiver
            disponível.
          </p>
        )}

        {consulta.status === ConsultaStatus.FAILED && (
          <p className="mt-4 rounded-lg border border-destructive-border bg-destructive-subtle px-4 py-3 text-sm text-destructive">
            {consulta.failureReason ?? "A consulta não foi concluída."}
          </p>
        )}

        {consulta.status === ConsultaStatus.COMPLETED && !consulta.resultPayload && (
          <p className="mt-5 text-[15px] leading-relaxed text-muted-foreground">
            Consulta concluída. O relatório detalhado será exibido quando a integração estiver
            completa.
          </p>
        )}

        {canDownloadConsumerConsulta(consulta) && (
          <Button asChild className="mt-5 w-full sm:w-auto">
            <a href={consulta.documentUrl!} target="_blank" rel="noopener noreferrer">
              <Download className="h-4 w-4" />
              Baixar relatório
            </a>
          </Button>
        )}
      </ConsumerSurface>
    </div>
  );
}
