import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { tenantScopeOf } from "../../auth/tenant-scope.ts";
import { PHOTO_MAX_BASE64_LENGTH, PHOTO_MIME_TYPES, parsePhotoUpload } from "./photo-input.ts";
import type { PhotoService } from "./photo-service.ts";

/**
 * P1.6.7 — fotos da vistoria.
 *
 * - GET /inspections/:id/photos: metadados das fotos armazenadas (sem chave do objeto) e se a vistoria aceita
 *   fotos (só rascunho). Qualquer status da vistoria, no escopo da sessão.
 * - POST /inspections/:id/photos: envia UMA foto (`{ category, mimeType, data }`, base64). Só rascunho; categoria
 *   do catálogo oficial com vaga; conteúdo conferido. 201 com os metadados.
 * - GET /inspections/:id/photos/:photoId/content: o arquivo, pela API (o navegador nunca recebe URL nem
 *   credencial do armazenamento), com `Cache-Control: private, no-store`.
 * - DELETE /inspections/:id/photos/:photoId: exclusão lógica e remoção do arquivo. Só rascunho. 204.
 *
 * Mesma política das vistorias e do checklist: TENANT_MEMBER (SUPER_ADMIN e INSPECTOR); INSPECTOR só nas vistorias
 * em que é o responsável. Empresa e conta só pelo TenantScope; o corpo recusa qualquer outro nome (`propertyNames`
 * → 400). Fora do escopo, excluída ou inexistente: 404, sem distinguir; foto de outra vistoria ou empresa: 404.
 * Sem armazenamento configurado (ou sem banco): 503.
 */

export const INSPECTION_PHOTOS_URL = "/api/v1/vistoria/inspections/:id/photos";
export const INSPECTION_PHOTO_URL = "/api/v1/vistoria/inspections/:id/photos/:photoId";
export const INSPECTION_PHOTO_CONTENT_URL = "/api/v1/vistoria/inspections/:id/photos/:photoId/content";

/** Corpo JSON do envio: base64 de até 2 MiB + campos curtos. */
export const PHOTO_UPLOAD_BODY_LIMIT = PHOTO_MAX_BASE64_LENGTH + 16 * 1024;

export interface PhotoRouteOptions {
  /** `null` sem banco ou sem armazenamento configurado: 503. */
  service: PhotoService | null;
}

const MEMBER_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } as const;
const uuid = { type: "string", format: "uuid" } as const;

const inspectionParams = {
  type: "object",
  required: ["id"],
  propertyNames: { enum: ["id"] },
  properties: { id: uuid },
} as const;
const photoParams = {
  type: "object",
  required: ["id", "photoId"],
  propertyNames: { enum: ["id", "photoId"] },
  properties: { id: uuid, photoId: uuid },
} as const;

const uploadBodyProperties = {
  category: { type: "string", minLength: 1, maxLength: 40 },
  mimeType: { type: "string", enum: [...PHOTO_MIME_TYPES] },
  data: { type: "string", minLength: 1, maxLength: PHOTO_MAX_BASE64_LENGTH },
} as const;
const uploadBodySchema = {
  type: "object",
  required: ["category", "mimeType", "data"],
  propertyNames: { enum: Object.keys(uploadBodyProperties) },
  properties: uploadBodyProperties,
} as const;
const emptyBodySchema = { type: "object", maxProperties: 0 } as const;

/** Tipo JSON ORIGINAL de cada campo, antes da coerção do ajv (mesma regra das demais escritas). */
function rejectCoercibleBodyTypes(request: FastifyRequest): Promise<void> {
  const body: unknown = request.body;
  if (body === null || typeof body !== "object" || Array.isArray(body)) return Promise.resolve();
  const issues = Object.entries(body)
    .filter(([name, value]) => Object.hasOwn(uploadBodyProperties, name) && typeof value !== "string")
    .map(([name]) => ({ location: "body" as const, path: `/${name}`, rule: "type", message: "deve ser do tipo string" }));
  return issues.length > 0 ? Promise.reject(new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.", issues)) : Promise.resolve();
}

const photoSchema = {
  type: "object",
  required: ["id", "category", "mimeType", "sizeBytes", "width", "height", "sha256", "createdByAccountId", "createdAt"],
  additionalProperties: false,
  properties: {
    id: uuid,
    category: { type: "string" },
    mimeType: { type: "string", enum: [...PHOTO_MIME_TYPES] },
    sizeBytes: { type: "integer", minimum: 1 },
    width: { type: "integer", minimum: 1 },
    height: { type: "integer", minimum: 1 },
    sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
    createdByAccountId: uuid,
    createdAt: { type: "string", format: "date-time" },
  },
} as const;
const listSchema = {
  type: "object",
  required: ["inspectionId", "editable", "maxPhotos", "photos"],
  additionalProperties: false,
  properties: { inspectionId: uuid, editable: { type: "boolean" }, maxPhotos: { type: "integer", minimum: 1 }, photos: { type: "array", items: photoSchema } },
} as const;

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 404: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };
const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");

export const photoRoutes: FastifyPluginAsync<PhotoRouteOptions> = async (app, options) => {
  app.get<{ Params: { id: string } }>(
    INSPECTION_PHOTOS_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Fotos da vistoria: metadados das armazenadas (sem acesso direto ao armazenamento)",
        params: inspectionParams,
        response: { 200: listSchema, ...errorResponses },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.list(scope, request.params.id);
    },
  );

  app.post<{ Params: { id: string } }>(
    INSPECTION_PHOTOS_URL,
    {
      config: { auth: MEMBER_POLICY },
      bodyLimit: PHOTO_UPLOAD_BODY_LIMIT,
      preValidation: rejectCoercibleBodyTypes,
      schema: {
        tags: ["vistoria"],
        summary: "Envia uma foto da vistoria (só rascunho; categoria do catálogo oficial; conteúdo conferido)",
        params: inspectionParams,
        body: uploadBodySchema,
        response: { 201: photoSchema, 409: errorResponseRef, 413: errorResponseRef, 422: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      const photo = await options.service.upload(scope, request.params.id, parsePhotoUpload(request.body));
      return reply.code(201).send(photo);
    },
  );

  app.get<{ Params: { id: string; photoId: string } }>(
    INSPECTION_PHOTO_CONTENT_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Arquivo da foto, entregue pela API depois da autorização (privado, sem cache compartilhado)",
        params: photoParams,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      const { photo, bytes } = await options.service.content(scope, request.params.id, request.params.photoId);
      return reply
        .header("content-type", photo.mimeType)
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", "inline")
        .send(bytes);
    },
  );

  app.delete<{ Params: { id: string; photoId: string } }>(
    INSPECTION_PHOTO_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Exclui uma foto da vistoria (só rascunho; exclusão lógica e remoção do arquivo)",
        params: photoParams,
        body: emptyBodySchema,
        response: { 204: { type: "null", description: "Foto excluída." }, 409: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      await options.service.remove(scope, request.params.id, request.params.photoId);
      return reply.code(204).send();
    },
  );
};
