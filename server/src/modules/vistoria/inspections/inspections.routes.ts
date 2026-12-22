import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { requireRecentMfa } from "../../auth/auth-plugin.ts";
import { tenantScopeOf } from "../../auth/tenant-scope.ts";
import {
  CREATE_FIELDS,
  INSPECTION_LIST_SORTS,
  INSPECTION_PAGE_LIMITS,
  INSPECTION_SITUATIONS,
  INSPECTION_STATUSES,
  parseCreateInspection,
  parseListInspections,
  parseRowVersionBody,
  parseRowVersionQuery,
  parseUpdateInspection,
  ROW_VERSION_LIMITS,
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
 *
 * P1.4.4.4 (etapa 2) — edição e ciclo de vida, com concorrência otimista por `rowVersion`:
 * - PATCH /:id (SUPER_ADMIN, INSPECTOR no seu escopo): campos de conteúdo + `rowVersion`;
 * - POST /:id/archive e /:id/unarchive (idem): corpo só `{ rowVersion }` — o destino do
 *   desarquivamento é o status guardado pelo banco, nunca um valor do cliente;
 * - DELETE /:id?rowVersion=n: exclusão LÓGICA, somente SUPER_ADMIN (INSPECTOR → 403), nível N4
 *   (P1.5.2.5.3): elevação MFA recente da sessão (`recentMfa: true`), reconferida na transação.
 * - 404 fora do escopo ou excluída; 409 versão desatualizada ou estado incompatível.
 */

export const INSPECTIONS_URL = "/api/v1/vistoria/inspections";
export const INSPECTION_URL = "/api/v1/vistoria/inspections/:id";
export const INSPECTION_ARCHIVE_URL = "/api/v1/vistoria/inspections/:id/archive";
export const INSPECTION_UNARCHIVE_URL = "/api/v1/vistoria/inspections/:id/unarchive";

export interface InspectionRouteOptions {
  /** `null` sem banco: 503. */
  service: InspectionService | null;
}

const MEMBER_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } as const;
/**
 * Exclusão lógica: só SUPER_ADMIN (INSPECTOR → 403 pela política, antes de qualquer consulta) e N4
 * (P1.5.2.5.3): sem elevação MFA recente → 403 MFA_ELEVATION_REQUIRED. Única rota N4 nesta etapa.
 */
const ADMIN_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] }, recentMfa: true } as const;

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

const rowVersionSchema = { type: "integer", minimum: ROW_VERSION_LIMITS.min, maximum: ROW_VERSION_LIMITS.max } as const;

/** PATCH: os mesmos 20 campos da criação + `rowVersion` obrigatório; qualquer outro nome → 400. */
const updateBodySchema = {
  type: "object",
  required: ["rowVersion"],
  propertyNames: { enum: [...CREATE_FIELDS, "rowVersion"] },
  properties: { ...createBodySchema.properties, rowVersion: rowVersionSchema },
} as const;

/** Arquivar/desarquivar: só a versão esperada. */
const rowVersionBodySchema = {
  type: "object",
  required: ["rowVersion"],
  propertyNames: { enum: ["rowVersion"] },
  properties: { rowVersion: rowVersionSchema },
} as const;

/** Exclusão: versão esperada na querystring. */
const rowVersionQuerySchema = {
  type: "object",
  required: ["rowVersion"],
  propertyNames: { enum: ["rowVersion"] },
  properties: { rowVersion: rowVersionSchema },
} as const;

/**
 * Exclusão: corpo exatamente `{}`. O CSRF exige `Content-Type: application/json` em TODO método
 * mutável (DELETE incluído) e o Fastify recusa JSON vazio; por isso o contrato é `{}` (como no
 * logout). `maxProperties: 0` SEM `additionalProperties: false`: o `removeAdditional` padrão do
 * Fastify só descarta nomes quando há `additionalProperties: false`, então aqui qualquer campo é
 * recusado com 400 (`rule: "maxProperties"`), nunca descartado em silêncio.
 */
const emptyBodySchema = { type: "object", maxProperties: 0 } as const;

type JsonPropertySchemas = Readonly<Record<string, { readonly type: string | readonly string[] }>>;

/** O valor CRU do JSON corresponde a algum dos tipos declarados? (`integer` só confere que é número JSON.) */
function rawJsonTypeMatches(value: unknown, types: readonly string[]): boolean {
  return types.some((type) => {
    if (type === "null") return value === null;
    if (type === "string") return typeof value === "string";
    if (type === "integer" || type === "number") return typeof value === "number";
    return false;
  });
}

/**
 * `preValidation` (roda ANTES do ajv do Fastify, que usa `coerceTypes: 'array'` e converteria, por
 * exemplo, `true`/`"2"`/`[2]` em `2` e `123` em `"123"`): confere o tipo JSON ORIGINAL de cada campo
 * presente contra o `type` declarado no próprio schema da rota → 400 se incompatível. Só o TIPO:
 * formato, limites, enumerações, nomes desconhecidos (`propertyNames`) e regras de negócio continuam
 * com o ajv e o Zod. Campo ausente continua permitido. Mensagens nunca repetem o valor recebido.
 */
