import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { createRouteLimiter, rateLimitedError, type RequestLimiter } from "../../../http/security.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { requirePlatformAdmin, requireRecentMfa } from "../auth-plugin.ts";
import { OPEN_BOOTSTRAP_LIST_LIMIT, type BootstrapAuthorizationState } from "./mfa-bootstrap-revocation-repository.ts";
import type { BootstrapRevocationResult, BootstrapRevocationService } from "./mfa-bootstrap-revocation-service.ts";
import { mfaSubjectOf } from "./mfa-subject.ts";

/**
 * P1.5.2.5.6 — administração das autorizações de bootstrap do MFA (camada HTTP).
 *
 * Toda regra está em mfa-bootstrap-revocation-service.ts. Aqui: política de rota, schemas, respostas e logs (só
 * códigos de motivo; nunca o código digitado, e-mail ou token). O log de acesso geral registra o caminho, que na
 * revogação contém o id interno da autorização (não é credencial).
 *
 * Só PLATFORM_ADMIN. O autor é sempre a conta da sessão; o cliente informa só o id da autorização e o código.
 * - GET  /platform/mfa/bootstrap-authorizations                          lista as abertas
 * - POST /platform/mfa/bootstrap-authorizations/:authorizationId/revoke  N5: N4 + código TOTP novo (`{ code }`)
 */

export interface MfaBootstrapRouteOptions {
  /** `null` sem banco: 503. */
  service: BootstrapRevocationService | null;
}

export const BOOTSTRAP_AUTHORIZATIONS_URL = "/api/v1/vistoria/platform/mfa/bootstrap-authorizations";
export const REVOKE_BOOTSTRAP_AUTHORIZATION_URL = `${BOOTSTRAP_AUTHORIZATIONS_URL}/:authorizationId/revoke`;

/** Limites ADICIONAIS da revogação (além do limite geral e do limite de falhas do MFA): por sessão lógica e por IP. */
export const BOOTSTRAP_REVOCATION_LIMITS = {
  perSession: { max: 20, timeWindowMs: 60_000 },
  perIp: { max: 60, timeWindowMs: 60_000 },
} as const;

export function bootstrapRevocationKey(request: FastifyRequest): string {
  return `revogar-bootstrap-mfa:familia:${request.auth?.session?.familyId ?? "sem-sessao"}`;
}

const listResponseSchema = {
  type: "object",
  required: ["authorizations", "hasMore"],
  additionalProperties: false,
  properties: {
    authorizations: {
      type: "array",
      maxItems: OPEN_BOOTSTRAP_LIST_LIMIT,
      items: {
        type: "object",
        required: ["id", "accountEmail", "createdAt", "expiresAt"],
        additionalProperties: false,
        properties: {
          id: { type: "string", format: "uuid" },
          accountEmail: { type: "string" },
          createdAt: { type: "string", format: "date-time" },
          expiresAt: { type: "string", format: "date-time" },
        },
      },
    },
    /** Há mais abertas do que o limite da listagem. */
    hasMore: { type: "boolean" },
  },
} as const;

const revokeParamsSchema = {
  type: "object",
  required: ["authorizationId"],
  additionalProperties: false,
  properties: { authorizationId: { type: "string", format: "uuid" } },
} as const;

/** Só o código TOTP. Código de recuperação, conta, autor ou qualquer outro campo → 400. */
const revokeBodySchema = {
  type: "object",
  required: ["code"],
  propertyNames: { enum: ["code"] },
  properties: { code: { type: "string", minLength: 1, maxLength: 16 } },
} as const;

/**
 * `preValidation`: roda ANTES do ajv do Fastify, que converte tipos (`coerceTypes: 'array'`) e aceitaria `123456` ou
 * `["123456"]` como texto. Só um `code` que chegou como string passa. Ausência, tamanho e campos extras continuam com o
 * schema. Mesmo padrão das rotas de vistoria; a mensagem nunca repete o valor recebido.
 */
async function requireStringCode(request: FastifyRequest): Promise<void> {
  const body: unknown = request.body;
  if (body === null || typeof body !== "object" || Array.isArray(body) || !Object.hasOwn(body, "code")) return; // o schema recusa
  if (typeof (body as { code: unknown }).code === "string") return;
  throw new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.", [
    { location: "body", path: "/code", rule: "type", message: "deve ser do tipo string" },
  ]);
}

const errorResponses = {
  401: errorResponseRef,
  403: errorResponseRef,
  429: errorResponseRef,
  500: errorResponseRef,
  503: errorResponseRef,
};

const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");
/** Mesma resposta (e código) da elevação para todo código inválido, reutilizado ou conta sem fator ativo. */
const invalidMfa = () => new HttpError(403, "MFA_INVALID", "Código inválido.");
const mfaLoginRequired = () => new HttpError(403, "MFA_LOGIN_REQUIRED", "Entre novamente com o segundo fator para continuar.");
const forbidden = () => new HttpError(403, "FORBIDDEN", "Acesso negado.");
const ownAccount = () =>
  new HttpError(403, "BOOTSTRAP_AUTHORIZATION_OWN_ACCOUNT", "A autorização da própria conta só pode ser revogada por outro administrador.");
