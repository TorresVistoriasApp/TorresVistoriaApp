import type { FastifyPluginAsync } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { requireSession } from "../auth-plugin.ts";
import { MAX_EMAIL_LENGTH } from "../login/login-service.ts";
import { TENANT_ROLES } from "../principal/load-principal.ts";
import type { SessionIdentityService } from "./session-identity.ts";

/**
 * P1.5.3.1 — dados da conta autenticada (só a camada HTTP; regras em
 * session-identity.ts).
 *
 * Política: `requireSession: { reason }`, porque a conta precisa ser exibida
 * também na seleção de empresa, quando `loadPrincipal` ainda recusa a identidade
 * (`tenant_not_selected`). As outras recusas respondem 401, como no plugin.
 */

export interface SessionIdentityRouteOptions {
  /** `null` sem banco: 503. */
  service: SessionIdentityService | null;
}

export const SESSION_IDENTITY_URL = "/api/v1/vistoria/session/identity";

const SESSION_ONLY = {
  reason: "dados da própria conta: exibidos também na seleção de empresa, antes de existir identidade de negócio",
} as const;

const identityResponseSchema = {
  type: "object",
  required: ["session", "account", "tenant"],
  additionalProperties: false,
  properties: {
    // Id público da sessão (não é o token): ver session-identity.ts.
    session: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: { id: { type: "string", format: "uuid" } },
    },
    account: {
      type: "object",
      required: ["id", "email", "name"],
      additionalProperties: false,
      properties: {
        id: { type: "string", format: "uuid" },
        email: { type: "string", maxLength: MAX_EMAIL_LENGTH },
        // Sempre `null` hoje: `iam.accounts` não guarda nome.
        name: { type: ["string", "null"], maxLength: 200 },
      },
    },
    tenant: {
      type: ["object", "null"],
      required: ["id", "displayName", "role"],
      additionalProperties: false,
      properties: {
        id: { type: "string", format: "uuid" },
        displayName: { type: ["string", "null"], maxLength: 200 },
        role: { type: "string", enum: [...TENANT_ROLES] },
      },
    },
  },
} as const;

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };

export const sessionIdentityRoutes: FastifyPluginAsync<SessionIdentityRouteOptions> = async (app, options) => {
  app.get(
    SESSION_IDENTITY_URL,
    {
      config: { auth: { requireSession: SESSION_ONLY } },
      schema: {
        tags: ["session"],
        summary: "Sessão (id público), conta autenticada (id, e-mail, nome) e empresa ativa",
        response: { 200: identityResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const session = requireSession(request);
      if (!options.service) throw new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");
      const result = await options.service.load(session);
      if (!result.ok) {
        request.log.info({ code: "SESSION_IDENTITY_REFUSED", reason: result.reason, product: session.product }, "session identity refused");
        throw new HttpError(401, "UNAUTHORIZED", "Autenticação necessária.");
      }
      return result.identity;
    },
  );
};
