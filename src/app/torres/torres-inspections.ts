import { catalogPagination, describeCatalogError, type CatalogPagination } from "@/app/torres/torres-catalog";
import { torresErrorKind } from "@/core/auth/torres";
import {
  INSPECTION_DATE_LIMITS,
  INSPECTION_MAX_OFFSET,
  INSPECTION_SEARCH_LIMITS,
  type TorresInspectionListSort,
  type TorresInspectionPage,
  type TorresInspectionStatus,
  type TorresInspectionSummary,
  type TorresVistoriaApi,
} from "@/infra/torres-api";

/**
 * Listagem de vistorias no modo Torres (P1.6.2), sem React.
 *
 * - Lista no React Query do modo Torres, esvaziado a cada fronteira de sessão e de
 *   empresa. O cliente HTTP descarta a resposta que chega depois da troca.
 * - A empresa e o responsável nunca são parâmetros: o backend usa os da sessão.
 * - Filtros avançados (P1.6.6): pesquisa geral, período, tipo e ordenação. Ficam só na memória da área da
 *   empresa (torres-inspections-view.ts), nunca no armazenamento do navegador nem na URL.
 */

export const INSPECTIONS_PAGE_SIZE = 25;
export const TORRES_INSPECTIONS_QUERY_KEY = ["torres", "vistoria", "inspections"] as const;
export const NOT_INFORMED = "Não informado";

/** Filtros aplicados. Ausente: sem filtro (ou a ordenação padrão do backend). */
export interface InspectionFilters {
  status?: TorresInspectionStatus;
  /** Começo da placa. */
  plate?: string;
  clientName?: string;
  /** Pesquisa geral: placa, chassi, cliente, marca, modelo ou número. */
  q?: string;
  /** Período inclusivo sobre a data da vistoria (AAAA-MM-DD); sempre os dois juntos. */
  dateFrom?: string;
  dateTo?: string;
  inspectionTypeId?: string;
  /** Ausente: mais recentes primeiro. */
  sort?: TorresInspectionListSort;
}

export const DEFAULT_INSPECTION_SORT: TorresInspectionListSort = "createdAt";
export const INSPECTION_SORT_OPTIONS: ReadonlyArray<{ value: TorresInspectionListSort; label: string }> = [
  { value: "createdAt", label: "Mais recentes" },
  { value: "number", label: "Número (maior primeiro)" },
  { value: "inspectionDate", label: "Data da vistoria (mais recente primeiro)" },
];

/** Há algum filtro (a ordenação não filtra). */
export const hasInspectionFilters = ({ sort: _sort, ...filters }: InspectionFilters) => Object.values(filters).some((value) => value !== undefined);
/** Com período, vistorias sem data ficam de fora. */
export const isPeriodActive = (filters: InspectionFilters) => filters.dateFrom !== undefined || filters.dateTo !== undefined;

/** Ordenação escolhida → filtros, sempre de volta à primeira página (quem chama zera o deslocamento). */
export function withInspectionSort(filters: InspectionFilters, sort: TorresInspectionListSort): InspectionFilters {
  const { sort: _previous, ...rest } = filters;
  return sort === DEFAULT_INSPECTION_SORT ? rest : { ...rest, sort };
}

/** Sem o filtro, o backend deixa as arquivadas de fora. */
export const INSPECTION_STATUS_OPTIONS: ReadonlyArray<{ value: TorresInspectionStatus | undefined; label: string }> = [
  { value: undefined, label: "Não arquivadas" },
  { value: "DRAFT", label: "Rascunho" },
  { value: "COMPLETED", label: "Concluída" },
  { value: "ARCHIVED", label: "Arquivada" },
];

export function inspectionsQueryOptions(api: Pick<TorresVistoriaApi, "listInspections">, filters: InspectionFilters, offset: number) {
  const params = { limit: INSPECTIONS_PAGE_SIZE, offset, ...filters };
  return {
    queryKey: [...TORRES_INSPECTIONS_QUERY_KEY, params] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.listInspections({ ...params, signal }),
    retry: false,
    staleTime: 30_000,
  };
}

/** Textos digitados → filtros, com a mesma normalização de placa do backend. Placa impossível não vira busca. */
export function parseInspectionTextFilters(text: { plate: string; clientName: string }):
  | { ok: true; filters: Pick<InspectionFilters, "plate" | "clientName"> }
  | { ok: false; plateError: string } {
  const plate = text.plate.replace(/[\s.\-/]/g, "").toUpperCase();
  if (plate !== "" && !/^[A-Z0-9]{1,10}$/.test(plate)) return { ok: false, plateError: "Use só letras e números, até 10 caracteres." };
  const clientName = text.clientName.trim();
  return { ok: true, filters: { ...(plate ? { plate } : {}), ...(clientName ? { clientName } : {}) } };
}

