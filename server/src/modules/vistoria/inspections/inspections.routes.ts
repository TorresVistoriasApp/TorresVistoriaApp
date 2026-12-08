import type { FastifyPluginAsync } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { tenantScopeOf } from "../../auth/tenant-scope.ts";
import {
  CREATE_FIELDS,
  INSPECTION_LIST_SORTS,
  INSPECTION_PAGE_LIMITS,
  INSPECTION_SITUATIONS,
  INSPECTION_STATUSES,
  parseCreateInspection,
  parseListInspections,
} from "./inspection-input.ts";
import type { InspectionService } from "./inspection-service.ts";

/**
 * P1.4.4.3 — vistorias: criação de rascunho, consulta por id e listagem.
 *
 * - Política: `requirePrincipal` de TENANT_MEMBER (SUPER_ADMIN e INSPECTOR).
 *   PLATFORM_ADMIN não tem empresa (403).
 * - Empresa, responsável e criador: só `tenantScopeOf(request)`. Nenhum desses
 *   nomes (nem `status`) é aceito na entrada: o schema JSON recusa qualquer
 *   nome fora da lista (`propertyNames` → 400, em vez de descartar em silêncio).
 * - Regras da entrada (normalização, datas, faixas): Zod em inspection-input.ts.
 * - Escopo: INSPECTOR só vê as vistorias em que é o responsável; o que estiver
 *   fora do escopo (outra empresa, outro responsável, excluída) responde 404.
 */

export const INSPECTIONS_URL = "/api/v1/vistoria/inspections";
export const INSPECTION_URL = "/api/v1/vistoria/inspections/:id";

export interface InspectionRouteOptions {
  /** `null` sem banco: 503. */
  service: InspectionService | null;
}

const MEMBER_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } as const;

const nullableString = (maxLength: number) => ({ type: ["string", "null"], maxLength }) as const;
const nullableInteger = { type: ["integer", "null"] } as const;
const uuid = { type: "string", format: "uuid" } as const;
const nullableUuid = { type: ["string", "null"], format: "uuid" } as const;

/** Estrutura da entrada (os limites finos e a normalização ficam no Zod). */
const createBodySchema = {
  type: "object",
  propertyNames: { enum: [...CREATE_FIELDS] },
  properties: {
    inspectionTypeId: nullableUuid,
    inspectionDate: nullableString(10),
    inspectionTime: nullableString(8),
    location: nullableString(400),
    clientName: nullableString(300),
    clientDocument: nullableString(40),
    clientPhone: nullableString(40),
    clientEmail: nullableString(320),
    plate: nullableString(20),
    chassis: nullableString(30),
    renavam: nullableString(20),
    brand: nullableString(150),
    model: nullableString(150),
    version: nullableString(150),
    color: nullableString(80),
    fuel: nullableString(80),
    manufactureYear: nullableInteger,
    modelYear: nullableInteger,
    mileage: nullableInteger,
    situation: { type: ["string", "null"], enum: [...INSPECTION_SITUATIONS, null] },
  },
} as const;

const paramsSchema = {
  type: "object",
  required: ["id"],
  propertyNames: { enum: ["id"] },
  properties: { id: uuid },
} as const;

const listQuerySchema = {
  type: "object",
  propertyNames: { enum: ["limit", "offset", "sort", "status", "plate", "plateMatch", "clientName", "inspectionTypeId"] },
  properties: {
    limit: { type: "integer", minimum: 1, maximum: INSPECTION_PAGE_LIMITS.maxLimit },
    offset: { type: "integer", minimum: 0, maximum: INSPECTION_PAGE_LIMITS.maxOffset },
    sort: { type: "string", enum: [...INSPECTION_LIST_SORTS] },
    status: { type: "string", enum: [...INSPECTION_STATUSES] },
    plate: { type: "string", maxLength: 20 },
    plateMatch: { type: "string", enum: ["prefix", "exact"] },
    clientName: { type: "string", maxLength: 200 },
    inspectionTypeId: uuid,
  },
} as const;

const s = (type: "string" | "integer") => ({ type: [type, "null"] }) as const;

const inspectionSchema = {
  type: "object",
  required: [
    "id", "number", "status", "inspectionTypeId", "responsibleAccountId", "createdByAccountId",
    "inspectionDate", "inspectionTime", "location", "clientName", "clientDocument", "clientPhone", "clientEmail",
    "plate", "chassis", "renavam", "brand", "model", "version", "color", "fuel",
    "manufactureYear", "modelYear", "mileage", "situation", "rowVersion", "createdAt", "updatedAt",
  ],
  additionalProperties: false,
  properties: {
    id: uuid,
    number: { type: "integer", minimum: 1 },
    status: { type: "string", enum: [...INSPECTION_STATUSES] },
    inspectionTypeId: nullableUuid,
    responsibleAccountId: uuid,
    createdByAccountId: uuid,
    inspectionDate: s("string"),
    inspectionTime: s("string"),
    location: s("string"),
    clientName: s("string"),
    clientDocument: s("string"),
    clientPhone: s("string"),
    clientEmail: s("string"),
    plate: s("string"),
    chassis: s("string"),
    renavam: s("string"),
    brand: s("string"),
    model: s("string"),
    version: s("string"),
    color: s("string"),
    fuel: s("string"),
    manufactureYear: s("integer"),
    modelYear: s("integer"),
    mileage: s("integer"),
    situation: s("string"),
    rowVersion: { type: "integer", minimum: 1 },
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
  },
} as const;

const summarySchema = {
  type: "object",
  required: [
    "id", "number", "status", "inspectionTypeId", "responsibleAccountId", "inspectionDate",
    "clientName", "plate", "brand", "model", "situation", "createdAt", "updatedAt",
  ],
  additionalProperties: false,
  properties: {
    id: uuid,
    number: { type: "integer", minimum: 1 },
    status: { type: "string", enum: [...INSPECTION_STATUSES] },
    inspectionTypeId: nullableUuid,
    responsibleAccountId: uuid,
    inspectionDate: s("string"),
    clientName: s("string"),
    plate: s("string"),
    brand: s("string"),
    model: s("string"),
    situation: s("string"),
    createdAt: { type: "string", format: "date-time" },
    updatedAt: { type: "string", format: "date-time" },
  },
} as const;

const listResponseSchema = {
  type: "object",
  required: ["items", "page"],
  additionalProperties: false,
  properties: {
    items: { type: "array", items: summarySchema },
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

export const inspectionRoutes: FastifyPluginAsync<InspectionRouteOptions> = async (app, options) => {
  app.post(
    INSPECTIONS_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Cria uma vistoria em rascunho (responsável = conta da sessão)",
        body: createBodySchema,
        response: { 201: inspectionSchema, 422: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      const created = await options.service.createDraft(scope, parseCreateInspection(request.body));
      return reply.code(201).send(created);
    },
  );

  app.get<{ Params: { id: string } }>(
    INSPECTION_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Detalhe de uma vistoria no escopo da sessão",
        params: paramsSchema,
        response: { 200: inspectionSchema, 404: errorResponseRef, ...errorResponses },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.getById(scope, request.params.id);
    },
  );

  app.get(
    INSPECTIONS_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Lista as vistorias no escopo da sessão (paginada, com filtros)",
        querystring: listQuerySchema,
        response: { 200: listResponseSchema, ...errorResponses },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.list(scope, parseListInspections(request.query));
    },
  );
};
