import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { errorResponseRef } from "../../http/error-response.ts";
import { createRouteLimiter, type RequestLimiter } from "../../http/security.ts";
import { HttpError } from "../../shared/errors/http-error.ts";
import { requireSession } from "../auth/auth-plugin.ts";
import { tenantScopeOf } from "../auth/tenant-scope.ts";
import { DATA_KEY_RING_MAX, LocalDataKeyError, type LocalDataKeyService } from "./local-data-key-service.ts";

/**
 * `POST /api/v1/vistoria/local-data/key`: chaves dos dados locais da conta na empresa
 * da sessão (docs/local-data-encryption-spec.md).
 *
 * - POST, e não GET: a resposta é segredo. Passa pelo CSRF e nunca vai para cache.
 * - Política de escrita de vistoria: `X-Torres-Session` já nasce obrigatório.
 * - Corpo exatamente `{}`: conta, empresa e sessão vêm da sessão; qualquer campo → 400.
 * - DESLIGADA: sem KMS não há serviço (`null`), e a resposta é 503. Ver app.ts.
 * - O log leva só códigos; a chave só é revelada para montar a resposta.
 */

export const LOCAL_DATA_KEY_URL = "/api/v1/vistoria/local-data/key";

export interface LocalDataKeyRouteOptions {
  /** `null`: mecanismo de chaves ausente → 503. */
  service: LocalDataKeyService | null;
}

/** Uso legítimo: uma vez por aba aberta, login ou troca de empresa. */
export const LOCAL_DATA_KEY_LIMITS = {
  perSession: { max: 20, timeWindowMs: 60_000 },
  perIp: { max: 120, timeWindowMs: 60_000 },
} as const;

const limitKey = (request: FastifyRequest) => `chave-dados-locais:familia:${request.auth?.session?.familyId ?? "sem-sessao"}`;

const uuid = { type: "string", format: "uuid" } as const;
const responseSchema = {
  type: "object",
  required: ["algorithm", "activeKeyId", "keys", "expiresAt"],
  additionalProperties: false,
  properties: {
    algorithm: { type: "string", enum: ["A256GCM"] },
    activeKeyId: uuid,
    keys: {
      type: "array",
      minItems: 1,
      maxItems: DATA_KEY_RING_MAX,
      items: {
        type: "object",
        required: ["id", "version", "key"],
        additionalProperties: false,
        properties: {
          id: uuid,
          version: { type: "integer", minimum: 1 },
          // base64url de 32 bytes, sem preenchimento.
          key: { type: "string", minLength: 43, maxLength: 43 },
        },
      },
    },
    // Fim absoluto da sessão: depois dele o navegador esquece a chave, mesmo sem rede.
    expiresAt: { type: "string", format: "date-time" },
  },
} as const;

const errors = {
  400: errorResponseRef,
  401: errorResponseRef,
  403: errorResponseRef,
  409: errorResponseRef,
  429: errorResponseRef,
  500: errorResponseRef,
  503: errorResponseRef,
};

const unavailable = () =>
  new HttpError(503, "LOCAL_DATA_KEY_UNAVAILABLE", "A proteção dos dados locais está indisponível. Nenhuma chave foi entregue.");

export const localDataKeyRoutes: FastifyPluginAsync<LocalDataKeyRouteOptions> = async (app, options) => {
  const limiters = [
    createRouteLimiter(app, LOCAL_DATA_KEY_LIMITS.perIp),
    createRouteLimiter(app, { ...LOCAL_DATA_KEY_LIMITS.perSession, key: limitKey }),
  ].filter((limiter): limiter is RequestLimiter => limiter !== null);

  app.post(
    LOCAL_DATA_KEY_URL,
    {
      config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } },
      ...(limiters.length > 0 ? { onRequest: limiters } : {}),
      schema: {
        tags: ["vistoria"],
        summary: "Chaves dos dados locais da conta na empresa da sessão (indisponível até haver KMS)",
        // `maxProperties` sem `additionalProperties: false`: recusa em vez de descartar em silêncio.
        body: { type: "object", maxProperties: 0 },
        response: { 200: responseSchema, ...errors },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      const scope = tenantScopeOf(request);
      const session = requireSession(request);
      if (!options.service) {
        request.log.warn({ code: "LOCAL_DATA_KEY_DISABLED" }, "local data key mechanism not configured");
        throw unavailable();
      }
      const ring = await options.service.load(scope).catch((error: unknown) => {
        request.log.error({ code: "LOCAL_DATA_KEY_FAILED", reason: error instanceof LocalDataKeyError ? error.reason : "unexpected" }, "local data key unavailable");
        throw unavailable();
      });
      request.log.info({ code: "LOCAL_DATA_KEY_ISSUED", versions: ring.keys.length }, "local data key issued");
      const keys = ring.keys.map(({ id, version, key }) => {
        const bytes = key.reveal();
        const encoded = bytes.toString("base64url");
        bytes.fill(0);
        return { id, version, key: encoded };
      });
      return { algorithm: "A256GCM", activeKeyId: ring.activeKeyId, keys, expiresAt: session.absoluteExpiresAt.toISOString() };
    },
  );
};