/** O que está digitado ou escolhido no formulário e ainda pode não ter sido aplicado. */
export interface InspectionFilterDraft {
  q: string;
  plate: string;
  clientName: string;
  dateFrom: string;
  dateTo: string;
  inspectionTypeId: string;
}
export const EMPTY_INSPECTION_FILTER_DRAFT: Readonly<InspectionFilterDraft> = Object.freeze({ q: "", plate: "", clientName: "", dateFrom: "", dateTo: "", inspectionTypeId: "" });
export type InspectionFilterErrors = Partial<Record<"q" | "plate" | "period", string>>;
type DraftFilters = Pick<InspectionFilters, "q" | "plate" | "clientName" | "dateFrom" | "dateTo" | "inspectionTypeId">;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const isDay = (value: string) => {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  const real = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return real && value >= INSPECTION_DATE_LIMITS.min && value <= INSPECTION_DATE_LIMITS.max;
};

/**
 * Formulário → filtros, com as regras do backend checadas ANTES da requisição: período incompleto, inválido ou
 * invertido e pesquisa curta demais são recusados aqui, cada um com a sua mensagem.
 */
export function parseInspectionFilterDraft(draft: InspectionFilterDraft): { ok: true; filters: DraftFilters } | { ok: false; errors: InspectionFilterErrors } {
  const errors: InspectionFilterErrors = {};
  const text = parseInspectionTextFilters(draft);
  if (!text.ok) errors.plate = text.plateError;

  const q = draft.q.trim();
  const qLength = [...q].length;
  if (q !== "" && (qLength < INSPECTION_SEARCH_LIMITS.min || qLength > INSPECTION_SEARCH_LIMITS.max)) {
    errors.q = `Digite de ${INSPECTION_SEARCH_LIMITS.min} a ${INSPECTION_SEARCH_LIMITS.max} caracteres.`;
  } else if (CONTROL_CHARS.test(q)) errors.q = "A pesquisa tem caracteres não permitidos.";

  const [dateFrom, dateTo] = [draft.dateFrom.trim(), draft.dateTo.trim()];
  if ((dateFrom === "") !== (dateTo === "")) errors.period = "Informe a data inicial e a data final do período.";
  else if (dateFrom !== "" && (!isDay(dateFrom) || !isDay(dateTo))) errors.period = `Use datas válidas entre ${formatDay(INSPECTION_DATE_LIMITS.min)} e ${formatDay(INSPECTION_DATE_LIMITS.max)}.`;
  else if (dateFrom > dateTo) errors.period = "A data inicial não pode ser posterior à data final.";

  if (!text.ok || Object.keys(errors).length > 0) return { ok: false, errors };
  const inspectionTypeId = draft.inspectionTypeId.trim();
  return {
    ok: true,
    filters: {
      ...(q ? { q } : {}),
      ...text.filters,
      ...(dateFrom ? { dateFrom, dateTo } : {}),
      ...(inspectionTypeId ? { inspectionTypeId } : {}),
    },
  };
}

export interface InspectionsPagination extends CatalogPagination {
  /** Há mais vistorias do que o backend deixa paginar: só filtrando. */
  beyondLimit: boolean;
}

export function inspectionsPagination(page: TorresInspectionPage): InspectionsPagination {
  const pagination = catalogPagination(page);
  const beyondLimit = pagination.nextOffset !== null && pagination.nextOffset > INSPECTION_MAX_OFFSET;
  return { ...pagination, nextOffset: beyondLimit ? null : pagination.nextOffset, beyondLimit };
}

/** `2026-12-21` → `21/12/2026`, sem `Date`: a data não tem fuso, e a conversão mudaria o dia. */
export const formatDay = (date: string) => date.split("-").reverse().join("/");

/** O que o cartão mostra: nada é deduzido; campo vazio aparece como "Não informado". */
export function describeInspection(inspection: TorresInspectionSummary) {
  const { plate, brand, model, clientName, inspectionDate } = inspection;
  return {
    title: `Vistoria nº ${inspection.number}`,
    fields: [
      ["Placa", plate || NOT_INFORMED],
      ["Veículo", [brand, model].filter(Boolean).join(" ") || NOT_INFORMED],
      ["Cliente", clientName || NOT_INFORMED],
      ["Data da vistoria", inspectionDate ? formatDay(inspectionDate) : NOT_INFORMED],
    ] as const,
  };
}

/** Mensagem do erro de carregamento (sem detalhes técnicos). */
export function describeInspectionsError(error: unknown): string {
  switch (torresErrorKind(error)) {
    case "unauthorized":
    case "session_changed":
    case "network":
    case "unavailable":
    case "rate_limited":
      return describeCatalogError(error);
    case "forbidden":
      return "Seu acesso não permite ver as vistorias desta empresa.";
    default:
      return "Não foi possível carregar as vistorias. Tente novamente.";
  }
}
