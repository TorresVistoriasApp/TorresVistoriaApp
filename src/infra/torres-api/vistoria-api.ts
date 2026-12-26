import { z } from "zod";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresApiClient, TORRES_PDF_TYPES, type TorresApiClient } from "@/infra/torres-api/http-client";

/**
 * Dados de negócio do Torres Vistoria na API própria (P1.4.4.2; vistorias na P1.6.2).
 *
 * Contrato (server/src/modules/vistoria/inspection-types/inspection-types.routes.ts):
 * - GET /api/v1/vistoria/inspection-types?limit&offset&sort → 200
 *   `{ items: [{ id, name, price, sortOrder }], page: { limit, offset, total } }`.
 *   Só tipos ATIVOS da empresa da SESSÃO. `price` é decimal com 2 casas, em
 *   texto. Nenhum parâmetro identifica a empresa: outro nome na query → 400.
 *   Erros: 401 (sem sessão), 403 (PLATFORM_ADMIN ou papel não permitido), 400,
 *   503.
 * - POST /api/v1/vistoria/inspection-types com `{ name, price }` → 201 com o tipo
 *   (ativo, ordem 0). PATCH /api/v1/vistoria/inspection-types/:id com `name` e/ou
 *   `price` → 200 com o tipo (só tipo ativo da empresa; senão 404). Só SUPER_ADMIN
 *   (403 para os demais). `price` em texto com 2 casas. 409
 *   `INSPECTION_TYPE_NAME_TAKEN`: nome já usado na empresa, sem diferenciar
 *   maiúsculas (P1.7.5).
 *
 * Contrato (server/src/modules/vistoria/inspections/inspections.routes.ts):
 * - GET /api/v1/vistoria/inspections?limit&offset&sort&status&plate&plateMatch&clientName&inspectionTypeId&dateFrom&dateTo&q → 200
 *   `{ items: [resumo], page: { limit, offset, total } }`, da mais recente para a mais
 *   antiga. INSPECTOR recebe só as vistorias em que é o responsável. Sem `status`, as
 *   arquivadas ficam de fora. `plate` busca pelo começo da placa.
 * - GET /api/v1/vistoria/inspections/:id → 200 com a vistoria. 404 para inexistente,
 *   excluída, de outra empresa ou (INSPECTOR) de outro responsável, sem distinguir.
 * - POST /api/v1/vistoria/inspections com os campos de conteúdo → 201 com a vistoria
 *   (rascunho). Não é idempotente: repetir cria outra.
 * - PATCH /api/v1/vistoria/inspections/:id com `rowVersion` e os campos a mudar → 200
 *   com a vistoria. Ausente mantém; `null` limpa. 404 como no detalhe.
 *   Erros das escritas: 400 com os campos recusados, 409 (`INSPECTION_VERSION_CONFLICT`,
 *   `INSPECTION_INVALID_STATE`) e 422 (`INSPECTION_TYPE_UNAVAILABLE`).
 *
 * Checklist da vistoria (server/src/modules/vistoria/checklist/checklist.routes.ts; P1.6.5):
 * - GET /api/v1/vistoria/inspections/:id/checklist → 200 com o catálogo FIXO, a resposta de cada item (sem resposta
 *   gravada = PENDENTE, versão 0) e o resumo. Mesmo escopo e mesmo 404 do detalhe.
 * - PUT /api/v1/vistoria/inspections/:id/checklist/items com `{ category, itemName, status, notes, rowVersion }` → 200
 *   com o item e o resumo. A versão é a do ITEM (0 = sem resposta). 409 `CHECKLIST_ITEM_VERSION_CONFLICT` (outra
 *   operação gravou o item) ou `INSPECTION_INVALID_STATE` (não é rascunho). A versão da vistoria não muda.
 */

export const VISTORIA_INSPECTION_TYPES_PATH = "/vistoria/inspection-types";

export const INSPECTION_TYPE_SORTS = ["sortOrder", "name"] as const;
export type TorresInspectionTypeSort = (typeof INSPECTION_TYPE_SORTS)[number];
/** Limites da rota (mesmos do backend). */
export const INSPECTION_TYPE_MAX_LIMIT = 100;
export const INSPECTION_TYPE_MAX_OFFSET = 10_000;

const inspectionTypeSchema = z.object({
  id: z.guid(),
  name: z.string().min(1).max(120),
  price: z.string().regex(/^\d{1,10}\.\d{2}$/),
  sortOrder: z.number().int().min(0),
});

/** Página do catálogo; o mesmo tipo nunca aparece duas vezes. */
export const torresInspectionTypePageSchema = z
  .object({
    items: z.array(inspectionTypeSchema),
    page: z.object({
      limit: z.number().int().min(1).max(INSPECTION_TYPE_MAX_LIMIT),
      offset: z.number().int().min(0).max(INSPECTION_TYPE_MAX_OFFSET),
      total: z.number().int().min(0),
    }),
  })
  .refine(({ items }) => new Set(items.map((item) => item.id)).size === items.length, { message: "Tipo repetido na página." })
  .refine(({ items, page }) => items.length <= page.limit, { message: "Página maior que o limite." });

