import { z } from "zod";
import { createTorresApiClient, type TorresApiClient } from "@/infra/torres-api/http-client";

/**
 * Indicadores operacionais do Dashboard na API própria (P1.7.2; backend P1.7.1).
 *
 * Contrato (server/src/modules/vistoria/dashboard/dashboard.routes.ts):
 * - GET /api/v1/vistoria/dashboard/summary → 200 `{ scope, inspections: { total, draft, completed, archived } }`.
 * - GET /api/v1/vistoria/dashboard/monthly?year=AAAA → 200 `{ scope, year, months: [{ month: "AAAA-MM", inspections }] }`
 *   (sempre 12 meses, em ordem).
 * - GET /api/v1/vistoria/dashboard/brands → 200 `{ scope, items: [{ brand, count }], others, unknown, total }`
 *   (no máximo 10 marcas).
 * - `scope`: `TENANT` (empresa inteira) ou `OWN` (só as vistorias em que a conta é a responsável). Quem decide é o
 *   backend, pela sessão; nenhum parâmetro identifica empresa, conta ou responsável.
 * - Sem receita, despesas ou lucro. Erros: 401, 403 (PLATFORM_ADMIN), 400, 503.
 *
 * As respostas são conferidas aqui com as mesmas regras do backend (somas, 12 meses do ano pedido): uma resposta
 * incoerente vira `invalid_response`, nunca um indicador inventado.
 */

export const VISTORIA_DASHBOARD_SUMMARY_PATH = "/vistoria/dashboard/summary";
export const VISTORIA_DASHBOARD_MONTHLY_PATH = "/vistoria/dashboard/monthly";
export const VISTORIA_DASHBOARD_BRANDS_PATH = "/vistoria/dashboard/brands";

/** Faixa de anos aceita pelo backend (inclusiva). */
export const DASHBOARD_YEAR_LIMITS = Object.freeze({ min: 2000, max: 2100 });
/** Máximo de marcas listadas pelo backend; as demais vêm somadas em `others`. */
export const DASHBOARD_BRAND_TOP_LIMIT = 10;

export const TORRES_DASHBOARD_SCOPES = ["TENANT", "OWN"] as const;
export type TorresDashboardScope = (typeof TORRES_DASHBOARD_SCOPES)[number];

const count = z.number().int().min(0);
const scope = z.enum(TORRES_DASHBOARD_SCOPES);

export const torresDashboardSummarySchema = z
  .object({
    scope,
    inspections: z.object({ total: count, draft: count, completed: count, archived: count }),
  })
  .refine(({ inspections: i }) => i.total === i.draft + i.completed + i.archived, { message: "Totais incoerentes." });

export const torresDashboardMonthlySchema = z
  .object({
    scope,
    year: z.number().int().min(DASHBOARD_YEAR_LIMITS.min).max(DASHBOARD_YEAR_LIMITS.max),
    months: z.array(z.object({ month: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/), inspections: count })).length(12),
  })
  .refine(({ year, months }) => months.every((point, index) => point.month === `${year}-${String(index + 1).padStart(2, "0")}`), {
    message: "Meses fora de ordem ou de outro ano.",
  });

export const torresDashboardBrandsSchema = z
  .object({
    scope,
    items: z.array(z.object({ brand: z.string().min(1).max(100), count: z.number().int().min(1) })).max(DASHBOARD_BRAND_TOP_LIMIT),
    others: count,
    unknown: count,
    total: count,
  })
  .refine(({ items, others, unknown, total }) => items.reduce((sum, item) => sum + item.count, 0) + others + unknown === total, {
    message: "Marcas incoerentes.",
  });

export type TorresDashboardSummary = z.infer<typeof torresDashboardSummarySchema>;
export type TorresDashboardMonthly = z.infer<typeof torresDashboardMonthlySchema>;
export type TorresDashboardBrands = z.infer<typeof torresDashboardBrandsSchema>;

export interface TorresDashboardApi {
  /** Totais por status no escopo da sessão. */
  getSummary(options?: { signal?: AbortSignal }): Promise<TorresDashboardSummary>;
  /** Vistorias por mês (data da vistoria) do ano informado, no escopo da sessão. */
  getMonthly(year: number, options?: { signal?: AbortSignal }): Promise<TorresDashboardMonthly>;
  /** Top 10 marcas, demais e sem marca, no escopo da sessão. */
  getBrands(options?: { signal?: AbortSignal }): Promise<TorresDashboardBrands>;
}

/** Ano dentro da faixa do backend; fora dela nem chega ao servidor. */
export function assertDashboardYear(year: number): void {
  if (!Number.isInteger(year) || year < DASHBOARD_YEAR_LIMITS.min || year > DASHBOARD_YEAR_LIMITS.max) {
    throw new RangeError(`Ano do Dashboard fora da faixa ${DASHBOARD_YEAR_LIMITS.min}–${DASHBOARD_YEAR_LIMITS.max}.`);
  }
}

export function createTorresDashboardApi(client: TorresApiClient = createTorresApiClient()): TorresDashboardApi {
  return {
    async getSummary({ signal } = {}) {
      return client.request("GET", VISTORIA_DASHBOARD_SUMMARY_PATH, {
        parse: (body) => torresDashboardSummarySchema.parse(body),
        ...(signal ? { signal } : {}),
      });
    },

    async getMonthly(year, { signal } = {}) {
      assertDashboardYear(year);
      return client.request("GET", VISTORIA_DASHBOARD_MONTHLY_PATH, {
        parse: (body) => {
          const monthly = torresDashboardMonthlySchema.parse(body);
          if (monthly.year !== year) throw new Error("Evolução mensal de outro ano.");
          return monthly;
        },
        // Só o ano: nenhuma outra chave sai.
        query: { year },
        ...(signal ? { signal } : {}),
      });
    },

    async getBrands({ signal } = {}) {
      return client.request("GET", VISTORIA_DASHBOARD_BRANDS_PATH, {
        parse: (body) => torresDashboardBrandsSchema.parse(body),
        ...(signal ? { signal } : {}),
      });
    },
  };
}
