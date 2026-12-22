import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, Pencil } from "lucide-react";
import { useId, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { catalogRetryAction } from "@/app/torres/torres-catalog";
import { checklistQueryOptions } from "@/app/torres/torres-inspection-checklist";
import { InspectionChecklistCard } from "@/app/torres/torres-inspection-checklist-page";
import { InspectionPhotosSummary } from "@/app/torres/torres-inspection-photos-page";
import { InspectionLaudoSummary } from "@/app/torres/torres-inspection-laudo-page";
import { InspectionReportCard } from "@/app/torres/torres-inspection-report-card";
import {
  describeInspectionDetail,
  describeInspectionError,
  inspectionQueryOptions,
  isInspectionNotFound,
  type InspectionSection,
} from "@/app/torres/torres-inspection-detail";
import { ROUTES } from "@/config/routes";
import { useUser } from "@/core/auth/user-context";
import { createTorresVistoriaApi, type TorresInspection } from "@/infra/torres-api";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { EmptyState } from "@/shared/components/empty-state";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { PageHeader } from "@/shared/components/page-header";
import { Button } from "@/shared/ui/button";

/** Detalhe de uma vistoria da empresa da sessão (P1.6.3). Só leitura; rascunho leva à edição (P1.6.4.4). */
export function TorresInspectionDetailPage() {
  const { id = "" } = useParams();
  const { revalidate } = useTorresAuth();
  const { userId } = useUser();
  const [api] = useState(() => createTorresVistoriaApi());
  const query = useQuery(inspectionQueryOptions(api, id));
  // Resumo do checklist (P1.6.5): só depois de a vistoria carregar no escopo.
  const checklist = useQuery({ ...checklistQueryOptions(api, id), enabled: Boolean(query.data) && !query.error });

  return (
    <div className="min-w-0 space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Button asChild variant="outline" size="sm">
          <Link to={ROUTES.inspections}>
            <ArrowLeft className="h-4 w-4" aria-hidden />
            Voltar para Vistorias
          </Link>
        </Button>
        {query.data?.status === "DRAFT" && !query.error ? (
          <Button asChild size="sm">
            <Link to={ROUTES.inspectionEdit(query.data.id)}>
              <Pencil className="h-4 w-4" aria-hidden />
              Editar vistoria
            </Link>
          </Button>
        ) : null}
      </div>
      <InspectionDetailView
        data={query.data}
        error={query.error}
        currentAccountId={userId}
        onRetry={() => void (catalogRetryAction(query.error) === "revalidate" ? revalidate() : query.refetch())}
      />
      {query.data && !query.error ? (
        <InspectionChecklistCard
          inspectionId={query.data.id}
          checklist={checklist.data}
          error={checklist.error}
          onRetry={() => void (catalogRetryAction(checklist.error) === "revalidate" ? revalidate() : checklist.refetch())}
        />
      ) : null}
      {/* Fotos (P1.6.7): só depois de a vistoria carregar no escopo. */}
      {query.data && !query.error ? <InspectionPhotosSummary api={api} inspectionId={query.data.id} /> : null}
      {/* Laudo e conclusão (P1.6.10). */}
      {query.data && !query.error ? <InspectionLaudoSummary api={api} inspection={query.data} /> : null}
      {/* Relatório em PDF (P1.6.9): gerado pela API, no mesmo escopo do detalhe. */}
      {query.data && !query.error ? <InspectionReportCard api={api} inspection={query.data} /> : null}
    </div>
  );
}

export interface InspectionDetailViewProps {
  data: TorresInspection | undefined;
  error: unknown;
  currentAccountId: string | null;
  onRetry: () => void;
}

/** Carregamento, erro, vistoria não encontrada ou os dados recebidos. */
export function InspectionDetailView({ data, error, currentAccountId, onRetry }: InspectionDetailViewProps) {
  if (isInspectionNotFound(error)) {
    return (
      <div role="alert">
        <EmptyState title="Vistoria não encontrada" description="Ela pode ter sido excluída ou não estar disponível para a sua conta nesta empresa." />
      </div>
    );
  }
  if (error) {
    return (
      <div className="surface space-y-4 p-6">
        <p role="alert" className="text-sm text-destructive">
          {describeInspectionError(error)}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Tentar novamente
        </Button>
      </div>
    );
  }
  if (!data) return <LoadingSpinner label="Carregando vistoria…" />;

  return (
    <>
      <PageHeader
        title={`Vistoria nº ${data.number}`}
        description={data.status === "DRAFT" ? "Somente para consulta. Para alterar os dados, edite a vistoria." : "Somente para consulta."}
        testId="vistoria-heading"
        actions={<VistoriaStatusBadge status={data.status} />}
      />
      {describeInspectionDetail(data, currentAccountId).map((section) => (
        <DetailSection key={section.title} {...section} />
      ))}
    </>
  );
}

function DetailSection({ title, fields }: InspectionSection) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="surface p-6">
      <h2 id={titleId} className="mb-4 text-base font-bold text-foreground">
        {title}
      </h2>
      <dl className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        {fields.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-xs font-semibold text-muted-foreground">{label}</dt>
            <dd className="mt-1 break-words text-sm font-medium text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
