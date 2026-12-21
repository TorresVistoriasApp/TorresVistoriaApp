import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useId, useState, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { catalogRetryAction } from "@/app/torres/torres-catalog";
import {
  describeInspection,
  describeInspectionsError,
  INSPECTION_STATUS_OPTIONS,
  inspectionsPagination,
  inspectionsQueryOptions,
  parseInspectionTextFilters,
  type InspectionFilters,
} from "@/app/torres/torres-inspections";
import { ROUTES } from "@/config/routes";
import { usePermission } from "@/core/rbac/use-permission";
import {
  createTorresVistoriaApi,
  INSPECTION_CLIENT_FILTER_MAX,
  INSPECTION_PLATE_FILTER_MAX,
  type TorresInspectionPage,
  type TorresInspectionSummary,
} from "@/infra/torres-api";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { EmptyState } from "@/shared/components/empty-state";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { PageHeader } from "@/shared/components/page-header";
import { Button } from "@/shared/ui/button";
import { Input } from "@/shared/ui/input";
import { Label } from "@/shared/ui/label";

/**
 * Vistorias da empresa da sessão (P1.6.2). Cada item abre o detalhe (P1.6.3); o botão leva à criação (P1.6.4.3).
 * A área da empresa remonta a cada sessão (`key`): filtros e página não passam de uma para outra.
 */
export function TorresInspectionsPage() {
  const { revalidate } = useTorresAuth();
  const { can } = usePermission();
  const [api] = useState(() => createTorresVistoriaApi());
  const [filters, setFilters] = useState<InspectionFilters>({});
  const [offset, setOffset] = useState(0);
  const query = useQuery(inspectionsQueryOptions(api, filters, offset));

  const applyFilters = (next: InspectionFilters) => {
    setOffset(0);
    setFilters(next);
  };

  return (
    <div className="min-w-0 space-y-6">
      <PageHeader
        title="Vistorias"
        description={can("inspections.read.all") ? "Vistorias da empresa." : "Vistorias sob sua responsabilidade."}
        testId="vistorias-heading"
        actions={
          can("inspections.create") ? (
            <Button asChild className="w-full sm:w-auto">
              <Link to={ROUTES.inspectionNew}>
                <Plus className="h-4 w-4" aria-hidden />
                Nova vistoria
              </Link>
            </Button>
          ) : null
        }
      />
      <InspectionsFilters filters={filters} onChange={applyFilters} />
      <InspectionsResults
        data={query.data}
        error={query.error}
        filtered={Object.values(filters).some((value) => value !== undefined)}
        onPage={setOffset}
        onRetry={() => void (catalogRetryAction(query.error) === "revalidate" ? revalidate() : query.refetch())}
      />
    </div>
  );
}

function InspectionsFilters({ filters, onChange }: { filters: InspectionFilters; onChange: (filters: InspectionFilters) => void }) {
  const id = useId();
  const [plate, setPlate] = useState("");
  const [clientName, setClientName] = useState("");
  const [plateError, setPlateError] = useState<string | null>(null);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseInspectionTextFilters({ plate, clientName });
    setPlateError(parsed.ok ? null : parsed.plateError);
    if (parsed.ok) onChange({ ...(filters.status ? { status: filters.status } : {}), ...parsed.filters });
  };
  const clear = () => {
    setPlate("");
    setClientName("");
    setPlateError(null);
    onChange({});
  };

  return (
    <form className="ui-panel space-y-4 p-4 sm:p-5" aria-label="Filtros" noValidate onSubmit={submit}>
      <div role="group" aria-label="Filtrar por status" className="flex flex-wrap gap-2">
        {INSPECTION_STATUS_OPTIONS.map(({ value, label }) => (
          <Button
            key={label}
            type="button"
            size="sm"
            variant={filters.status === value ? "default" : "outline"}
            aria-pressed={filters.status === value}
            onClick={() => {
              const { status: _previous, ...rest } = filters;
              onChange(value ? { ...rest, status: value } : rest);
            }}
          >
            {label}
          </Button>
        ))}
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <div>
          <Label htmlFor={`${id}-placa`} className="mb-2 block">
            Começo da placa
          </Label>
          <Input
            id={`${id}-placa`}
            name="placa"
            autoComplete="off"
            maxLength={INSPECTION_PLATE_FILTER_MAX}
            value={plate}
            aria-invalid={plateError !== null}
            aria-describedby={plateError ? `${id}-placa-erro` : undefined}
            onChange={(event) => setPlate(event.target.value)}
          />
          {plateError ? (
            <p id={`${id}-placa-erro`} role="alert" className="mt-2 text-sm text-destructive">
              {plateError}
            </p>
          ) : null}
        </div>
        <div>
          <Label htmlFor={`${id}-cliente`} className="mb-2 block">
            Nome do cliente
          </Label>
          <Input
            id={`${id}-cliente`}
            name="cliente"
            autoComplete="off"
            maxLength={INSPECTION_CLIENT_FILTER_MAX}
            value={clientName}
            onChange={(event) => setClientName(event.target.value)}
          />
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="submit" size="sm">
          Buscar
        </Button>
        <Button type="button" size="sm" variant="ghost" onClick={clear}>
          Limpar filtros
        </Button>
      </div>
    </form>
  );
}

