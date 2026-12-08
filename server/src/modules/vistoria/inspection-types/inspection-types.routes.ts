import type { FastifyPluginAsync } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { tenantScopeOf } from "../../auth/tenant-scope.ts";
import {
  INSPECTION_TYPE_PAGE_LIMITS,
  INSPECTION_TYPE_SORTS,
  type InspectionTypePageRequest,
} from "./inspection-type-repository.ts";
import type { InspectionTypeService } from "./inspection-type-service.ts";

/**
 * P1.4.4.2 — `GET /api/v1/vistoria/inspection-types`: catálogo de tipos de
 * vistoria ATIVOS da empresa da sessão.
 *
 * - Política: `requirePrincipal` de `TENANT_MEMBER` com os papéis da empresa
 *   (`SUPER_ADMIN` e `INSPECTOR`: ambos escolhem o tipo ao criar a vistoria).
 *   PLATFORM_ADMIN não tem empresa e não acessa (403).
 * - Empresa: só `tenantScopeOf(request)`. Nenhuma entrada do cliente a define;
 *   a query aceita SOMENTE `limit`, `offset` e `sort` (`propertyNames`: outro
 *   nome, inclusive `tenantId`, é recusado com 400 em vez de descartado).
 * - Dados: `withTenantTransaction` (contexto `app.tenant_id` para a RLS) +
 *   filtro explícito no repositório.
 */

export const INSPECTION_TYPES_URL = "/api/v1/vistoria/inspection-types";

export interface InspectionTypeRouteOptions {
  /** `null` sem banco: 503. */
  service: InspectionTypeService | null;
}

const MEMBER_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } as const;

const querySchema = {
  type: "object",
  // Com o `removeAdditional` padrão do Fastify, nomes extras seriam descartados em silêncio; aqui são recusados.
  propertyNames: { enum: ["limit", "offset", "sort"] },
  properties: {
    limit: { type: "integer", minimum: 1, maximum: INSPECTION_TYPE_PAGE_LIMITS.maxLimit, default: INSPECTION_TYPE_PAGE_LIMITS.defaultLimit },
    offset: { type: "integer", minimum: 0, maximum: INSPECTION_TYPE_PAGE_LIMITS.maxOffset, default: 0 },
    sort: { type: "string", enum: [...INSPECTION_TYPE_SORTS], default: "sortOrder" },
  },
} as const;

const inspectionTypeSchema = {
  type: "object",
  required: ["id", "name", "price", "sortOrder"],
  additionalProperties: false,
  properties: {
    id: { type: "string", format: "uuid" },
    name: { type: "string", minLength: 1, maxLength: 120 },
    price: { type: "string", pattern: "^\\d{1,10}\\.\\d{2}$" },
    sortOrder: { type: "integer", minimum: 0 },
  },
} as const;

const listResponseSchema = {
  type: "object",
  required: ["items", "page"],
  additionalProperties: false,
  properties: {
    items: { type: "array", items: inspectionTypeSchema },
    page: {
      type: "object",
      required: ["limit", "offset", "total"],
      additionalProperties: false,
      properties: {
        limit: { type: "integer", minimum: 1 },
        offset: { type: "integer", minimum: 0 },
        total: { type: "integer", minimum: 0 },
      },
    },
  },
} as const;

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };

const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");

export const inspectionTypeRoutes: FastifyPluginAsync<InspectionTypeRouteOptions> = async (app, options) => {
  app.get<{ Querystring: InspectionTypePageRequest }>(
    INSPECTION_TYPES_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Lista os tipos de vistoria ativos da empresa da sessão",
        querystring: querySchema,
        response: { 200: listResponseSchema, ...errorResponses },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      const { limit, offset, sort } = request.query;
      return options.service.listActive(scope, { limit, offset, sort });
    },
  );
};
