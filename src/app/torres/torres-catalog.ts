import { torresErrorKind } from "@/core/auth/torres";
import { INSPECTION_TYPE_MAX_LIMIT, INSPECTION_TYPE_MAX_OFFSET, type TorresInspectionType, type TorresVistoriaApi } from "@/infra/torres-api";

/**
 * Catálogo de tipos de vistoria no modo Torres (P1.4.4.2), sem React.
 *
 * - Lista no React Query do modo Torres. As fronteiras de sessão/empresa
 *   limpam esse cache (fábrica do runtime), e a área da empresa remonta por
 *   empresa: nada do catálogo de uma empresa aparece em outra.
 * - A empresa nunca é parâmetro: a chave da consulta só tem a página, e o
 *   backend usa a empresa da sessão.
 */

export const CATALOG_PAGE_SIZE = 20;
export const TORRES_INSPECTION_TYPES_QUERY_KEY = ["torres", "vistoria", "inspection-types"] as const;

export function inspectionTypesQueryOptions(api: Pick<TorresVistoriaApi, "listInspectionTypes">, offset: number) {
  return {
    queryKey: [...TORRES_INSPECTION_TYPES_QUERY_KEY, { limit: CATALOG_PAGE_SIZE, offset }] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api.listInspectionTypes({ limit: CATALOG_PAGE_SIZE, offset, sort: "sortOrder", signal }),
    retry: false,
    staleTime: 30_000,
  };
}

/** TODOS os tipos ativos da empresa da sessão, para escolher um (a API devolve no máximo 100 por página). */
export function activeInspectionTypesQueryOptions(api: Pick<TorresVistoriaApi, "listInspectionTypes">) {
  return {
    queryKey: [...TORRES_INSPECTION_TYPES_QUERY_KEY, "active"] as const,
    queryFn: async ({ signal }: { signal: AbortSignal }): Promise<TorresInspectionType[]> => {
      const types = new Map<string, TorresInspectionType>();
      for (let offset = 0; offset <= INSPECTION_TYPE_MAX_OFFSET; offset += INSPECTION_TYPE_MAX_LIMIT) {
        const { items, page } = await api.listInspectionTypes({ limit: INSPECTION_TYPE_MAX_LIMIT, offset, sort: "sortOrder", signal });
        for (const type of items) types.set(type.id, type);
        if (items.length === 0 || offset + items.length >= page.total) break;
      }
      return [...types.values()];
    },
    retry: false,
    staleTime: 30_000,
  };
}

const BRL = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });

/** `"350.00"` → `"R$ 350,00"` (o texto do backend tem sempre 2 casas). */
export function formatInspectionTypePrice(price: string): string {
  return BRL.format(Number(price));
}

export interface CatalogPagination {
  /** Posição (1-based) do primeiro e do último item exibidos; 0 quando a página está vazia. */
  from: number;
  to: number;
  total: number;
  previousOffset: number | null;
  nextOffset: number | null;
}

/** Vale para qualquer lista paginada por `offset` da API (tipos e vistorias). */
export function catalogPagination(page: { items: readonly unknown[]; page: { limit: number; offset: number; total: number } }): CatalogPagination {
  const { limit, offset, total } = page.page;
  const shown = page.items.length;
  return {
    from: shown > 0 ? offset + 1 : 0,
    to: offset + shown,
    total,
    previousOffset: offset > 0 ? Math.max(0, offset - limit) : null,
    nextOffset: offset + shown < total && shown > 0 ? offset + limit : null,
  };
}

/** Mensagem do erro de carregamento (sem detalhes técnicos). */
export function describeCatalogError(error: unknown): string {
  switch (torresErrorKind(error)) {
    case "unauthorized":
      return "Sua sessão não é mais válida.";
    case "session_changed":
      return "Sua sessão mudou em outra aba.";
    case "forbidden":
      return "Seu acesso não permite ver o catálogo desta empresa.";
    case "network":
      return "Não foi possível comunicar com o servidor. Verifique sua conexão e tente novamente.";
    case "unavailable":
      return "Serviço temporariamente indisponível. Tente novamente em instantes.";
    case "rate_limited":
      return "Muitas requisições. Aguarde um pouco e tente novamente.";
    default:
      return "Não foi possível carregar os tipos de vistoria. Tente novamente.";
  }
}

/** Sessão inválida → o controlador decide (levará ao login); senão, nova tentativa da consulta. */
export function catalogRetryAction(error: unknown): "refetch" | "revalidate" {
  const kind = torresErrorKind(error);
  return kind === "unauthorized" || kind === "session_changed" ? "revalidate" : "refetch";
}