export type TorresInspectionType = z.infer<typeof inspectionTypeSchema>;
export type TorresInspectionTypePage = z.infer<typeof torresInspectionTypePageSchema>;

/** Cadastro e edição do catálogo (P1.7.5): mesmas regras do backend (inspection-type-input.ts). */
export const INSPECTION_TYPE_NAME_MAX = 120;
export const INSPECTION_TYPE_PRICE_PATTERN = /^(?:0|[1-9]\d{0,9})\.\d{2}$/;
/** Código do 409 de nome repetido na empresa. */
export const INSPECTION_TYPE_NAME_TAKEN = "INSPECTION_TYPE_NAME_TAKEN";

export interface TorresInspectionTypeInput {
  name: string;
  /** Decimal em texto com 2 casas (ex.: "350.00"). */
  price: string;
}

export type TorresInspectionTypeUpdate = Partial<TorresInspectionTypeInput>;

export interface ListInspectionTypesOptions {
  limit?: number;
  offset?: number;
  sort?: TorresInspectionTypeSort;
  signal?: AbortSignal;
}

export const VISTORIA_INSPECTIONS_PATH = "/vistoria/inspections";

export const TORRES_INSPECTION_STATUSES = ["DRAFT", "COMPLETED", "ARCHIVED"] as const;
export type TorresInspectionStatus = (typeof TORRES_INSPECTION_STATUSES)[number];
/** Limites da rota (mesmos do backend). */
export const INSPECTION_MAX_LIMIT = 100;
export const INSPECTION_MAX_OFFSET = 10_000;
export const INSPECTION_PLATE_FILTER_MAX = 20;
export const INSPECTION_CLIENT_FILTER_MAX = 200;

