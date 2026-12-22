import { z } from "zod";
import { HttpError } from "../../../shared/errors/http-error.ts";

/**
 * Entrada das rotas de vistoria (P1.4.4.3), validada e normalizada com Zod.
 *
 * A rota já recusa nomes desconhecidos e tipos errados pelo schema JSON
 * (`propertyNames`, padrão da API). Aqui ficam as regras de negócio da
 * entrada: textos aparados (vazio → NULL, nunca placeholder), placa/chassi
 * normalizados (maiúsculas, sem espaço/hífen/ponto) com limites de tamanho sem
 * exigir Mercosul nem VIN estrito, datas reais, anos e quilometragem em faixa.
 *
 * Empresa, responsável, criador e status NÃO existem aqui: a identidade vem do
 * TenantScope da sessão e a vistoria nasce sempre como rascunho.
 * Mensagens de erro citam só o campo e a regra, nunca o valor recebido.
 */

export const INSPECTION_SITUATIONS = ["PARTICULAR", "LOJA", "LEILAO", "RECUPERADO", "SINISTRADO", "ALIENADO"] as const;
export const INSPECTION_STATUSES = ["DRAFT", "COMPLETED", "ARCHIVED"] as const;
export type InspectionStatus = (typeof INSPECTION_STATUSES)[number];
export type InspectionSituation = (typeof INSPECTION_SITUATIONS)[number];

/** Campos aceitos na criação (API em camelCase) → colunas. Também a lista de nomes permitida nos eventos. */
export const CREATE_FIELD_COLUMNS = Object.freeze({
  inspectionTypeId: "inspection_type_id",
  inspectionDate: "inspection_date",
  inspectionTime: "inspection_time",
  location: "location",
  clientName: "client_name",
  clientDocument: "client_document",
  clientPhone: "client_phone",
  clientEmail: "client_email",
  plate: "plate",
  chassis: "chassis",
  renavam: "renavam",
  brand: "brand",
  model: "model",
  version: "version",
  color: "color",
  fuel: "fuel",
  manufactureYear: "manufacture_year",
  modelYear: "model_year",
  mileage: "mileage",
  situation: "situation",
} as const);
export type CreateField = keyof typeof CREATE_FIELD_COLUMNS;
export const CREATE_FIELDS = Object.freeze(Object.keys(CREATE_FIELD_COLUMNS) as CreateField[]);

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
const length = (value: string) => [...value].length;

/** Texto livre: aparado; vazio → NULL; até `max` caracteres; sem caracteres de controle. */
const text = (max: number) =>
  z
    .string()
    .nullable()
    .transform((value) => (value === null ? null : value.trim() === "" ? null : value.trim()))
    .refine((value) => value === null || (length(value) <= max && !CONTROL_CHARS.test(value)), {
      message: `deve ter até ${max} caracteres, sem caracteres de controle`,
    });

/** Remove separadores comuns e passa para maiúsculas; vazio → NULL. */
const compactUpper = (value: string | null) => {
  if (value === null) return null;
  const compact = value.replace(/[\s.\-/]/g, "").toUpperCase();
  return compact === "" ? null : compact;
};

/** Placa: só letras e dígitos, 1 a 10 (antiga, Mercosul ou outros formatos legados). */
const plate = z
  .string()
  .nullable()
  .transform(compactUpper)
  .refine((value) => value === null || /^[A-Z0-9]{1,10}$/.test(value), { message: "deve ter de 1 a 10 letras ou dígitos" });

/** Chassi: só letras e dígitos, 1 a 17 (sem exigir VIN estrito). */
const chassis = z
  .string()
  .nullable()
  .transform(compactUpper)
  .refine((value) => value === null || /^[A-Z0-9]{1,17}$/.test(value), { message: "deve ter de 1 a 17 letras ou dígitos" });

/** RENAVAM: só dígitos, 1 a 11. */
const renavam = z
  .string()
  .nullable()
  .transform(compactUpper)
  .refine((value) => value === null || /^[0-9]{1,11}$/.test(value), { message: "deve ter de 1 a 11 dígitos" });

const email = z
  .string()
  .nullable()
  .transform((value) => (value === null || value.trim() === "" ? null : value.trim().toLowerCase()))
  .refine((value) => value === null || (length(value) <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value) && !CONTROL_CHARS.test(value)), {
    message: "deve ser um e-mail válido (até 254 caracteres)",
  });

/** Data real (AAAA-MM-DD) entre 1990-01-01 e 2100-12-31. */
const date = z
  .string()
  .nullable()
  .refine(
    (value) => {
      if (value === null) return true;
      const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
      if (!match) return false;
      const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
      const parsed = new Date(Date.UTC(year, month - 1, day));
      const real = parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
      return real && value >= "1990-01-01" && value <= "2100-12-31";
    },
    { message: "deve ser uma data válida (AAAA-MM-DD) entre 1990 e 2100" },
  );