export interface InspectionsResultsProps {
  data: TorresInspectionPage | undefined;
  error: unknown;
  /** Há algum filtro aplicado (muda a mensagem de lista vazia). */
  filtered: boolean;
  onPage: (offset: number) => void;
  onRetry: () => void;
}

/** Carregamento, erro, lista vazia ou a página recebida. */
export function InspectionsResults({ data, error, filtered, onPage, onRetry }: InspectionsResultsProps) {
  if (error) {
    return (
      <div className="surface space-y-4 p-6">
        <p role="alert" className="text-sm text-destructive">
          {describeInspectionsError(error)}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={onRetry}>
          Tentar novamente
        </Button>
      </div>
    );
  }
  if (!data) return <LoadingSpinner label="Carregando vistorias…" />;
  if (data.page.total === 0) {
    return filtered ? (
      <EmptyState title="Nenhuma vistoria encontrada" description="Nenhuma vistoria corresponde aos filtros." />
    ) : (
      <EmptyState title="Nenhuma vistoria" description="Ainda não há vistorias para mostrar. As arquivadas aparecem no filtro “Arquivada”." />
    );
  }
  if (data.items.length === 0) {
    return (
      <div role="status" className="surface space-y-4 p-6 text-sm">
        <p>Esta página não tem mais itens.</p>
        <Button type="button" variant="outline" size="sm" onClick={() => onPage(0)}>
          Voltar ao início
        </Button>
      </div>
    );
  }

  const { from, to, total, previousOffset, nextOffset, beyondLimit } = inspectionsPagination(data);
  return (
    <div className="space-y-4">
      <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" aria-label="Vistorias">
        {data.items.map((inspection) => (
          <InspectionItem key={inspection.id} inspection={inspection} />
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
        <p role="status">{`Mostrando ${from}–${to} de ${total}`}</p>
        <div className="flex gap-2">
          <Button type="button" variant="outline" size="sm" disabled={previousOffset === null} onClick={() => previousOffset !== null && onPage(previousOffset)}>
            Anterior
          </Button>
          <Button type="button" variant="outline" size="sm" disabled={nextOffset === null} onClick={() => nextOffset !== null && onPage(nextOffset)}>
            Próxima
          </Button>
        </div>
      </div>
      {beyondLimit ? <p className="text-sm text-muted-foreground">Há mais vistorias do que é possível percorrer aqui. Use os filtros para encontrá-las.</p> : null}
    </div>
  );
}

function InspectionItem({ inspection }: { inspection: TorresInspectionSummary }) {
  const { title, fields } = describeInspection(inspection);
  return (
    <li className="surface relative min-w-0 p-5 transition-colors focus-within:border-primary hover:border-primary">
      <div className="mb-3 flex items-start justify-between gap-2">
        <h2 className="text-base font-semibold text-foreground">
          {/* O link cobre o cartão inteiro; o nome acessível é só o título. */}
          <Link to={ROUTES.inspection(inspection.id)} className="after:absolute after:inset-0">
            {title}
          </Link>
        </h2>
        <VistoriaStatusBadge status={inspection.status} />
      </div>
      <dl className="space-y-1 text-sm">
        {fields.map(([label, value]) => (
          <div key={label} className="flex min-w-0 gap-2">
            <dt className="shrink-0 text-muted-foreground">{label}:</dt>
            <dd className="min-w-0 break-words font-medium text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
    </li>
  );
}
