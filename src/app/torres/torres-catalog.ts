import { torresErrorKind } from "@/core/auth/torres";
import {
  INSPECTION_TYPE_MAX_LIMIT,
  INSPECTION_TYPE_MAX_OFFSET,
  INSPECTION_TYPE_NAME_MAX,
  INSPECTION_TYPE_NAME_TAKEN,
  isTorresApiError,
  type TorresInspectionType,
  type TorresInspectionTypeInput,
  type TorresVistoriaApi,
} from "@/infra/torres-api";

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

// ---------------------------------------------------------------------------
// Cadastro e edição do catálogo (P1.7.5), só SUPER_ADMIN (o backend recusa os demais com 403)
// ---------------------------------------------------------------------------

/** Dígitos do preço (centavos), no máximo 12, como `numeric(12,2)`. */
export const PRICE_MAX_DIGITS = 12;

/** Só os dígitos digitados (centavos), sem zeros à esquerda (só zeros → "0") e no máximo 12; nada digitado → "". */
export function priceDigits(input: string): string {
  const digits = input.replace(/\D/g, "");
  if (digits === "") return "";
  return (digits.replace(/^0+/, "") || "0").slice(0, PRICE_MAX_DIGITS);
}

/** Dígitos (centavos) → preço da API (`"35000"` → `"350.00"`, `"0"` → `"0.00"`; vazio → `null`). Sem ponto flutuante. */
export function priceFromDigits(digits: string): string | null {
  const clean = priceDigits(digits);
  if (clean === "") return null;
  const padded = clean.padStart(3, "0");
  return `${padded.slice(0, -2).replace(/^0+(?=\d)/, "")}.${padded.slice(-2)}`;
}

/** Preço da API → dígitos (centavos) para o campo (`"350.00"` → `"35000"`; `"0.00"` → `"0"`). */
export function digitsFromPrice(price: string): string {
  return priceDigits(price);
}

/** Campo do preço: `"35000"` → `"R$ 350,00"`; vazio → `""`. Só para exibir. */
export function formatPriceDigits(digits: string): string {
  const price = priceFromDigits(digits);
  return price === null ? "" : formatInspectionTypePrice(price).replace(/\u00a0/g, " ");
}

export interface InspectionTypeFormValues {
  name: string;
  /** Centavos, só dígitos (`priceDigits`). Vazio = não informado (obrigatório); "0" = R$ 0,00. */
  priceDigits: string;
}

export type InspectionTypeFormErrors = Partial<Record<"name" | "price" | "form", string>>;

// eslint-disable-next-line no-control-regex
const NAME_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** Mesmas regras do backend. Preço zero é válido, mas precisa ser digitado. */
export function validateInspectionTypeForm(
  values: InspectionTypeFormValues,
): { ok: true; input: TorresInspectionTypeInput } | { ok: false; errors: InspectionTypeFormErrors } {
  const errors: InspectionTypeFormErrors = {};
  const name = values.name.trim();
  if (name === "") errors.name = "Informe o nome do tipo.";
  else if (name.length > INSPECTION_TYPE_NAME_MAX) errors.name = `Use no máximo ${INSPECTION_TYPE_NAME_MAX} caracteres.`;
  else if (NAME_CONTROL_CHARS.test(name)) errors.name = "O nome não pode ter quebras de linha nem caracteres especiais de controle.";
  const price = priceFromDigits(values.priceDigits);
  if (price === null) errors.price = "Informe o valor de referência.";
  if (errors.name || errors.price) return { ok: false, errors };
  return { ok: true, input: { name, price: price as string } };
}

/** Mensagens do erro ao salvar, por campo quando o backend indicar; nunca detalhes técnicos. */
export function describeCatalogSaveError(error: unknown, mode: "create" | "edit"): InspectionTypeFormErrors {
  if (isTorresApiError(error)) {
    if (error.code === INSPECTION_TYPE_NAME_TAKEN) return { name: "Já existe um tipo de vistoria com este nome nesta empresa." };
    if (error.kind === "validation") {
      const fields = error.invalidFields;
      const errors: InspectionTypeFormErrors = {};
      if (fields.includes("name")) errors.name = "Nome inválido.";
      if (fields.includes("price")) errors.price = "Valor inválido.";
      return Object.keys(errors).length > 0 ? errors : { form: "Dados inválidos. Revise os campos e tente novamente." };
    }
  }
  switch (torresErrorKind(error)) {
    case "forbidden":
      return { form: "Somente o administrador da empresa pode cadastrar ou editar tipos de vistoria." };
    case "not_found":
      return { form: "Este tipo de vistoria não está mais disponível. Feche e recarregue o catálogo." };
    case "unauthorized":
      return { form: "Sua sessão não é mais válida. Nada foi alterado por esta tela." };
    case "session_changed":
      return { form: "Sua sessão mudou em outra aba. Nada foi alterado." };
    case "rate_limited":
      return { form: "Muitas requisições. Aguarde um pouco e tente novamente." };
    case "network":
    case "server":
    case "unavailable":
    case "invalid_response":
      return {
        form:
          mode === "create"
            ? "Não foi possível confirmar o cadastro. Feche e confira o catálogo antes de tentar de novo."
            : "Não foi possível confirmar a alteração. Feche e confira o catálogo antes de tentar de novo.",
      };
    default:
      return { form: "Não foi possível salvar o tipo de vistoria. Tente novamente." };
  }
}
