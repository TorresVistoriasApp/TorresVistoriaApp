import { useQuery } from "@tanstack/react-query";
import { Plus } from "lucide-react";
import { useId, useState, type ChangeEvent, type FormEvent } from "react";
import { Link } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { activeInspectionTypesQueryOptions, catalogRetryAction } from "@/app/torres/torres-catalog";
import {
  DEFAULT_INSPECTION_SORT,
  describeInspection,
  describeInspectionsError,
  EMPTY_INSPECTION_FILTER_DRAFT,
  hasInspectionFilters,
  INSPECTION_SORT_OPTIONS,
  INSPECTION_STATUS_OPTIONS,
  inspectionsPagination,
  inspectionsQueryOptions,
  isPeriodActive,
  parseInspectionFilterDraft,
  withInspectionSort,
  type InspectionFilterDraft,
  type InspectionFilterErrors,
  type InspectionFilters,
} from "@/app/torres/torres-inspections";
import { useInspectionsView } from "@/app/torres/torres-inspections-view";
import { ROUTES } from "@/config/routes";
import { usePermission } from "@/core/rbac/use-permission";
import {
  createTorresVistoriaApi,
  INSPECTION_CLIENT_FILTER_MAX,
  INSPECTION_DATE_LIMITS,
  INSPECTION_PLATE_FILTER_MAX,
  INSPECTION_SEARCH_LIMITS,
  type TorresInspectionListSort,
  type TorresInspectionPage,
  type TorresInspectionSummary,
  type TorresVistoriaApi,
} from "@/infra/torres-api";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { EmptyState } from "@/shared/components/empty-state";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { PageHeader } from "@/shared/components/page-header";
import { Button } from "@/shared/ui/button";
import { Input } from "@/shared/ui/input";
import { Label } from "@/shared/ui/label";
import { selectInputClass } from "@/shared/lib/form-styles";

/**
 * Vistorias da empresa da sessão (P1.6.2). Cada item abre o detalhe (P1.6.3); o botão leva à criação (P1.6.4.3).
 * Filtros avançados (P1.6.6): pesquisa geral, período, tipo e ordenação, junto com status, placa e cliente. Ficam na
 * memória da área da empresa (torres-inspections-view.ts): voltam ao retornar do detalhe e somem a cada sessão,
 * conta ou empresa.
 */
export function TorresInspectionsPage() {
  const { revalidate } = useTorresAuth();
  const { can } = usePermission();
  const [api] = useState(() => createTorresVistoriaApi());
  const [{ filters, draft, offset }, updateView] = useInspectionsView();
  const query = useQuery(inspectionsQueryOptions(api, filters, offset));

  // Filtros novos ou alterados: sempre a primeira página.
  const applyFilters = (next: InspectionFilters) => updateView((view) => ({ ...view, filters: next, offset: 0 }));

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
      <InspectionsFilters
        api={api}
        filters={filters}
        draft={draft}
        onDraft={(next) => updateView((view) => ({ ...view, draft: next }))}
        onChange={applyFilters}
      />
      {isPeriodActive(filters) ? (
        <p className="text-sm text-muted-foreground" data-testid="aviso-periodo">
          Com o período aplicado, vistorias sem data da vistoria não aparecem na lista.
        </p>
      ) : null}
      <InspectionsResults
        data={query.data}
        error={query.error}
        filtered={hasInspectionFilters(filters)}
        onPage={(next) => updateView((view) => ({ ...view, offset: next }))}
        onRetry={() => void (catalogRetryAction(query.error) === "revalidate" ? revalidate() : query.refetch())}
      />
    </div>
  );
}

interface InspectionsFiltersProps {
  api: TorresVistoriaApi;
  filters: InspectionFilters;
  draft: InspectionFilterDraft;
  onDraft: (draft: InspectionFilterDraft) => void;
  onChange: (filters: InspectionFilters) => void;
}

