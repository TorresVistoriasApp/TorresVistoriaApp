import type { FastifyPluginAsync } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { tenantScopeOf } from "../../auth/tenant-scope.ts";
import { DASHBOARD_BRAND_TOP_LIMIT, DASHBOARD_SCOPES, DASHBOARD_YEAR_LIMITS, parseMonthlyQuery } from "./dashboard-input.ts";
import type { DashboardService } from "./dashboard-service.ts";

/**
 * P1.7.1 — indicadores operacionais do Dashboard (só leitura, sem receita):
 * - GET /dashboard/summary: totais por status (DRAFT, COMPLETED, ARCHIVED) das vistorias não excluídas;
 * - GET /dashboard/monthly?year=AAAA: 12 meses do ano, por `inspection_date` (sem data fica fora);
 * - GET /dashboard/brands: top 10 marcas normalizadas de todas as datas, `others`, `unknown` e `total`.
 *
 * - Política: `requirePrincipal` de TENANT_MEMBER (SUPER_ADMIN e INSPECTOR). PLATFORM_ADMIN não tem empresa (403).
 * - Escopo: empresa e responsável SÓ por `tenantScopeOf(request)` + `responsibleScopeOf` no repositório.
 *   SUPER_ADMIN → `scope: "TENANT"` (empresa); INSPECTOR → `scope: "OWN"` (vistorias em que é o responsável).
 * - Querystring: nenhum nome além dos listados (`propertyNames`/`maxProperties` → 400, nunca descartado em
 *   silêncio); `tenantId`, `accountId`, `responsibleId` e afins são recusados antes de abrir transação.
 * - GET não exige `X-Torres-Session` (só escritas de negócio exigem). Resposta `Cache-Control: no-store`.
 */

export const DASHBOARD_SUMMARY_URL = "/api/v1/vistoria/dashboard/summary";
export const DASHBOARD_MONTHLY_URL = "/api/v1/vistoria/dashboard/monthly";
export const DASHBOARD_BRANDS_URL = "/api/v1/vistoria/dashboard/brands";

export interface DashboardRouteOptions {
  /** `null` sem banco: 503. */
  service: DashboardService | null;
}

const MEMBER_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } as const;

/**
 * Sem parâmetros. `maxProperties: 0` recusa qualquer nome com 400; `additionalProperties: false` fica como declaração
 * do contrato (o `removeAdditional` do Fastify só age depois de `maxProperties`, que já recusou).
 */
const emptyQuerySchema = { type: "object", maxProperties: 0, additionalProperties: false } as const;

/** Só `year`, como texto de 4 dígitos (sem a coerção numérica do ajv); faixa 2000–2100 no Zod. */
const monthlyQuerySchema = {
  type: "object",
  required: ["year"],
  propertyNames: { enum: ["year"] },
  additionalProperties: false,
  properties: { year: { type: "string", pattern: "^[0-9]{4}$" } },
} as const;

const count = { type: "integer", minimum: 0 } as const;
const scopeSchema = { type: "string", enum: [...DASHBOARD_SCOPES] } as const;

const summaryResponseSchema = {
  type: "object",
  required: ["scope", "inspections"],
  additionalProperties: false,
  properties: {
    scope: scopeSchema,
    inspections: {
      type: "object",
      required: ["total", "draft", "completed", "archived"],
      additionalProperties: false,
      properties: { total: count, draft: count, completed: count, archived: count },
    },
  },
} as const;

const monthlyResponseSchema = {
  type: "object",
  required: ["scope", "year", "months"],
  additionalProperties: false,
  properties: {
    scope: scopeSchema,
    year: { type: "integer", minimum: DASHBOARD_YEAR_LIMITS.min, maximum: DASHBOARD_YEAR_LIMITS.max },
    months: {
      type: "array",
      minItems: 12,
      maxItems: 12,
      items: {
        type: "object",
        required: ["month", "inspections"],
        additionalProperties: false,
        properties: { month: { type: "string", pattern: "^[0-9]{4}-(0[1-9]|1[0-2])$" }, inspections: count },
      },
    },
  },
} as const;

const brandsResponseSchema = {
  type: "object",
  required: ["scope", "items", "others", "unknown", "total"],
  additionalProperties: false,
  properties: {
    scope: scopeSchema,
    items: {
      type: "array",
      maxItems: DASHBOARD_BRAND_TOP_LIMIT,
      items: {
        type: "object",
        required: ["brand", "count"],
        additionalProperties: false,
        properties: { brand: { type: "string", minLength: 1, maxLength: 100 }, count: { type: "integer", minimum: 1 } },
      },
    },
    others: count,
    unknown: count,
    total: count,
  },
} as const;

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };

const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");

export const dashboardRoutes: FastifyPluginAsync<DashboardRouteOptions> = async (app, options) => {
  app.get(
    DASHBOARD_SUMMARY_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Totais de vistorias por status no escopo da sessão",
        querystring: emptyQuerySchema,
        response: { 200: summaryResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.summary(scope);
    },
  );

  app.get(
    DASHBOARD_MONTHLY_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Vistorias por mês (inspection_date) do ano informado, no escopo da sessão",
        querystring: monthlyQuerySchema,
        response: { 200: monthlyResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const scope = tenantScopeOf(request);
      const { year } = parseMonthlyQuery(request.query);
      if (!options.service) throw unavailable();
      return options.service.monthly(scope, year);
    },
  );

  app.get(
    DASHBOARD_BRANDS_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Vistorias por marca (top 10, demais e desconhecidas) no escopo da sessão",
        querystring: emptyQuerySchema,
        response: { 200: brandsResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.brands(scope);
    },
  );
};
