import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { tenantScopeOf } from "../../auth/tenant-scope.ts";
import { INSPECTION_TYPE_FIELDS, INSPECTION_TYPE_NAME_MAX, parseCreateInspectionType, parseUpdateInspectionType } from "./inspection-type-input.ts";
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
 *
 * P1.7.5 — cadastro e edição, SÓ SUPER_ADMIN (INSPECTOR e PLATFORM_ADMIN → 403 pela política, antes de qualquer
 * consulta):
 * - `POST /api/v1/vistoria/inspection-types` com `{ name, price }` → 201 com o tipo (ativo, ordem 0). Não é
 *   idempotente, mas o nome é único na empresa: repetir recebe 409.
 * - `PATCH /api/v1/vistoria/inspection-types/:id` com `name` e/ou `price` → 200 com o tipo. Só tipo ATIVO da
 *   empresa da sessão; inexistente, de outra empresa ou inativo → 404, sem distinguir.
 * - Corpo: só `name` e `price`, ambos TEXTO (`propertyNames` e checagem do tipo JSON original antes da coerção do
 *   ajv → 400). Empresa, ativo/inativo e ordem nunca são entrada. Regras finas no Zod (inspection-type-input.ts).
 * - 409 `INSPECTION_TYPE_NAME_TAKEN`: nome já usado na empresa, sem diferenciar maiúsculas (índice único do banco).
 * - Sem exclusão nem desativação nesta etapa. Sem controle de versão: a tabela não tem versão e a última gravação
 *   vale (docs/backend-business-data.md).
 */

export const INSPECTION_TYPES_URL = "/api/v1/vistoria/inspection-types";
export const INSPECTION_TYPE_URL = "/api/v1/vistoria/inspection-types/:id";

export interface InspectionTypeRouteOptions {
  /** `null` sem banco: 503. */
  service: InspectionTypeService | null;
}

const MEMBER_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } as const;
/** Cadastro e edição do catálogo (P1.7.5): só o administrador da empresa. */
const ADMIN_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } } as const;

/** Estrutura da entrada (os limites finos e a normalização ficam no Zod). */
const writeBodyProperties = {
  name: { type: "string", maxLength: INSPECTION_TYPE_NAME_MAX * 2 },
  price: { type: "string", maxLength: 16 },
} as const;

const createBodySchema = {
  type: "object",
  required: [...INSPECTION_TYPE_FIELDS],
  propertyNames: { enum: [...INSPECTION_TYPE_FIELDS] },
  properties: writeBodyProperties,
} as const;

const updateBodySchema = {
  type: "object",
  minProperties: 1,
  propertyNames: { enum: [...INSPECTION_TYPE_FIELDS] },
  properties: writeBodyProperties,
} as const;

const paramsSchema = {
  type: "object",
  required: ["id"],
  propertyNames: { enum: ["id"] },
  properties: { id: { type: "string", format: "uuid" } },
} as const;

/**
 * `preValidation` (antes do ajv, que converteria `350` em `"350"`): todo campo conhecido precisa ser TEXTO JSON. Nome
 * desconhecido fica para `propertyNames`. A mensagem nunca repete o valor recebido.
 */
function rejectNonStringFields(request: FastifyRequest): Promise<void> {
  const body: unknown = request.body;
  if (body === null || typeof body !== "object" || Array.isArray(body)) return Promise.resolve();
  const issues = Object.entries(body)
    .filter(([name, value]) => Object.hasOwn(writeBodyProperties, name) && typeof value !== "string")
    .map(([name]) => ({ location: "body" as const, path: `/${name}`, rule: "type" as const, message: "deve ser do tipo string" }));
  if (issues.length > 0) return Promise.reject(new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.", issues));
  return Promise.resolve();
}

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

  app.post(
    INSPECTION_TYPES_URL,
    {
      config: { auth: ADMIN_POLICY },
      preValidation: rejectNonStringFields,
      schema: {
        tags: ["vistoria"],
        summary: "Cadastra um tipo de vistoria ativo na empresa da sessão (somente SUPER_ADMIN)",
        body: createBodySchema,
        response: { 201: inspectionTypeSchema, 409: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      const created = await options.service.create(scope, parseCreateInspectionType(request.body));
      return reply.code(201).send(created);
    },
  );

  app.patch<{ Params: { id: string } }>(
    INSPECTION_TYPE_URL,
    {
      config: { auth: ADMIN_POLICY },
      preValidation: rejectNonStringFields,
      schema: {
        tags: ["vistoria"],
        summary: "Altera nome e/ou preço de um tipo de vistoria ativo da empresa da sessão (somente SUPER_ADMIN)",
        params: paramsSchema,
        body: updateBodySchema,
        response: { 200: inspectionTypeSchema, 404: errorResponseRef, 409: errorResponseRef, ...errorResponses },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.update(scope, request.params.id, parseUpdateInspectionType(request.body));
    },
  );
};