function InspectionsFilters({ api, filters, draft, onDraft, onChange }: InspectionsFiltersProps) {
  const id = useId();
  const [errors, setErrors] = useState<InspectionFilterErrors>({});
  const types = useQuery(activeInspectionTypesQueryOptions(api));
  const edit = (field: keyof InspectionFilterDraft) => (event: ChangeEvent<HTMLInputElement | HTMLSelectElement>) => onDraft({ ...draft, [field]: event.target.value });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const parsed = parseInspectionFilterDraft(draft);
    setErrors(parsed.ok ? {} : parsed.errors);
    if (!parsed.ok) {
      // Foco no primeiro campo com erro, na ordem da tela.
      const first = (["q", "plate", "period"] as const).find((field) => parsed.errors[field]);
      document.getElementById(`${id}-${first === "period" ? "inicio" : first}`)?.focus();
      return;
    }
    onChange({ ...(filters.status ? { status: filters.status } : {}), ...(filters.sort ? { sort: filters.sort } : {}), ...parsed.filters });
  };
  const clear = () => {
    onDraft(EMPTY_INSPECTION_FILTER_DRAFT);
    setErrors({});
    // A ordenação não é filtro: continua a escolhida.
    onChange(filters.sort ? { sort: filters.sort } : {});
  };

  const activeTypes = types.data ?? [];
  // O tipo escolhido continua na lista mesmo que o catálogo ainda não tenha chegado ou não o tenha mais.
  const missingType = draft.inspectionTypeId !== "" && !activeTypes.some((type) => type.id === draft.inspectionTypeId);
  const describedBy = (field: keyof InspectionFilterErrors, element: string) => (errors[field] ? `${id}-${element}-erro` : undefined);

  return (
    <form className="ui-panel space-y-4 p-4 sm:p-5" aria-label="Filtros" noValidate onSubmit={submit}>
      <div role="group" aria-label="Filtrar por status" className="flex flex-wrap gap-2">
        {INSPECTION_STATUS_OPTIONS.map(({ value, label }) => (
          <Button
            key={label}
            type="button"
            size="sm"
            variant={filters.status === value ? "ink" : "outline"}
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
      <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
        <div className="sm:col-span-2 lg:col-span-3">
          <Label htmlFor={`${id}-q`} className="mb-2 block">
            Pesquisa geral
          </Label>
          <Input
            id={`${id}-q`}
            name="pesquisa"
            type="search"
            autoComplete="off"
            maxLength={INSPECTION_SEARCH_LIMITS.max}
            placeholder="Placa, chassi, cliente, marca, modelo ou número"
            value={draft.q}
            aria-invalid={errors.q !== undefined}
            aria-describedby={describedBy("q", "q")}
            onChange={edit("q")}
          />
          <FieldError id={`${id}-q-erro`} message={errors.q} />
        </div>
        <div>
          <Label htmlFor={`${id}-plate`} className="mb-2 block">
            Começo da placa
          </Label>
          <Input
            id={`${id}-plate`}
            name="placa"
            autoComplete="off"
            maxLength={INSPECTION_PLATE_FILTER_MAX}
            value={draft.plate}
            aria-invalid={errors.plate !== undefined}
            aria-describedby={describedBy("plate", "plate")}
            onChange={edit("plate")}
          />
          <FieldError id={`${id}-plate-erro`} message={errors.plate} />
        </div>
        <div>
          <Label htmlFor={`${id}-cliente`} className="mb-2 block">
            Nome do cliente
          </Label>
          <Input id={`${id}-cliente`} name="cliente" autoComplete="off" maxLength={INSPECTION_CLIENT_FILTER_MAX} value={draft.clientName} onChange={edit("clientName")} />
        </div>
        <div>
          <Label htmlFor={`${id}-tipo`} className="mb-2 block">
            Tipo de vistoria
          </Label>
          <select id={`${id}-tipo`} name="tipo" className={selectInputClass} value={draft.inspectionTypeId} onChange={edit("inspectionTypeId")}>
            <option value="">{types.isPending ? "Carregando tipos…" : "Todos os tipos"}</option>
            {missingType ? <option value={draft.inspectionTypeId}>Tipo escolhido</option> : null}
            {activeTypes.map((type) => (
              <option key={type.id} value={type.id}>
                {type.name}
              </option>
            ))}
          </select>
          {types.isError ? <p className="mt-2 text-sm text-muted-foreground">Não foi possível carregar os tipos de vistoria.</p> : null}
        </div>
        <fieldset className="grid gap-4 sm:col-span-2 sm:grid-cols-2" aria-describedby={describedBy("period", "periodo")}>
          <legend className="sr-only">Período da vistoria</legend>
          <div>
            <Label htmlFor={`${id}-inicio`} className="mb-2 block">
              Data inicial
            </Label>
            <Input
              id={`${id}-inicio`}
              name="inicio"
              type="date"
              min={INSPECTION_DATE_LIMITS.min}
              max={INSPECTION_DATE_LIMITS.max}
              value={draft.dateFrom}
              aria-invalid={errors.period !== undefined}
              aria-describedby={describedBy("period", "periodo")}
              onChange={edit("dateFrom")}
            />
          </div>
          <div>
            <Label htmlFor={`${id}-fim`} className="mb-2 block">
              Data final
            </Label>
            <Input
              id={`${id}-fim`}
              name="fim"
              type="date"
              min={INSPECTION_DATE_LIMITS.min}
              max={INSPECTION_DATE_LIMITS.max}
              value={draft.dateTo}
              aria-invalid={errors.period !== undefined}
              aria-describedby={describedBy("period", "periodo")}
              onChange={edit("dateTo")}
            />
          </div>
          <div className="sm:col-span-2 -mt-2">
            <FieldError id={`${id}-periodo-erro`} message={errors.period} />
          </div>
        </fieldset>
      </div>
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div className="flex flex-wrap gap-2">
          <Button type="submit" size="sm">
            Buscar
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={clear}>
            Limpar filtros
          </Button>
        </div>
        <div className="w-full sm:w-72">
          <Label htmlFor={`${id}-ordem`} className="mb-2 block">
            Ordenar por
          </Label>
          <select
            id={`${id}-ordem`}
            name="ordem"
            className={selectInputClass}
            value={filters.sort ?? DEFAULT_INSPECTION_SORT}
            onChange={(event) => onChange(withInspectionSort(filters, event.target.value as TorresInspectionListSort))}
          >
            {INSPECTION_SORT_OPTIONS.map(({ value, label }) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </div>
      </div>
    </form>
  );
}

function FieldError({ id, message }: { id: string; message: string | undefined }) {
  return message ? (
    <p id={id} role="alert" className="mt-2 text-sm text-destructive">
      {message}
    </p>
  ) : null;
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
      <ul className="ui-panel divide-y divide-border overflow-hidden" aria-label="Vistorias">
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
    <li className="relative min-w-0 gap-x-6 px-4 py-4 transition-colors duration-150 focus-within:bg-muted hover:bg-muted sm:px-5 lg:grid lg:grid-cols-[17rem_1fr] lg:items-center">
      <div className="mb-3 flex items-center justify-between gap-3 lg:mb-0">
        <h2 className="text-base font-semibold">
          {/* O link cobre o cartão inteiro; o nome acessível é só o título. */}
          <Link to={ROUTES.inspection(inspection.id)} className="after:absolute after:inset-0">
            {title}
          </Link>
        </h2>
        <VistoriaStatusBadge status={inspection.status} />
      </div>
      <dl className="grid gap-x-6 gap-y-1 text-sm sm:grid-cols-2 xl:grid-cols-[9rem_1.2fr_1.2fr_1fr]">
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
