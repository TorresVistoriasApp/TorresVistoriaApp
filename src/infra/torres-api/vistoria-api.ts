import { z } from "zod";
import { createTorresApiClient, type TorresApiClient } from "@/infra/torres-api/http-client";

/**
 * Dados de negócio do Torres Vistoria na API própria (P1.4.4.2).
 *
 * Contrato (server/src/modules/vistoria/inspection-types/inspection-types.routes.ts):
 * - GET /api/v1/vistoria/inspection-types?limit&offset&sort → 200
 *   `{ items: [{ id, name, price, sortOrder }], page: { limit, offset, total } }`.
 *   Só tipos ATIVOS da empresa da SESSÃO. `price` é decimal com 2 casas, em
 *   texto. Nenhum parâmetro identifica a empresa: outro nome na query → 400.
 *   Erros: 401 (sem sessão), 403 (PLATFORM_ADMIN ou papel não permitido), 400,
 *   503.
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

export interface TorresVistoriaApi {
  /** Tipos de vistoria ativos da empresa da sessão (paginado). Sem cache nem persistência. */
  listInspectionTypes(options?: ListInspectionTypesOptions): Promise<TorresInspectionTypePage>;
}

function assertPage(options: ListInspectionTypesOptions): void {
  const { limit, offset, sort } = options;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > INSPECTION_TYPE_MAX_LIMIT)) {
    throw new RangeError(`limit deve ser inteiro entre 1 e ${INSPECTION_TYPE_MAX_LIMIT}.`);
  }
  if (offset !== undefined && (!Number.isInteger(offset) || offset < 0 || offset > INSPECTION_TYPE_MAX_OFFSET)) {
    throw new RangeError(`offset deve ser inteiro entre 0 e ${INSPECTION_TYPE_MAX_OFFSET}.`);
  }
  if (sort !== undefined && !(INSPECTION_TYPE_SORTS as readonly string[]).includes(sort)) throw new RangeError("sort inválido.");
}

const parsePage = (body: unknown): TorresInspectionTypePage => torresInspectionTypePageSchema.parse(body);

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
  };
}
