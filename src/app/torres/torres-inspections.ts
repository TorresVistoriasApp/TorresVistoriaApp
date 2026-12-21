import { catalogPagination, describeCatalogError, type CatalogPagination } from "@/app/torres/torres-catalog";
import { torresErrorKind } from "@/core/auth/torres";
import {
  INSPECTION_MAX_OFFSET,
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
 */

export const INSPECTIONS_PAGE_SIZE = 25;
export const TORRES_INSPECTIONS_QUERY_KEY = ["torres", "vistoria", "inspections"] as const;
export const NOT_INFORMED = "Não informado";

/** Filtros aplicados. Ausente: sem filtro. */
export interface InspectionFilters {
  status?: TorresInspectionStatus;
  plate?: string;
  clientName?: string;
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
