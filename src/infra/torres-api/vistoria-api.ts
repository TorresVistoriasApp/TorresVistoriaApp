import { z } from "zod";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresApiClient, type TorresApiClient } from "@/infra/torres-api/http-client";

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
 *
 * Contrato (server/src/modules/vistoria/inspections/inspections.routes.ts):
 * - GET /api/v1/vistoria/inspections?limit&offset&status&plate&clientName → 200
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

export interface ListInspectionsOptions {
  limit?: number;
  offset?: number;
  status?: TorresInspectionStatus;
  /** Começo da placa. */
  plate?: string;
  /** Trecho do nome do cliente. */
  clientName?: string;
  signal?: AbortSignal;
}

export interface TorresVistoriaApi {
  /** Tipos de vistoria ativos da empresa da sessão (paginado). Sem cache nem persistência. */
  listInspectionTypes(options?: ListInspectionTypesOptions): Promise<TorresInspectionTypePage>;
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
}

function assertRange({ limit, offset }: { limit?: number; offset?: number }, maxLimit: number, maxOffset: number): void {
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > maxLimit)) {
    throw new RangeError(`limit deve ser inteiro entre 1 e ${maxLimit}.`);
  }
  if (offset !== undefined && (!Number.isInteger(offset) || offset < 0 || offset > maxOffset)) {
    throw new RangeError(`offset deve ser inteiro entre 0 e ${maxOffset}.`);
  }
}

function assertInspectionFilters({ status, plate, clientName }: ListInspectionsOptions): void {
  if (status !== undefined && !(TORRES_INSPECTION_STATUSES as readonly string[]).includes(status)) throw new RangeError("status inválido.");
  if (plate !== undefined && plate.length > INSPECTION_PLATE_FILTER_MAX) throw new RangeError("plate longo demais.");
  if (clientName !== undefined && clientName.length > INSPECTION_CLIENT_FILTER_MAX) throw new RangeError("clientName longo demais.");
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

function assertPage(options: ListInspectionTypesOptions): void {
  const { sort } = options;
  assertRange(options, INSPECTION_TYPE_MAX_LIMIT, INSPECTION_TYPE_MAX_OFFSET);
  if (sort !== undefined && !(INSPECTION_TYPE_SORTS as readonly string[]).includes(sort)) throw new RangeError("sort inválido.");
}

const parsePage = (body: unknown): TorresInspectionTypePage => torresInspectionTypePageSchema.parse(body);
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

    async listInspections(options = {}) {
      assertRange(options, INSPECTION_MAX_LIMIT, INSPECTION_MAX_OFFSET);
      assertInspectionFilters(options);
      const { limit, offset, status, plate, clientName, signal } = options;
      return client.request("GET", VISTORIA_INSPECTIONS_PATH, {
        parse: parseInspectionPage,
        query: { limit, offset, status, plate, clientName },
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

    async updateInspection(id, { rowVersion, ...input }) {
      if (!Number.isInteger(rowVersion) || rowVersion < 1 || rowVersion > INSPECTION_MAX_ROW_VERSION) throw new RangeError("rowVersion inválida.");
      const content = inspectionContent(input);
      if (Object.keys(content).length === 0) throw new RangeError("Informe ao menos um campo para alterar.");
      return client.request("PATCH", inspectionPath(id), { body: { ...content, rowVersion }, parse: parseInspection(id) });
    },
  };
}