function rejectCoercibleBodyTypes(properties: JsonPropertySchemas) {
  return async (request: FastifyRequest): Promise<void> => {
    const body: unknown = request.body;
    if (body === null || typeof body !== "object" || Array.isArray(body)) return; // o ajv recusa (type: object)
    const issues: { location: "body"; path: string; rule: "type"; message: string }[] = [];
    for (const [name, value] of Object.entries(body)) {
      if (!Object.hasOwn(properties, name)) continue; // nome desconhecido: `propertyNames` → 400
      const declared = properties[name]!.type;
      const types = typeof declared === "string" ? [declared] : declared;
      if (!rawJsonTypeMatches(value, types)) {
        issues.push({ location: "body", path: `/${name}`, rule: "type", message: `deve ser do tipo ${types.join(" ou ")}` });
      }
    }
    if (issues.length > 0) throw new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.", issues);
  };
}

const listQuerySchema = {
  type: "object",
  propertyNames: { enum: ["limit", "offset", "sort", "status", "plate", "plateMatch", "clientName", "inspectionTypeId", "dateFrom", "dateTo", "q"] },
  properties: {
    limit: { type: "integer", minimum: 1, maximum: INSPECTION_PAGE_LIMITS.maxLimit },
    offset: { type: "integer", minimum: 0, maximum: INSPECTION_PAGE_LIMITS.maxOffset },
    sort: { type: "string", enum: [...INSPECTION_LIST_SORTS] },
    status: { type: "string", enum: [...INSPECTION_STATUSES] },
    plate: { type: "string", maxLength: 20 },
    plateMatch: { type: "string", enum: ["prefix", "exact"] },
    clientName: { type: "string", maxLength: 200 },
    inspectionTypeId: uuid,
    // P1.6.6.1: limites estruturais; formato, datas reais, intervalo e tamanho aparado ficam no Zod.
    dateFrom: { type: "string", maxLength: 10 },
    dateTo: { type: "string", maxLength: 10 },
    q: { type: "string", maxLength: 200 },
  },
} as const;

const s = (type: "string" | "integer") => ({ type: [type, "null"] }) as const;

/** Vistoria como a API devolve (também na resposta da conclusão, P1.6.10). */
export const inspectionSchema = {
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
        summary: "Lista as vistorias no escopo da sessão (paginada, com filtros; sem `status`, exclui as arquivadas)",
        description:
          "Sem o filtro `status`, a listagem e o total excluem as vistorias ARCHIVED; `status=ARCHIVED` lista só as arquivadas. " +
          "Vistorias excluídas nunca aparecem. INSPECTOR vê apenas as vistorias em que é o responsável.",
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

  // -------------------------------------------------------------------------
  // P1.4.4.4 (etapa 2): edição e ciclo de vida
  // -------------------------------------------------------------------------
  const writeErrors = { 404: errorResponseRef, 409: errorResponseRef, ...errorResponses };

  app.patch<{ Params: { id: string } }>(
    INSPECTION_URL,
    {
      config: { auth: MEMBER_POLICY },
      preValidation: rejectCoercibleBodyTypes(updateBodySchema.properties),
      schema: {
        tags: ["vistoria"],
        summary: "Edita campos de um rascunho (concorrência otimista por rowVersion)",
        params: paramsSchema,
        body: updateBodySchema,
        response: { 200: inspectionSchema, 422: errorResponseRef, ...writeErrors },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.update(scope, request.params.id, parseUpdateInspection(request.body));
    },
  );

  app.post<{ Params: { id: string } }>(
    INSPECTION_ARCHIVE_URL,
    {
      config: { auth: MEMBER_POLICY },
      preValidation: rejectCoercibleBodyTypes(rowVersionBodySchema.properties),
      schema: {
        tags: ["vistoria"],
        summary: "Arquiva um rascunho (o status anterior é guardado pelo banco)",
        params: paramsSchema,
        body: rowVersionBodySchema,
        response: { 200: inspectionSchema, ...writeErrors },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.archive(scope, request.params.id, parseRowVersionBody(request.body));
    },
  );

  app.post<{ Params: { id: string } }>(
    INSPECTION_UNARCHIVE_URL,
    {
      config: { auth: MEMBER_POLICY },
      preValidation: rejectCoercibleBodyTypes(rowVersionBodySchema.properties),
      schema: {
        tags: ["vistoria"],
        summary: "Desarquiva, restaurando exatamente o status anterior ao arquivamento",
        params: paramsSchema,
        body: rowVersionBodySchema,
        response: { 200: inspectionSchema, ...writeErrors },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.unarchive(scope, request.params.id, parseRowVersionBody(request.body));
    },
  );

  app.delete<{ Params: { id: string } }>(
    INSPECTION_URL,
    {
      config: { auth: ADMIN_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Exclusão lógica (somente SUPER_ADMIN; nunca exclusão física)",
        params: paramsSchema,
        querystring: rowVersionQuerySchema,
        body: emptyBodySchema,
        response: { 204: { type: "null", description: "Vistoria excluída logicamente." }, ...writeErrors },
      },
    },
    async (request, reply) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      await options.service.remove(scope, request.params.id, parseRowVersionQuery(request.query), requireRecentMfa(request));
      return reply.code(204).send();
    },
  );
};