/** Hora HH:MM ou HH:MM:SS. */
const time = z
  .string()
  .nullable()
  .refine((value) => value === null || /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(value), { message: "deve ser uma hora válida (HH:MM)" });

const year = z.number().int().min(1900).max(2100).nullable();

/** Os 20 campos de conteúdo (mesmas regras na criação e na edição). */
const inspectionFieldsSchema = z.object({
  inspectionTypeId: z.guid().nullable(),
  inspectionDate: date,
  inspectionTime: time,
  location: text(300),
  clientName: text(200),
  clientDocument: text(18),
  clientPhone: text(20),
  clientEmail: email,
  plate,
  chassis,
  renavam,
  brand: text(100),
  model: text(100),
  version: text(100),
  color: text(50),
  fuel: text(50),
  manufactureYear: year,
  modelYear: year,
  mileage: z.number().int().min(0).max(9_999_999).nullable(),
  situation: z.enum(INSPECTION_SITUATIONS).nullable(),
});

export const createInspectionSchema = inspectionFieldsSchema.partial().strict();

/** Rascunho normalizado: todo campo presente (ausente ou vazio → NULL). */
export type CreateInspectionInput = { [K in CreateField]: NonNullable<z.output<typeof createInspectionSchema>[K]> | null };

function validationError(issues: z.core.$ZodIssue[], location: "body" | "querystring"): HttpError {
  return new HttpError(
    400,
    "VALIDATION_ERROR",
    "Requisição inválida.",
    issues.map((issue) => ({
      location,
      path: `/${issue.path.map(String).join("/")}`,
      rule: issue.code,
      message: issue.message,
    })),
  );
}

export function parseCreateInspection(body: unknown): CreateInspectionInput {
  const parsed = createInspectionSchema.safeParse(body ?? {});
  if (!parsed.success) throw validationError(parsed.error.issues, "body");
  const input = {} as Record<CreateField, unknown>;
  for (const field of CREATE_FIELDS) input[field] = parsed.data[field] ?? null;
  return input as CreateInspectionInput;
}

/** Nomes das COLUNAS preenchidas no rascunho, em ordem (o evento guarda só nomes, nunca valores). */
export function filledColumns(input: CreateInspectionInput): string[] {
  return CREATE_FIELDS.filter((field) => input[field] !== null)
    .map((field) => CREATE_FIELD_COLUMNS[field])
    .sort();
}

// ---------------------------------------------------------------------------
// Edição e ciclo de vida (P1.4.4.4, etapa 2)
// ---------------------------------------------------------------------------

/** Faixa de `row_version` (integer do PostgreSQL, sempre >= 1). */
export const ROW_VERSION_LIMITS = Object.freeze({ min: 1, max: 2_147_483_647 });
const rowVersion = z.number().int().min(ROW_VERSION_LIMITS.min).max(ROW_VERSION_LIMITS.max);

/**
 * PATCH: `rowVersion` obrigatório + campos de conteúdo opcionais. Campo AUSENTE fica como está; `null`
 * (ou texto vazio, normalizado para `null`) LIMPA o campo. Mesmas regras de normalização da criação.
 */
export const updateInspectionSchema = inspectionFieldsSchema.partial().extend({ rowVersion }).strict();

export interface UpdateInspectionInput {
  rowVersion: number;
  /** Só os campos PRESENTES no corpo (ausente ≠ `null`), já normalizados. */
  changes: Partial<CreateInspectionInput>;
}

export function parseUpdateInspection(body: unknown): UpdateInspectionInput {
  const parsed = updateInspectionSchema.safeParse(body ?? {});
  if (!parsed.success) throw validationError(parsed.error.issues, "body");
  const data = parsed.data as Record<string, unknown>;
  const changes: Record<string, unknown> = {};
  for (const field of CREATE_FIELDS) {
    if (Object.hasOwn(data, field)) changes[field] = data[field] ?? null;
  }
  if (Object.keys(changes).length === 0) {
    throw new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.", [
      { location: "body", path: "/", rule: "at_least_one_field", message: "informe ao menos um campo para alterar" },
    ]);
  }
  return { rowVersion: parsed.data.rowVersion, changes: changes as Partial<CreateInspectionInput> };
}

/** Arquivar/desarquivar: o corpo carrega SÓ a versão esperada (o destino nunca vem do cliente). */
export const rowVersionBodySchema = z.object({ rowVersion }).strict();
/** Exclusão: versão esperada na querystring (`?rowVersion=n`). */
export const rowVersionQuerySchema = z.object({ rowVersion }).strict();