/** Rascunho: o que ainda não foi preenchido vem `null`. */
const inspectionSummarySchema = z.object({
  id: z.guid(),
  number: z.number().int().min(1),
  status: z.enum(TORRES_INSPECTION_STATUSES),
  inspectionTypeId: z.guid().nullable(),
  responsibleAccountId: z.guid(),
  inspectionDate: z.iso.date().nullable(),
  clientName: z.string().nullable(),
  plate: z.string().nullable(),
  brand: z.string().nullable(),
  model: z.string().nullable(),
  situation: z.string().nullable(),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

/** Detalhe: todos os campos da rota. Textos livres; datas e horas sem fuso. */
export const torresInspectionSchema = inspectionSummarySchema.extend({
  createdByAccountId: z.guid(),
  inspectionTime: z.iso.time().nullable(),
  location: z.string().nullable(),
  clientDocument: z.string().nullable(),
  clientPhone: z.string().nullable(),
  clientEmail: z.string().nullable(),
  chassis: z.string().nullable(),
  renavam: z.string().nullable(),
  version: z.string().nullable(),
  color: z.string().nullable(),
  fuel: z.string().nullable(),
  manufactureYear: z.number().int().nullable(),
  modelYear: z.number().int().nullable(),
  mileage: z.number().int().min(0).nullable(),
  rowVersion: z.number().int().min(1),
});

/** Página de vistorias; a mesma vistoria nunca aparece duas vezes. */
export const torresInspectionPageSchema = z
  .object({
    items: z.array(inspectionSummarySchema),
    page: z.object({
      limit: z.number().int().min(1).max(INSPECTION_MAX_LIMIT),
      offset: z.number().int().min(0).max(INSPECTION_MAX_OFFSET),
      total: z.number().int().min(0),
    }),
  })
  .refine(({ items }) => new Set(items.map((item) => item.id)).size === items.length, { message: "Vistoria repetida na página." })
  .refine(({ items, page }) => items.length <= page.limit, { message: "Página maior que o limite." });

export type TorresInspectionSummary = z.infer<typeof inspectionSummarySchema>;
export type TorresInspection = z.infer<typeof torresInspectionSchema>;
export type TorresInspectionPage = z.infer<typeof torresInspectionPageSchema>;

/** Campos de conteúdo aceitos na criação e na edição (os mesmos do backend). */
export const INSPECTION_CONTENT_FIELDS = [
  "inspectionTypeId",
  "inspectionDate",
  "inspectionTime",
  "location",
  "clientName",
  "clientDocument",
  "clientPhone",
  "clientEmail",
  "plate",
  "chassis",
  "renavam",
  "brand",
  "model",
  "version",
  "color",
  "fuel",
  "manufactureYear",
  "modelYear",
  "mileage",
  "situation",
] as const satisfies ReadonlyArray<keyof TorresInspection>;
export type TorresInspectionContentField = (typeof INSPECTION_CONTENT_FIELDS)[number];
export const INSPECTION_MAX_ROW_VERSION = 2_147_483_647;

/** Campo ausente (ou `undefined`) não é enviado; `null` deixa o campo vazio. */
export type TorresInspectionInput = Partial<Pick<TorresInspection, TorresInspectionContentField>>;
export interface TorresInspectionUpdate extends TorresInspectionInput {
  /** Versão que a tela mostrava. */
  rowVersion: number;
}

/** Ordenações da listagem (as do backend). */
export const INSPECTION_LIST_SORTS = ["createdAt", "number", "inspectionDate"] as const;
export type TorresInspectionListSort = (typeof INSPECTION_LIST_SORTS)[number];
/** Como a placa é comparada: começo (padrão do backend) ou exata. */
export const INSPECTION_PLATE_MATCHES = ["prefix", "exact"] as const;
export type TorresInspectionPlateMatch = (typeof INSPECTION_PLATE_MATCHES)[number];
/** Pesquisa geral (P1.6.6): tamanho depois de aparada. */
export const INSPECTION_SEARCH_LIMITS = Object.freeze({ min: 2, max: 100 });
/** Datas aceitas pelo backend (inclusive). */
export const INSPECTION_DATE_LIMITS = Object.freeze({ min: "1990-01-01", max: "2100-12-31" });

/**
 * Filtros da listagem. Ausente, `null` ou texto vazio: o parâmetro não é enviado (o backend usa o padrão).
 * A empresa e o responsável nunca são filtros: vêm da sessão.
 */
export interface ListInspectionsOptions {
  limit?: number;
  offset?: number;
  /** Padrão do backend: `createdAt` (mais recentes primeiro). */
  sort?: TorresInspectionListSort;
  status?: TorresInspectionStatus;
  /** Placa: começo (`plateMatch` ausente ou `prefix`) ou exata (`exact`). */
  plate?: string;
  plateMatch?: TorresInspectionPlateMatch;
  /** Trecho do nome do cliente. */
  clientName?: string;
  inspectionTypeId?: string;
  /** Início do período (AAAA-MM-DD), inclusivo, sobre a data da vistoria. */
  dateFrom?: string;
  /** Fim do período (AAAA-MM-DD), inclusivo. */
  dateTo?: string;
  /** Pesquisa geral: placa, chassi, cliente, marca, modelo ou número da vistoria. */
  q?: string;
  signal?: AbortSignal;
}

/** Status de um item do checklist (os mesmos do legado). */
export const TORRES_CHECKLIST_STATUSES = ["PENDENTE", "CONFORME", "NAO_CONFORME", "NA"] as const;
export type TorresChecklistStatus = (typeof TORRES_CHECKLIST_STATUSES)[number];
export const CHECKLIST_NOTES_MAX = 1000;

const checklistItemSchema = z.object({
  name: z.string().min(1),
  criteria: z.string(),
  status: z.enum(TORRES_CHECKLIST_STATUSES),
  notes: z.string().nullable(),
  rowVersion: z.number().int().min(0),
  updatedAt: z.iso.datetime().nullable(),
});
const checklistSummarySchema = z.object({
  total: z.number().int().min(0),
  pending: z.number().int().min(0),
  conforme: z.number().int().min(0),
  naoConforme: z.number().int().min(0),
  naoAplicavel: z.number().int().min(0),
  missingNotes: z.number().int().min(0),
  complete: z.boolean(),
});
/** Checklist de uma vistoria: catálogo do backend + respostas. Categorias e itens sem repetição. */
export const torresChecklistSchema = z
  .object({
    inspectionId: z.guid(),
    editable: z.boolean(),
    categories: z.array(z.object({ key: z.string().min(1), label: z.string(), description: z.string(), items: z.array(checklistItemSchema) })),
    summary: checklistSummarySchema,
  })
  .refine(({ categories }) => new Set(categories.map((category) => category.key)).size === categories.length, { message: "Categoria repetida." })
  .refine(({ categories }) => categories.every(({ items }) => new Set(items.map((item) => item.name)).size === items.length), { message: "Item repetido." });
const savedChecklistItemSchema = z.object({ category: z.string().min(1), item: checklistItemSchema, summary: checklistSummarySchema });

export type TorresChecklist = z.infer<typeof torresChecklistSchema>;
export type TorresChecklistItem = z.infer<typeof checklistItemSchema>;
export type TorresChecklistSummary = z.infer<typeof checklistSummarySchema>;
export type TorresSavedChecklistItem = z.infer<typeof savedChecklistItemSchema>;
export interface TorresChecklistItemInput {
  category: string;
  itemName: string;
  status: TorresChecklistStatus;
  notes: string | null;
  /** Versão do item que a tela mostrava; 0 se ainda sem resposta. */
  rowVersion: number;
}

// ---------------------------------------------------------------------------
// Laudo e conclusão (P1.6.10)
// ---------------------------------------------------------------------------

/** Pareceres técnicos (os do legado). */
export const TORRES_INSPECTION_OPINIONS = ["APROVADO", "APROVADO_COM_OBSERVACOES", "REPROVADO"] as const;
export type TorresInspectionOpinion = (typeof TORRES_INSPECTION_OPINIONS)[number];
/** Observações técnicas: até 5000 caracteres; pelo menos 10 para concluir. */
export const TORRES_TECHNICAL_NOTES_LIMITS = Object.freeze({ completionMin: 10, max: 5000 });

const hex64 = z.string().regex(/^[0-9a-f]{64}$/);
const torresLaudoSchema = z.object({
  id: z.guid(),
  laudoNumber: z.string().regex(/^TV-\d{4}-\d{6,10}$/),
  verificationCode: z.string().regex(/^TV-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/),
  contentDigest: hex64,
  sizeBytes: z.number().int().min(1),
  sha256: hex64,
  issuedByAccountId: z.guid(),
  issuedAt: z.iso.datetime(),
});
const completionRequirementSchema = z.object({ code: z.string().min(1), message: z.string().min(1), fields: z.array(z.string()).optional() });
/** Avaliação técnica, laudo emitido e, no rascunho, o que falta para concluir. */
export const torresLaudoOverviewSchema = z.object({
  inspectionId: z.guid(),
  status: z.enum(TORRES_INSPECTION_STATUSES),
  editable: z.boolean(),
  assessment: z.object({
    opinion: z.enum(TORRES_INSPECTION_OPINIONS).nullable(),
    technicalNotes: z.string().max(TORRES_TECHNICAL_NOTES_LIMITS.max).nullable(),
    rowVersion: z.number().int().min(0),
    updatedAt: z.iso.datetime().nullable(),
  }),
  laudo: torresLaudoSchema.nullable(),
  requirements: z.object({ ready: z.boolean(), missing: z.array(completionRequirementSchema) }),
});

export type TorresLaudo = z.infer<typeof torresLaudoSchema>;
export type TorresLaudoOverview = z.infer<typeof torresLaudoOverviewSchema>;
export type TorresCompletionRequirement = z.infer<typeof completionRequirementSchema>;
export interface TorresAssessmentInput {
  opinion: TorresInspectionOpinion | null;
  technicalNotes: string | null;
  /** Versão da avaliação que a tela mostrava (0 = ainda não gravada). */
  rowVersion: number;
}
export interface TorresCompletedInspection {
  inspection: TorresInspection;
  laudo: TorresLaudo;
}

// ---------------------------------------------------------------------------
// Fotos da vistoria (P1.6.7)
// ---------------------------------------------------------------------------

/** Tipos aceitos pela API (o frontend envia WebP, preparado por compress-image.ts). */
export const TORRES_PHOTO_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
export type TorresPhotoMimeType = (typeof TORRES_PHOTO_MIME_TYPES)[number];
/** Limite por foto: o mesmo do backend e da compressão do frontend. */
export const TORRES_PHOTO_MAX_BYTES = 2 * 1024 * 1024;

const photoSchema = z.object({
  id: z.guid(),
  category: z.string().min(1).max(40),
  mimeType: z.enum(TORRES_PHOTO_MIME_TYPES),
  sizeBytes: z.number().int().min(1).max(TORRES_PHOTO_MAX_BYTES),
  width: z.number().int().min(1),
  height: z.number().int().min(1),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  createdByAccountId: z.guid(),
  createdAt: z.iso.datetime(),
});
/** Fotos de uma vistoria (metadados; o arquivo vem à parte, pela API). Sem repetição. */
export const torresPhotoListSchema = z
  .object({ inspectionId: z.guid(), editable: z.boolean(), maxPhotos: z.number().int().min(1), photos: z.array(photoSchema) })
  .refine(({ photos }) => new Set(photos.map((photo) => photo.id)).size === photos.length, { message: "Foto repetida." });

export type TorresPhoto = z.infer<typeof photoSchema>;
export type TorresPhotoList = z.infer<typeof torresPhotoListSchema>;
export interface TorresPhotoUpload {
  category: string;
  /** A foto já preparada (WebP, JPEG ou PNG, até 2 MB). */
  file: Blob;
}
export interface TorresPhotoUploadOptions {
  signal?: AbortSignal;
  /** Fração enviada (0 a 1). */
  onProgress?: (fraction: number) => void;
}

/** Base64 do conteúdo, em blocos (sem estourar a pilha em fotos de 2 MB). */
async function toBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

export interface TorresVistoriaApi {
  /** Tipos de vistoria ativos da empresa da sessão (paginado). Sem cache nem persistência. */
  listInspectionTypes(options?: ListInspectionTypesOptions): Promise<TorresInspectionTypePage>;
  /**
   * Cadastra um tipo (só SUPER_ADMIN). Sem resposta válida (`network`, `server`, `unavailable`, `invalid_response`), ele
   * pode ter sido gravado: recarregue o catálogo antes de tentar de novo (o nome repetido recebe 409).
   */
  createInspectionType(input: TorresInspectionTypeInput): Promise<TorresInspectionType>;
  /** Altera nome e/ou preço de um tipo ativo (só SUPER_ADMIN). Só os campos presentes são enviados. */
  updateInspectionType(id: string, input: TorresInspectionTypeUpdate): Promise<TorresInspectionType>;
  /** Vistorias no escopo da sessão: empresa ativa e, para INSPECTOR, só as dele (paginado). */
  listInspections(options?: ListInspectionsOptions): Promise<TorresInspectionPage>;
  /** Uma vistoria no mesmo escopo da listagem. Fora dele ou inexistente: `not_found`. */
  getInspection(id: string, options?: { signal?: AbortSignal }): Promise<TorresInspection>;
  /**
   * Cria um rascunho. Sem resposta válida (`network`, `server`, `unavailable`, `invalid_response`),
   * ele pode ter sido criado: nunca repita sozinho.
   */
  createInspection(input: TorresInspectionInput): Promise<TorresInspection>;
  /** Edita um rascunho na versão informada. Só os campos presentes são enviados. */
  updateInspection(id: string, input: TorresInspectionUpdate): Promise<TorresInspection>;
  /** Checklist da vistoria (catálogo + respostas + resumo), no mesmo escopo do detalhe. */
  getInspectionChecklist(id: string, options?: { signal?: AbortSignal }): Promise<TorresChecklist>;
  /** Grava a resposta de UM item na versão informada. Nunca repete sozinho. */
  saveChecklistItem(id: string, input: TorresChecklistItemInput): Promise<TorresSavedChecklistItem>;
  /** Fotos armazenadas da vistoria (metadados), no mesmo escopo do detalhe. */
  listInspectionPhotos(id: string, options?: { signal?: AbortSignal }): Promise<TorresPhotoList>;
  /** Arquivo de uma foto, pela API (nunca URL do armazenamento). */
  getInspectionPhotoContent(id: string, photoId: string, options?: { signal?: AbortSignal }): Promise<Blob>;
  /**
   * Envia UMA foto. Sem resposta válida (`network`, `server`, `unavailable`, `invalid_response`) ela pode ter
   * sido gravada: recarregue a lista antes de tentar de novo. Nunca repete sozinho.
   */
  uploadInspectionPhoto(id: string, input: TorresPhotoUpload, options?: TorresPhotoUploadOptions): Promise<TorresPhoto>;
  /** Exclui uma foto (só rascunho). */
  deleteInspectionPhoto(id: string, photoId: string): Promise<void>;
  /**
   * Relatório da vistoria em PDF (P1.6.9), gerado pela API no escopo da sessão. Pode levar alguns segundos (a API
   * busca e reduz as fotos). Nada é gravado: cada chamada gera de novo.
   */
  downloadInspectionReport(id: string, options?: { signal?: AbortSignal }): Promise<Blob>;
  /** Avaliação técnica, laudo emitido e o que falta para concluir (P1.6.10). */
  getInspectionLaudo(id: string, options?: { signal?: AbortSignal }): Promise<TorresLaudoOverview>;
  /** Grava parecer e observações técnicas (só rascunho) na versão informada. Nunca repete sozinho. */
  saveInspectionAssessment(id: string, input: TorresAssessmentInput): Promise<TorresLaudoOverview>;
  /**
   * Conclui o rascunho na versão informada e emite o laudo (tudo ou nada). Sem resposta válida (`network`,
   * `server`, `unavailable`, `invalid_response`), pode ter concluído: recarregue antes de tentar de novo.
   */
  completeInspection(id: string, rowVersion: number): Promise<TorresCompletedInspection>;
  /** PDF do laudo emitido, pela API (nunca URL do armazenamento). */
  downloadInspectionLaudo(id: string, options?: { signal?: AbortSignal }): Promise<Blob>;
}

function assertRange({ limit, offset }: { limit?: number; offset?: number }, maxLimit: number, maxOffset: number): void {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > maxLimit)) {
    throw new RangeError(`limit deve ser inteiro entre 1 e ${maxLimit}.`);
  }
  if (offset !== undefined && (!Number.isInteger(offset) || offset < 0 || offset > maxOffset)) {
    throw new RangeError(`offset deve ser inteiro entre 0 e ${maxOffset}.`);
  }
}

