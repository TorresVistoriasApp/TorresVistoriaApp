import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { tenantScopeOf } from "../../auth/tenant-scope.ts";
import { inspectionSchema } from "../inspections/inspections.routes.ts";
import { ASSESSMENT_ROW_VERSION_LIMITS, INSPECTION_OPINIONS, parseCompleteInspection, parseSaveAssessment, TECHNICAL_NOTES_LIMITS } from "./assessment-input.ts";
import type { LaudoService } from "./laudo-service.ts";

/**
 * P1.6.10 — laudo e conclusão da vistoria.
 *
 * - GET  /inspections/:id/laudo: avaliação técnica, laudo emitido (se houver) e, no rascunho, o que falta para
 *   concluir. Qualquer status.
 * - PUT  /inspections/:id/assessment: grava parecer e observações técnicas (`{ opinion, technicalNotes, rowVersion }`).
 *   Só rascunho; versão própria (409 sem sobrescrever).
 * - POST /inspections/:id/complete: conclui o rascunho na versão informada (`{ rowVersion }`) e emite o laudo, tudo
 *   ou nada. 200 com a vistoria concluída e o laudo; 422 INSPECTION_INCOMPLETE com o que falta.
 * - GET  /inspections/:id/laudo/content: o PDF do laudo GRAVADO, conferido contra o registro (download privado).
 *
 * Mesma política das vistorias: TENANT_MEMBER (SUPER_ADMIN e INSPECTOR); INSPECTOR só nas vistorias em que é o
 * responsável. Empresa e conta só pelo TenantScope; o corpo recusa qualquer outro nome (400). Fora do escopo,
 * excluída ou inexistente: 404, sem distinguir. Escritas com as proteções de sempre (CSRF e sessão esperada).
 */

export const INSPECTION_LAUDO_URL = "/api/v1/vistoria/inspections/:id/laudo";
export const INSPECTION_LAUDO_CONTENT_URL = "/api/v1/vistoria/inspections/:id/laudo/content";
export const INSPECTION_ASSESSMENT_URL = "/api/v1/vistoria/inspections/:id/assessment";
export const INSPECTION_COMPLETE_URL = "/api/v1/vistoria/inspections/:id/complete";

export interface LaudoRouteOptions {
  /** `null` sem banco: 503. */
  service: LaudoService | null;
  /** Prazo da conclusão (busca as fotos, imprime e grava o PDF). */
  timeoutMs: number;
}

const MEMBER_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } as const;
const uuid = { type: "string", format: "uuid" } as const;
const params = { type: "object", required: ["id"], propertyNames: { enum: ["id"] }, properties: { id: uuid } } as const;
const emptyQuery = { type: "object", maxProperties: 0 } as const;

const assessmentBodyProperties = {
  opinion: { type: ["string", "null"], enum: [...INSPECTION_OPINIONS, null] },
  technicalNotes: { type: ["string", "null"], maxLength: TECHNICAL_NOTES_LIMITS.max * 2 },
  rowVersion: { type: "integer", minimum: ASSESSMENT_ROW_VERSION_LIMITS.min, maximum: ASSESSMENT_ROW_VERSION_LIMITS.max },
} as const;
const assessmentBodySchema = {
  type: "object",
  required: ["opinion", "technicalNotes", "rowVersion"],
  propertyNames: { enum: Object.keys(assessmentBodyProperties) },
  properties: assessmentBodyProperties,
} as const;
const completeBodySchema = {
  type: "object",
  required: ["rowVersion"],
  propertyNames: { enum: ["rowVersion"] },
  properties: { rowVersion: { type: "integer", minimum: 1, maximum: 2_147_483_647 } },
} as const;