export function parseRowVersionBody(body: unknown): number {
  const parsed = rowVersionBodySchema.safeParse(body ?? {});
  if (!parsed.success) throw validationError(parsed.error.issues, "body");
  return parsed.data.rowVersion;
}

export function parseRowVersionQuery(query: unknown): number {
  const parsed = rowVersionQuerySchema.safeParse(query ?? {});
  if (!parsed.success) throw validationError(parsed.error.issues, "querystring");
  return parsed.data.rowVersion;
}

// ---------------------------------------------------------------------------
// Listagem
// ---------------------------------------------------------------------------

export const INSPECTION_LIST_SORTS = ["createdAt", "number", "inspectionDate"] as const;
export type InspectionListSort = (typeof INSPECTION_LIST_SORTS)[number];
export const INSPECTION_PAGE_LIMITS = Object.freeze({ defaultLimit: 25, maxLimit: 100, maxOffset: 10_000 });

/** Pesquisa geral (P1.6.6.1): aparada, de 2 a 100 caracteres, sem caracteres de controle. */
export const INSPECTION_SEARCH_LIMITS = Object.freeze({ min: 2, max: 100 });
const search = z
  .string()
  .transform((value) => value.trim())
  .refine((value) => length(value) >= INSPECTION_SEARCH_LIMITS.min && length(value) <= INSPECTION_SEARCH_LIMITS.max && !CONTROL_CHARS.test(value), {
    message: `deve ter de ${INSPECTION_SEARCH_LIMITS.min} a ${INSPECTION_SEARCH_LIMITS.max} caracteres, sem caracteres de controle`,
  });

export const listInspectionsSchema = z
  .object({
    limit: z.number().int().min(1).max(INSPECTION_PAGE_LIMITS.maxLimit).default(INSPECTION_PAGE_LIMITS.defaultLimit),
    offset: z.number().int().min(0).max(INSPECTION_PAGE_LIMITS.maxOffset).default(0),
    sort: z.enum(INSPECTION_LIST_SORTS).default("createdAt"),
    status: z.enum(INSPECTION_STATUSES).optional(),
    plate: plate.optional(),
    plateMatch: z.enum(["prefix", "exact"]).default("prefix"),
    clientName: text(200).optional(),
    inspectionTypeId: z.guid().optional(),
    // P1.6.6.1: período inclusivo sobre inspection_date (mesma regra de data da criação) e pesquisa geral.
    dateFrom: date.optional(),
    dateTo: date.optional(),
    q: search.optional(),
  })
  .strict()
  .superRefine((value, context) => {
    // Comparação de texto vale para AAAA-MM-DD já validado.
    if (value.dateFrom && value.dateTo && value.dateFrom > value.dateTo) {
      context.addIssue({ code: "custom", path: ["dateFrom"], message: "não pode ser posterior a dateTo" });
    }
  });

export interface InspectionListFilters {
  limit: number;
  offset: number;
  sort: InspectionListSort;
  status: InspectionStatus | null;
  plate: string | null;
  plateMatch: "prefix" | "exact";
  clientName: string | null;
  inspectionTypeId: string | null;
  /** Início do período (AAAA-MM-DD), inclusivo. */
  dateFrom: string | null;
  /** Fim do período (AAAA-MM-DD), inclusivo. */
  dateTo: string | null;
  /** Pesquisa geral (aparada). */
  q: string | null;
}

export function parseListInspections(query: unknown): InspectionListFilters {
  const parsed = listInspectionsSchema.safeParse(query ?? {});
  if (!parsed.success) throw validationError(parsed.error.issues, "querystring");
  const value = parsed.data;
  return {
    limit: value.limit,
    offset: value.offset,
    sort: value.sort,
    status: value.status ?? null,
    plate: value.plate ?? null,
    plateMatch: value.plateMatch,
    clientName: value.clientName ?? null,
    inspectionTypeId: value.inspectionTypeId ?? null,
    dateFrom: value.dateFrom ?? null,
    dateTo: value.dateTo ?? null,
    q: value.q ?? null,
  };
}

/** Placa e chassi na pesquisa geral: sem os separadores comuns, em maiúsculas (como são gravados). */
export const compactSearchCode = (value: string): string => value.replace(/[\s.\-/]/g, "").toUpperCase();

/** Escapa `\`, `%` e `_` para LIKE/ILIKE com `ESCAPE '\'` (o termo vale literalmente). */
export function escapeLikePattern(value: string): string {
  return value.replace(/[\\%_]/g, (char) => `\\${char}`);
}