/** Texto opcional: ausente, `null` ou só espaços → não enviado. */
const presentText = (value: string | null | undefined): string | undefined => (value === undefined || value === null || value.trim() === "" ? undefined : value);
const present = <T>(value: T | null | undefined): T | undefined => (value === null ? undefined : value);
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

/** Data real AAAA-MM-DD dentro dos limites do backend. */
function isListDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(year, month - 1, day));
  const real = date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
  return real && value >= INSPECTION_DATE_LIMITS.min && value <= INSPECTION_DATE_LIMITS.max;
}

/** Filtros normalizados para a query: só os presentes, com os nomes do backend. Fora do contrato → RangeError, sem requisição. */
function inspectionListQuery(options: ListInspectionsOptions) {
  const sort = present(options.sort);
  const status = present(options.status);
  const plateMatch = present(options.plateMatch);
  const inspectionTypeId = presentText(options.inspectionTypeId);
  const plate = presentText(options.plate);
  const clientName = presentText(options.clientName);
  const dateFrom = presentText(options.dateFrom);
  const dateTo = presentText(options.dateTo);
  const q = presentText(options.q)?.trim();

  if (sort !== undefined && !(INSPECTION_LIST_SORTS as readonly string[]).includes(sort)) throw new RangeError("sort inválido.");
  if (status !== undefined && !(TORRES_INSPECTION_STATUSES as readonly string[]).includes(status)) throw new RangeError("status inválido.");
  if (plateMatch !== undefined && !(INSPECTION_PLATE_MATCHES as readonly string[]).includes(plateMatch)) throw new RangeError("plateMatch inválido.");
  if (plate !== undefined && plate.length > INSPECTION_PLATE_FILTER_MAX) throw new RangeError("plate longo demais.");
  if (clientName !== undefined && clientName.length > INSPECTION_CLIENT_FILTER_MAX) throw new RangeError("clientName longo demais.");
  if (inspectionTypeId !== undefined && !z.guid().safeParse(inspectionTypeId).success) throw new RangeError("inspectionTypeId inválido.");
  if (dateFrom !== undefined && !isListDate(dateFrom)) throw new RangeError("dateFrom inválida.");
  if (dateTo !== undefined && !isListDate(dateTo)) throw new RangeError("dateTo inválida.");
  if (dateFrom !== undefined && dateTo !== undefined && dateFrom > dateTo) throw new RangeError("dateFrom posterior a dateTo.");
  if (q !== undefined && ([...q].length < INSPECTION_SEARCH_LIMITS.min || [...q].length > INSPECTION_SEARCH_LIMITS.max || CONTROL_CHARS.test(q))) {
    throw new RangeError(`q deve ter de ${INSPECTION_SEARCH_LIMITS.min} a ${INSPECTION_SEARCH_LIMITS.max} caracteres, sem caracteres de controle.`);
  }
  return { sort, status, plate, plateMatch, clientName, inspectionTypeId, dateFrom, dateTo, q };
}