/** Tipo JSON ORIGINAL de cada campo, antes da coerção do ajv (mesma regra das demais escritas). */
function rejectCoercibleBodyTypes(request: FastifyRequest): Promise<void> {
  const body: unknown = request.body;
  if (body === null || typeof body !== "object" || Array.isArray(body)) return Promise.resolve();
  const issues = Object.entries(body).flatMap(([name, value]) => {
    const ok =
      name === "rowVersion"
        ? typeof value === "number"
        : name === "opinion" || name === "technicalNotes"
          ? value === null || typeof value === "string"
          : true;
    return ok ? [] : [{ location: "body" as const, path: `/${name}`, rule: "type", message: "tipo inválido" }];
  });
  return issues.length > 0 ? Promise.reject(new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.", issues)) : Promise.resolve();
}

const requirementSchema = {
  type: "object",
  required: ["code", "message"],
  additionalProperties: false,
  properties: { code: { type: "string" }, message: { type: "string" }, fields: { type: "array", items: { type: "string" } } },
} as const;
const laudoSchema = {
  type: "object",
  required: ["id", "laudoNumber", "verificationCode", "contentDigest", "sizeBytes", "sha256", "issuedByAccountId", "issuedAt"],
  additionalProperties: false,
  properties: {
    id: uuid,
    laudoNumber: { type: "string" },
    verificationCode: { type: "string" },
    contentDigest: { type: "string", pattern: "^[0-9a-f]{64}$" },
    sizeBytes: { type: "integer", minimum: 1 },
    sha256: { type: "string", pattern: "^[0-9a-f]{64}$" },
    issuedByAccountId: uuid,
    issuedAt: { type: "string", format: "date-time" },
  },
} as const;
const overviewSchema = {
  type: "object",
  required: ["inspectionId", "status", "editable", "assessment", "laudo", "requirements"],
  additionalProperties: false,
  properties: {
    inspectionId: uuid,
    status: { type: "string" },
    editable: { type: "boolean" },
    assessment: {
      type: "object",
      required: ["opinion", "technicalNotes", "rowVersion", "updatedAt"],
      additionalProperties: false,
      properties: {
        opinion: { type: ["string", "null"] },
        technicalNotes: { type: ["string", "null"] },
        rowVersion: { type: "integer", minimum: 0 },
        updatedAt: { type: ["string", "null"], format: "date-time" },
      },
    },
    laudo: { anyOf: [laudoSchema, { type: "null" }] },
    requirements: {
      type: "object",
      required: ["ready", "missing"],
      additionalProperties: false,
      properties: { ready: { type: "boolean" }, missing: { type: "array", items: requirementSchema } },
    },
  },
} as const;
const completedSchema = {
  type: "object",
  required: ["inspection", "laudo"],
  additionalProperties: false,
  properties: { inspection: inspectionSchema, laudo: laudoSchema },
} as const;

/**
 * Sinal da conclusão: cancela se a conexão cair antes da resposta ou se o prazo da rota estiver acabando.
 * Não usa `request.signal` do Fastify: ele dispara no `close` da requisição, que o Node emite assim que o CORPO
 * termina de ser lido — numa rota com corpo, antes de o trabalho começar.
 */
function completionSignal(reply: FastifyReply, timeoutMs: number): { signal: AbortSignal; dispose: () => void } {
  const controller = new AbortController();
  const onClose = () => {
    if (!reply.raw.writableFinished) controller.abort();
  };
  reply.raw.on("close", onClose);
  const timer = setTimeout(() => controller.abort(), Math.max(1_000, timeoutMs - 2_000));
  return {
    signal: controller.signal,
    dispose: () => {
      clearTimeout(timer);
      reply.raw.off("close", onClose);
    },
  };
}

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 404: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };
const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");

export const laudoRoutes: FastifyPluginAsync<LaudoRouteOptions> = async (app, options) => {
  app.get<{ Params: { id: string } }>(
    INSPECTION_LAUDO_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Laudo da vistoria: avaliação técnica, laudo emitido e o que falta para concluir",
        params,
        querystring: emptyQuery,
        response: { 200: overviewSchema, ...errorResponses },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.overview(scope, request.params.id);
    },
  );

  app.put<{ Params: { id: string } }>(
    INSPECTION_ASSESSMENT_URL,
    {
      config: { auth: MEMBER_POLICY },
      preValidation: rejectCoercibleBodyTypes,
      schema: {
        tags: ["vistoria"],
        summary: "Grava o parecer e as observações técnicas (só rascunho; versão própria)",
        params,
        body: assessmentBodySchema,
        response: { 200: overviewSchema, 409: errorResponseRef, ...errorResponses },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.saveAssessment(scope, request.params.id, parseSaveAssessment(request.body));
    },
  );

  app.post<{ Params: { id: string } }>(
    INSPECTION_COMPLETE_URL,
    {
      config: { auth: MEMBER_POLICY },
      handlerTimeout: options.timeoutMs,
      preValidation: rejectCoercibleBodyTypes,
      schema: {
        tags: ["vistoria"],
        summary: "Conclui o rascunho e emite o laudo oficial (tudo ou nada)",
        params,
        body: completeBodySchema,
        response: { 200: completedSchema, 409: errorResponseRef, 422: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      const rowVersion = parseCompleteInspection(request.body);
      const lifetime = completionSignal(reply, options.timeoutMs);
      try {
        return await options.service.complete(scope, request.params.id, rowVersion, { signal: lifetime.signal });
      } finally {
        lifetime.dispose();
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    INSPECTION_LAUDO_CONTENT_URL,
    {
      config: { auth: MEMBER_POLICY },
      exposeHeadRoute: false,
      schema: {
        tags: ["vistoria"],
        summary: "PDF do laudo emitido, entregue pela API depois da autorização (download privado)",
        params,
        querystring: emptyQuery,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      const { fileName, pdf } = await options.service.content(scope, request.params.id);
      return reply
        .header("content-type", "application/pdf")
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", `attachment; filename="${fileName}"`)
        .send(pdf);
    },
  );
};
