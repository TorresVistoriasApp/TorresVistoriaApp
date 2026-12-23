import type { FastifyPluginAsync } from "fastify";
import { errorResponseRef } from "../../http/error-response.ts";
import { createRouteLimiter, type RequestLimiter } from "../../http/security.ts";
import { HttpError } from "../../shared/errors/http-error.ts";
import { LAUDO_INTEGRITY_STATES, type LaudoVerificationService } from "./laudo-verification-service.ts";

/**
 * P1.7.4 — validação pública do laudo: GET /api/v1/vistoria/public/laudos/:code.
 *
 * Única rota pública do Vistoria (`public: { reason }`): sem sessão, sem empresa, sem identidade. Quem recebe o PDF
 * confere o laudo pelo código impresso nele.
 * - Código inválido e código inexistente: a MESMA resposta, `200 { valid: false }`. O parâmetro não tem padrão no
 *   schema (um 400 diferenciaria formato de existência); o formato é conferido pelo serviço.
 * - Querystring: nenhuma (400). Corpo: GET não tem.
 * - Limite próprio por IP (`PUBLIC_LAUDO_VERIFICATION_LIMIT`), além do limite geral da aplicação.
 * - `Cache-Control: private, no-store` em toda resposta da rota (inclusive erros e 429, pelo `onSend` da rota).
 * - Sem HEAD automático: a conferência lê o PDF do armazenamento.
 * - O código nunca vai para o log: o caminho da rota é mascarado (infra/logging/logger.ts, `logPath`).
 */

export const PUBLIC_LAUDO_VERIFICATION_URL = "/api/v1/vistoria/public/laudos/:code";
export const PUBLIC_LAUDO_VERIFICATION_PREFIX = "/api/v1/vistoria/public/laudos/";
export const PUBLIC_LAUDO_VERIFICATION_LIMIT = Object.freeze({ max: 30, timeWindowMs: 60_000 });

export interface LaudoVerificationRouteOptions {
  /** `null` sem banco: 503. */
  service: LaudoVerificationService | null;
}

const PUBLIC_POLICY = {
  public: { reason: "Validação pública do laudo oficial pelo código impresso no PDF, por quem não tem conta nem sessão." },
} as const;

const params = {
  type: "object",
  required: ["code"],
  propertyNames: { enum: ["code"] },
  properties: { code: { type: "string" } },
} as const;
const emptyQuery = { type: "object", maxProperties: 0 } as const;

const verificationSchema = {
  anyOf: [
    {
      type: "object",
      required: ["valid"],
      additionalProperties: false,
      properties: { valid: { type: "boolean", enum: [false] } },
    },
    {
      type: "object",
      required: ["valid", "laudoNumber", "issuedAt", "companyName", "inspectionDate", "integrity"],
      additionalProperties: false,
      properties: {
        valid: { type: "boolean", enum: [true] },
        laudoNumber: { type: "string" },
        issuedAt: { type: "string", format: "date-time" },
        companyName: { type: ["string", "null"] },
        inspectionDate: { type: ["string", "null"], format: "date" },
        integrity: { type: "string", enum: [...LAUDO_INTEGRITY_STATES] },
      },
    },
  ],
} as const;

const errorResponses = { 400: errorResponseRef, 429: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };
const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");

export const laudoVerificationRoutes: FastifyPluginAsync<LaudoVerificationRouteOptions> = async (app, options) => {
  const limiters = [createRouteLimiter(app, PUBLIC_LAUDO_VERIFICATION_LIMIT)].filter((limiter): limiter is RequestLimiter => limiter !== null);

  app.get<{ Params: { code: string } }>(
    PUBLIC_LAUDO_VERIFICATION_URL,
    {
      config: { auth: PUBLIC_POLICY },
      exposeHeadRoute: false,
      ...(limiters.length > 0 ? { onRequest: limiters } : {}),
      // onSend da rota roda em TODA resposta dela, inclusive erros e o 429 do limite geral (hook da aplicação).
      onSend: async (_request, reply, payload) => {
        reply.header("cache-control", "private, no-store");
        return payload;
      },
      schema: {
        tags: ["vistoria"],
        summary: "Validação pública do laudo pelo código de verificação (sem sessão)",
        params,
        querystring: emptyQuery,
        response: { 200: verificationSchema, ...errorResponses },
      },
    },
    async (request) => {
      if (!options.service) throw unavailable();
      return options.service.verify(request.params.code);
    },
  );
};