/** Só os campos de conteúdo presentes. Outro nome é erro de programação: não sai nem é descartado em silêncio. */
function inspectionContent(input: TorresInspectionInput): TorresInspectionInput {
  const unknown = Object.keys(input).filter((name) => !(INSPECTION_CONTENT_FIELDS as readonly string[]).includes(name));
  if (unknown.length > 0) throw new TypeError(`Campo não aceito na vistoria: ${unknown.join(", ")}.`);
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined));
}

/** Id impossível (ex.: endereço digitado): não existe, e nem chega ao servidor. */
function inspectionPath(id: string): string {
  if (!z.guid().safeParse(id).success) {
    throw new TorresApiError({ kind: "not_found", status: null, code: "INVALID_ID", path: VISTORIA_INSPECTIONS_PATH });
  }
  return `${VISTORIA_INSPECTIONS_PATH}/${id}`;
}

function photoPath(id: string, photoId: string): string {
  if (!z.guid().safeParse(photoId).success) {
    throw new TorresApiError({ kind: "not_found", status: null, code: "INVALID_ID", path: VISTORIA_INSPECTIONS_PATH });
  }
  return `${inspectionPath(id)}/photos/${photoId}`;
}

function assertPage(options: ListInspectionTypesOptions): void {
  const { sort } = options;
  assertRange(options, INSPECTION_TYPE_MAX_LIMIT, INSPECTION_TYPE_MAX_OFFSET);
  if (sort !== undefined && !(INSPECTION_TYPE_SORTS as readonly string[]).includes(sort)) throw new RangeError("sort inválido.");
}