const notFound = () => new HttpError(404, "BOOTSTRAP_AUTHORIZATION_NOT_FOUND", "Autorização não encontrada.");
/** Corrida ou recusa inesperada do banco: nada foi gravado. */
const conflict = () => new HttpError(409, "BOOTSTRAP_REVOCATION_CONFLICT", "Não foi possível concluir a revogação. Atualize a lista e tente novamente.");

/** O administrador provou o segundo fator: o motivo é útil para ele (ex.: autorização já usada num cadastro). */
const NOT_OPEN: Readonly<Record<Exclude<BootstrapAuthorizationState, "open">, readonly [code: string, message: string]>> = {
  consumed: ["BOOTSTRAP_AUTHORIZATION_CONSUMED", "Esta autorização já foi usada."],
  expired: ["BOOTSTRAP_AUTHORIZATION_EXPIRED", "Esta autorização já expirou."],
  revoked: ["BOOTSTRAP_AUTHORIZATION_REVOKED", "Esta autorização já foi revogada."],
};

/** Converte a recusa do serviço em resposta (só códigos de motivo no log). */
function refuse(request: FastifyRequest, reply: FastifyReply, result: Extract<BootstrapRevocationResult, { ok: false }>): never {
  const detail = "reason" in result ? { reason: result.reason } : "state" in result ? { state: result.state } : "stage" in result ? { stage: result.stage } : {};
  const entry = { code: "MFA_BOOTSTRAP_REVOKE_REFUSED", kind: result.kind, ...detail };
  if (result.kind === "conflict" || result.kind === "unavailable") request.log.warn(entry, "mfa bootstrap revocation refused");
  else request.log.info(entry, "mfa bootstrap revocation refused");
  switch (result.kind) {
    case "invalid":
      throw invalidMfa();
    case "rate_limited": {
      const error = rateLimitedError(result.retryAfterMs);
      reply.header("retry-after", (error.details as { retryAfterSeconds: number }).retryAfterSeconds);
      throw error;
    }
    case "mfa_login_required":
      throw mfaLoginRequired();
    case "not_allowed":
      throw result.reason === "own_account" ? ownAccount() : forbidden();
    case "not_found":
      throw notFound();
    case "not_open": {
      const [code, message] = NOT_OPEN[result.state];
      throw new HttpError(409, code, message);
    }
    case "conflict":
      throw conflict();
    default:
      throw unavailable();
  }
}

export const mfaBootstrapRoutes: FastifyPluginAsync<MfaBootstrapRouteOptions> = async (app, options) => {
  const limiters = [
    createRouteLimiter(app, BOOTSTRAP_REVOCATION_LIMITS.perIp),
    createRouteLimiter(app, { ...BOOTSTRAP_REVOCATION_LIMITS.perSession, key: bootstrapRevocationKey }),
  ].filter((limiter): limiter is RequestLimiter => limiter !== null);

  app.get(
    BOOTSTRAP_AUTHORIZATIONS_URL,
    {
      config: { auth: { requirePrincipal: { allow: ["PLATFORM_ADMIN"] } } },
      schema: {
        tags: ["platform"],
        summary: "Lista as autorizações de bootstrap do MFA ainda abertas (só administrador da plataforma)",
        response: { 200: listResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      requirePlatformAdmin(request);
      if (!options.service) throw unavailable();
      return options.service.listOpen();
    },
  );

  app.post<{ Params: { authorizationId: string }; Body: { code: string } }>(
    REVOKE_BOOTSTRAP_AUTHORIZATION_URL,
    {
      config: { auth: { requirePrincipal: { allow: ["PLATFORM_ADMIN"] }, recentMfa: true } },
      ...(limiters.length > 0 ? { onRequest: limiters } : {}),
      preValidation: requireStringCode,
      schema: {
        tags: ["platform"],
        summary: "Revoga uma autorização de bootstrap do MFA (N5: MFA recente e um código TOTP novo)",
        params: revokeParamsSchema,
        body: revokeBodySchema,
        response: {
          204: { type: "null", description: "Autorização revogada." },
          400: errorResponseRef,
          404: errorResponseRef,
          409: errorResponseRef,
          ...errorResponses,
        },
      },
    },
    async (request, reply) => {
      reply.header("cache-control", "no-store");
      requirePlatformAdmin(request);
      const recentMfa = requireRecentMfa(request);
      if (!options.service) throw unavailable();
      const result = await options.service.revoke({
        subject: mfaSubjectOf(request),
        recentMfa,
        authorizationId: request.params.authorizationId,
        code: request.body.code,
        ip: request.ip,
      });
      if (!result.ok) refuse(request, reply, result);
      request.log.info({ code: "MFA_BOOTSTRAP_REVOKED" }, "mfa bootstrap authorization revoked");
      return reply.code(204).send();
    },
  );
};