const parsePage = (body: unknown): TorresInspectionTypePage => torresInspectionTypePageSchema.parse(body);

/**
 * Corpo do cadastro/edição do tipo: só `name` (aparado) e `price`, com as regras do backend. Fora delas nem chega ao
 * servidor (RangeError). Empresa, ativo e ordem nunca saem daqui.
 */
function inspectionTypeBody(input: TorresInspectionTypeUpdate): TorresInspectionTypeUpdate {
  const body: TorresInspectionTypeUpdate = {};
  if (input.name !== undefined) {
    const name = typeof input.name === "string" ? input.name.trim() : "";
    if (name.length < 1 || name.length > INSPECTION_TYPE_NAME_MAX || CONTROL_CHARS.test(name)) throw new RangeError("Nome do tipo inválido.");
    body.name = name;
  }
  if (input.price !== undefined) {
    if (typeof input.price !== "string" || !INSPECTION_TYPE_PRICE_PATTERN.test(input.price)) throw new RangeError("Preço do tipo inválido.");
    body.price = input.price;
  }
  return body;
}

function inspectionTypePath(id: string): string {
  if (!z.guid().safeParse(id).success) {
    throw new TorresApiError({ kind: "not_found", status: null, code: "INVALID_ID", path: VISTORIA_INSPECTION_TYPES_PATH });
  }
  return `${VISTORIA_INSPECTION_TYPES_PATH}/${id}`;
}

/** O tipo devolvido, e o mesmo do pedido (edição). */
const parseInspectionType = (id?: string) => (body: unknown): TorresInspectionType => {
  const type = inspectionTypeSchema.parse(body);
  if (id !== undefined && type.id.toLowerCase() !== id.toLowerCase()) throw new Error("Tipo diferente do pedido.");
  return type;
};
/** A vistoria completa, e a mesma do pedido. */
const parseInspection = (id: string) => (body: unknown): TorresInspection => {
  const inspection = torresInspectionSchema.parse(body);
  if (inspection.id.toLowerCase() !== id.toLowerCase()) throw new Error("Vistoria diferente da pedida.");
  return inspection;
};
const parseInspectionPage = (body: unknown): TorresInspectionPage => torresInspectionPageSchema.parse(body);

export function createTorresVistoriaApi(client: TorresApiClient = createTorresApiClient()): TorresVistoriaApi {
  return {
    async listInspectionTypes(options = {}) {
      // Validação antes da requisição: fora dos limites nem chega ao servidor.
      assertPage(options);
      return client.request("GET", VISTORIA_INSPECTION_TYPES_PATH, {
        parse: parsePage,
        query: { limit: options.limit, offset: options.offset, sort: options.sort },
        ...(options.signal ? { signal: options.signal } : {}),
      });
    },

    async createInspectionType(input) {
      if (input === null || typeof input !== "object" || input.name === undefined || input.price === undefined) {
        throw new RangeError("Informe nome e preço do tipo.");
      }
      return client.request("POST", VISTORIA_INSPECTION_TYPES_PATH, {
        body: inspectionTypeBody({ name: input.name, price: input.price }),
        parse: parseInspectionType(),
      });
    },

    async updateInspectionType(id, input) {
      const path = inspectionTypePath(id);
      const body = inspectionTypeBody({ name: input?.name, price: input?.price });
      if (Object.keys(body).length === 0) throw new RangeError("Informe ao menos um campo para alterar.");
      return client.request("PATCH", path, { body, parse: parseInspectionType(id) });
    },

    async listInspections(options = {}) {
      const limit = present(options.limit);
      const offset = present(options.offset);
      assertRange({ limit, offset }, INSPECTION_MAX_LIMIT, INSPECTION_MAX_OFFSET);
      const filters = inspectionListQuery(options);
      const { signal } = options;
      return client.request("GET", VISTORIA_INSPECTIONS_PATH, {
        parse: parseInspectionPage,
        // Ordem fixa e só nomes conhecidos: qualquer outra chave das opções (ex.: tenantId) nunca sai.
        query: { limit, offset, ...filters },
        ...(signal ? { signal } : {}),
      });
    },

    async getInspection(id, { signal } = {}) {
      return client.request("GET", inspectionPath(id), { parse: parseInspection(id), ...(signal ? { signal } : {}) });
    },

    async createInspection(input) {
      return client.request("POST", VISTORIA_INSPECTIONS_PATH, {
        body: inspectionContent(input),
        parse: (body) => torresInspectionSchema.parse(body),
      });
    },

    async getInspectionChecklist(id, { signal } = {}) {
      return client.request("GET", `${inspectionPath(id)}/checklist`, {
        parse: (body) => {
          const checklist = torresChecklistSchema.parse(body);
          if (checklist.inspectionId.toLowerCase() !== id.toLowerCase()) throw new Error("Checklist de outra vistoria.");
          return checklist;
        },
        ...(signal ? { signal } : {}),
      });
    },

    async saveChecklistItem(id, { category, itemName, status, notes, rowVersion }) {
      if (!Number.isInteger(rowVersion) || rowVersion < 0 || rowVersion > INSPECTION_MAX_ROW_VERSION) throw new RangeError("rowVersion inválida.");
      if (!(TORRES_CHECKLIST_STATUSES as readonly string[]).includes(status)) throw new RangeError("status inválido.");
      return client.request("PUT", `${inspectionPath(id)}/checklist/items`, {
        // Só estes cinco nomes: empresa, conta e vistoria nunca vão no corpo.
        body: { category, itemName, status, notes, rowVersion },
        parse: (body) => {
          const saved = savedChecklistItemSchema.parse(body);
          if (saved.category !== category || saved.item.name !== itemName) throw new Error("Item diferente do enviado.");
          return saved;
        },
      });
    },

    async listInspectionPhotos(id, { signal } = {}) {
      return client.request("GET", `${inspectionPath(id)}/photos`, {
        parse: (body) => {
          const list = torresPhotoListSchema.parse(body);
          if (list.inspectionId.toLowerCase() !== id.toLowerCase()) throw new Error("Fotos de outra vistoria.");
          return list;
        },
        ...(signal ? { signal } : {}),
      });
    },

    async getInspectionPhotoContent(id, photoId, { signal } = {}) {
      return client.requestImage(`${photoPath(id, photoId)}/content`, signal ? { signal } : {});
    },

    async uploadInspectionPhoto(id, { category, file }, { signal, onProgress } = {}) {
      const path = `${inspectionPath(id)}/photos`;
      if (!/^[A-Z0-9_]{1,40}$/.test(category)) throw new RangeError("Categoria inválida.");
      const mimeType = file.type.toLowerCase();
      if (!(TORRES_PHOTO_MIME_TYPES as readonly string[]).includes(mimeType)) throw new RangeError("Use uma imagem JPEG, PNG ou WebP.");
      if (file.size === 0 || file.size > TORRES_PHOTO_MAX_BYTES) throw new RangeError("A foto precisa ter até 2 MB.");
      const data = await toBase64(file);
      return client.request("POST", path, {
        // Só estes três nomes: empresa, conta, vistoria e nome do arquivo nunca vão no corpo.
        body: { category, mimeType, data },
        parse: (body) => {
          const photo = photoSchema.parse(body);
          if (photo.category !== category || photo.sizeBytes !== file.size) throw new Error("Foto diferente da enviada.");
          return photo;
        },
        ...(signal ? { signal } : {}),
        ...(onProgress ? { onUploadProgress: onProgress } : {}),
      });
    },

    async deleteInspectionPhoto(id, photoId) {
      await client.request("DELETE", photoPath(id, photoId));
    },

    async downloadInspectionReport(id, { signal } = {}) {
      return client.requestFile(`${inspectionPath(id)}/report`, TORRES_PDF_TYPES, signal ? { signal } : {});
    },

    async getInspectionLaudo(id, { signal } = {}) {
      return client.request("GET", `${inspectionPath(id)}/laudo`, {
        parse: (body) => {
          const overview = torresLaudoOverviewSchema.parse(body);
          if (overview.inspectionId.toLowerCase() !== id.toLowerCase()) throw new Error("Laudo de outra vistoria.");
          return overview;
        },
        ...(signal ? { signal } : {}),
      });
    },

    async saveInspectionAssessment(id, { opinion, technicalNotes, rowVersion }) {
      if (!Number.isInteger(rowVersion) || rowVersion < 0 || rowVersion > INSPECTION_MAX_ROW_VERSION) throw new RangeError("rowVersion inválida.");
      if (opinion !== null && !(TORRES_INSPECTION_OPINIONS as readonly string[]).includes(opinion)) throw new RangeError("Parecer inválido.");
      if (technicalNotes !== null && [...technicalNotes].length > TORRES_TECHNICAL_NOTES_LIMITS.max) throw new RangeError("Observações técnicas longas demais.");
      return client.request("PUT", `${inspectionPath(id)}/assessment`, {
        // Só estes três nomes: empresa, conta e vistoria nunca vão no corpo.
        body: { opinion, technicalNotes, rowVersion },
        parse: (body) => {
          const overview = torresLaudoOverviewSchema.parse(body);
          if (overview.inspectionId.toLowerCase() !== id.toLowerCase()) throw new Error("Laudo de outra vistoria.");
          return overview;
        },
      });
    },

    async completeInspection(id, rowVersion) {
      if (!Number.isInteger(rowVersion) || rowVersion < 1 || rowVersion > INSPECTION_MAX_ROW_VERSION) throw new RangeError("rowVersion inválida.");
      return client.request("POST", `${inspectionPath(id)}/complete`, {
        body: { rowVersion },
        parse: (body) => {
          const parsed = z.object({ inspection: torresInspectionSchema, laudo: torresLaudoSchema }).parse(body);
          if (parsed.inspection.id.toLowerCase() !== id.toLowerCase()) throw new Error("Vistoria diferente da pedida.");
          if (parsed.inspection.status !== "COMPLETED") throw new Error("Vistoria não concluída.");
          return parsed;
        },
      });
    },

    async downloadInspectionLaudo(id, { signal } = {}) {
      return client.requestFile(`${inspectionPath(id)}/laudo/content`, TORRES_PDF_TYPES, signal ? { signal } : {});
    },

    async updateInspection(id, { rowVersion, ...input }) {
      if (!Number.isInteger(rowVersion) || rowVersion < 1 || rowVersion > INSPECTION_MAX_ROW_VERSION) throw new RangeError("rowVersion inválida.");
      const content = inspectionContent(input);
      if (Object.keys(content).length === 0) throw new RangeError("Informe ao menos um campo para alterar.");
      return client.request("PATCH", inspectionPath(id), { body: { ...content, rowVersion }, parse: parseInspection(id) });
    },
  };
}
