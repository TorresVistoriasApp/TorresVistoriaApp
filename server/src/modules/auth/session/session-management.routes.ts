import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { createRouteLimiter, rateLimitedError, type RequestLimiter } from "../../../http/security.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { requireSession } from "../auth-plugin.ts";
import type { MfaElevationService } from "../mfa/mfa-elevation-service.ts";
import { MAX_PASSWORD_BYTES } from "../password/password-hasher.ts";
import { mfaElevationRequired } from "./recent-mfa.ts";
import type { SessionManagementService, SessionRevocationResult, SessionRevocationTarget } from "./session-management-service.ts";

/**
 * P1.5.2.5.3 — gerenciamento das sessões da própria conta e elevação MFA (camada HTTP).
 *
 * Toda regra está nos serviços (session-management-service.ts, mfa-elevation-service.ts). Aqui: política de
 * rota, schemas, respostas e logs (só códigos de motivo; nunca senha, código ou token). O log de acesso geral
 * (app.ts) registra o caminho, que na revogação individual contém o id interno da sessão (pendência B5).
 *
 * Política: `requireSession: { reason }` em todas. Gerenciar sessões e elevar o MFA dependem só da sessão e
 * da conta dela (inclusive sem empresa selecionada), nunca de identidade de negócio. Conta e sessão vêm do
 * servidor; o cliente informa só o id (UUID interno, `iam.sessions.id`) da sessão a revogar, e o SQL o
 * restringe à conta da sessão (outra conta → 404, indistinguível de inexistente).
 *
 * Endpoints e níveis:
 * - GET  /session/sessions                       N1: lista as sessões ativas da conta (sem hash, token, IP,
 *                                                    User-Agent nem prova MFA);
 * - POST /session/sessions/:sessionId/revoke     N4 com MFA ativo; senão senha atual (`{ password }`);
 * - POST /session/sessions/revoke-others         idem; preserva a sessão atual;
 * - POST /session/mfa/elevation                  N1 + prova (TOTP ou código de recuperação): elevação de 10 min.
 */

export interface SessionManagementRouteOptions {
  /** `null` sem banco: 503. */
  management: SessionManagementService | null;
  /** `null` sem banco: 503. */
  elevation: MfaElevationService | null;
}

export const SESSIONS_URL = "/api/v1/vistoria/session/sessions";
export const REVOKE_SESSION_URL = "/api/v1/vistoria/session/sessions/:sessionId/revoke";
export const REVOKE_OTHER_SESSIONS_URL = "/api/v1/vistoria/session/sessions/revoke-others";
export const MFA_ELEVATION_URL = "/api/v1/vistoria/session/mfa/elevation";

const SESSION_MANAGEMENT = {
  reason: "gerenciamento das sessões da própria conta: depende só da sessão e da conta dela, não de identidade de negócio",
} as const;
const MFA_ELEVATION = {
  reason: "elevação MFA da sessão atual: prova do segundo fator da conta da sessão, sem identidade de negócio",
} as const;

/**
 * Limites ADICIONAIS das rotas mutáveis (além do limite geral e dos limites de senha/MFA dos serviços):
 * por sessão lógica (família, validada pelo servidor) e por IP.
 */
export const SESSION_MANAGEMENT_LIMITS = {
  perSession: { max: 20, timeWindowMs: 60_000 },
  perIp: { max: 60, timeWindowMs: 60_000 },
} as const;

export function sessionManagementKey(request: FastifyRequest): string {
  return `gerenciar-sessoes:familia:${request.auth?.session?.familyId ?? "sem-sessao"}`;
}

const sessionSchema = {
  type: "object",
  required: ["id", "current", "createdAt", "lastSeenAt", "idleExpiresAt", "absoluteExpiresAt", "clientLabel", "mfaVerified"],
  additionalProperties: false,
  properties: {
    id: { type: "string", format: "uuid" },
    current: { type: "boolean" },
    createdAt: { type: "string", format: "date-time" },
    lastSeenAt: { type: "string", format: "date-time" },
    idleExpiresAt: { type: "string", format: "date-time" },
    absoluteExpiresAt: { type: "string", format: "date-time" },
    clientLabel: { type: ["string", "null"], maxLength: 64 },
    mfaVerified: { type: "boolean" },
  },
} as const;

const listResponseSchema = {
  type: "object",
  required: ["sessions"],
  additionalProperties: false,
  properties: { sessions: { type: "array", items: sessionSchema } },
} as const;

/** `{}` (conta com MFA: vale a elevação) ou `{ password }` (conta sem MFA). Outro campo → 400. */
const revokeBodySchema = {
  type: "object",
  propertyNames: { enum: ["password"] },
  properties: { password: { type: "string", minLength: 1, maxLength: MAX_PASSWORD_BYTES } },
} as const;

const revokeParamsSchema = {
  type: "object",
  required: ["sessionId"],
  additionalProperties: false,
  properties: { sessionId: { type: "string", format: "uuid" } },
} as const;

const revokeOthersResponseSchema = {
  type: "object",
  required: ["revoked"],
  additionalProperties: false,
  properties: { revoked: { type: "integer", minimum: 0 } },
} as const;

/** Exatamente UM: código TOTP ou código de recuperação (mesmo contrato do login com MFA). */
const elevationBodySchema = {
  type: "object",
  minProperties: 1,
  maxProperties: 1,
  propertyNames: { enum: ["code", "recoveryCode"] },
  properties: {
    code: { type: "string", minLength: 1, maxLength: 16 },
    recoveryCode: { type: "string", minLength: 1, maxLength: 64 },
  },
} as const;

const elevationResponseSchema = {
  type: "object",
  required: ["elevation"],
  additionalProperties: false,
  properties: {
    elevation: {
      type: "object",
      required: ["expiresAt", "recoveryCodesRemaining"],
      additionalProperties: false,
      properties: {
        expiresAt: { type: "string", format: "date-time" },
        recoveryCodesRemaining: { type: ["integer", "null"], minimum: 0 },
      },
    },
  },
} as const;

const errorResponses = {
  400: errorResponseRef,
  401: errorResponseRef,
  403: errorResponseRef,
  429: errorResponseRef,
  500: errorResponseRef,
  503: errorResponseRef,
};

const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");
const unauthenticated = () => new HttpError(401, "UNAUTHORIZED", "Autenticação necessária.");
/** Mesma resposta para sessão inexistente, de outra conta ou de outro produto. */
const sessionNotFound = () => new HttpError(404, "SESSION_NOT_FOUND", "Sessão não encontrada.");
const currentSession = () => new HttpError(409, "SESSION_IS_CURRENT", "Para encerrar a sessão atual, use a saída (logout).");
/** Mesma resposta para senha ausente, errada ou conta sem senha utilizável. */
const reauthenticationRequired = () => new HttpError(403, "REAUTHENTICATION_REQUIRED", "Confirme sua senha atual para continuar.");
/** Mesma resposta para todo código inválido, reutilizado ou conta sem fator ativo. */
const invalidMfa = () => new HttpError(403, "MFA_INVALID", "Código inválido.");

function noStore(reply: FastifyReply): void {
  reply.header("cache-control", "no-store");
}

function throwRateLimited(reply: FastifyReply, retryAfterMs: number): never {
  const error = rateLimitedError(retryAfterMs);
  reply.header("retry-after", (error.details as { retryAfterSeconds: number }).retryAfterSeconds);
  throw error;
}

export const sessionManagementRoutes: FastifyPluginAsync<SessionManagementRouteOptions> = async (app, options) => {
  const limiters = [
    createRouteLimiter(app, SESSION_MANAGEMENT_LIMITS.perIp),
    createRouteLimiter(app, { ...SESSION_MANAGEMENT_LIMITS.perSession, key: sessionManagementKey }),
  ].filter((limiter): limiter is RequestLimiter => limiter !== null);
  const withLimiters = limiters.length > 0 ? { onRequest: limiters } : {};

  /** Converte o resultado do serviço em resposta (só códigos de motivo no log). */
  function refuse(request: FastifyRequest, reply: FastifyReply, result: Extract<SessionRevocationResult, { ok: false }>): never {
    const product = request.auth.session?.product ?? null;
    request.log.info({ code: "SESSION_REVOCATION_REFUSED", kind: result.kind, ...("reason" in result ? { reason: result.reason } : {}), product }, "session revocation refused");
    switch (result.kind) {
      case "current_session":
        throw currentSession();
      case "not_found":
        throw sessionNotFound();
      case "mfa_elevation_required":
        throw mfaElevationRequired();
      case "reauthentication_required":
        throw reauthenticationRequired();
      case "rate_limited":
        return throwRateLimited(reply, result.retryAfterMs);
      case "session_inactive":
        throw unauthenticated();
      default:
        throw unavailable();
    }
  }

  async function revoke(request: FastifyRequest, reply: FastifyReply, target: SessionRevocationTarget, password: string | undefined) {
    noStore(reply);
    const session = requireSession(request);
    if (!options.management) throw unavailable();
    const result = await options.management.revoke(session, target, { password: password ?? null, ip: request.ip });
    if (!result.ok) refuse(request, reply, result);
    return result;
  }

  app.get(
    SESSIONS_URL,
    {
      config: { auth: { requireSession: SESSION_MANAGEMENT } },
      schema: {
        tags: ["session"],
        summary: "Lista as sessões ativas da própria conta (sem token, hash, IP nem prova MFA)",
        response: { 200: listResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const session = requireSession(request);
      if (!options.management) throw unavailable();
      return { sessions: await options.management.list(session) };
    },
  );

  app.post<{ Params: { sessionId: string }; Body: { password?: string } }>(
    REVOKE_SESSION_URL,
    {
      config: { auth: { requireSession: SESSION_MANAGEMENT } },
      ...withLimiters,
      schema: {
        tags: ["session"],
        summary: "Revoga UMA sessão da própria conta (exige MFA recente, ou a senha atual em conta sem MFA)",
        params: revokeParamsSchema,
        body: revokeBodySchema,
        response: { 204: { type: "null", description: "Sessão revogada (ou já encerrada)." }, 404: errorResponseRef, 409: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      const result = await revoke(request, reply, { kind: "one", sessionId: request.params.sessionId }, request.body?.password);
      request.log.info(
        { code: result.kind === "one" && result.outcome === "revoked" ? "SESSION_REVOKED" : "SESSION_ALREADY_INACTIVE", product: request.auth.session?.product },
        "session revocation",
      );
      return reply.code(204).send();
    },
  );

  app.post<{ Body: { password?: string } }>(
    REVOKE_OTHER_SESSIONS_URL,
    {
      config: { auth: { requireSession: SESSION_MANAGEMENT } },
      ...withLimiters,
      schema: {
        tags: ["session"],
        summary: "Revoga todas as OUTRAS sessões da própria conta, preservando a atual",
        body: revokeBodySchema,
        response: { 200: revokeOthersResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      const result = await revoke(request, reply, { kind: "others" }, request.body?.password);
      const revoked = result.kind === "others" ? result.revoked : 0;
      request.log.info({ code: "OTHER_SESSIONS_REVOKED", revoked, product: request.auth.session?.product }, "other sessions revoked");
      return { revoked };
    },
  );

  app.post<{ Body: { code?: string; recoveryCode?: string } }>(
    MFA_ELEVATION_URL,
    {
      config: { auth: { requireSession: MFA_ELEVATION } },
      ...withLimiters,
      schema: {
        tags: ["session"],
        summary: "Elevação MFA da sessão atual (código TOTP ou de recuperação): 10 minutos de MFA recente",
        body: elevationBodySchema,
        response: { 200: elevationResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const session = requireSession(request);
      if (!options.elevation) throw unavailable();
      const body = request.body;
      const result = await options.elevation.elevate(session, {
        proof: typeof body.code === "string" ? { type: "totp", code: body.code } : { type: "recovery_code", code: body.recoveryCode ?? "" },
        ip: request.ip,
      });
      if (!result.ok) {
        if (result.kind === "rate_limited") {
          request.log.info({ code: "MFA_ELEVATION_RATE_LIMITED", scope: result.scope, product: session.product }, "mfa elevation rate limited");
          throwRateLimited(reply, result.retryAfterMs);
        }
        if (result.kind === "unavailable") {
          request.log.warn({ code: "MFA_ELEVATION_UNAVAILABLE", reason: result.reason, product: session.product }, "mfa elevation unavailable");
          throw unavailable();
        }
        if (result.kind === "session_inactive") {
          request.log.info({ code: "MFA_ELEVATION_FAILED", reason: "session_inactive", product: session.product }, "mfa elevation failed");
          throw unauthenticated();
        }
        request.log.info({ code: "MFA_ELEVATION_FAILED", reason: result.reason, product: session.product }, "mfa elevation failed");
        throw invalidMfa();
      }
      request.log.info({ code: "MFA_ELEVATED", method: result.method, product: session.product }, "mfa elevated");
      return { elevation: { expiresAt: result.expiresAt, recoveryCodesRemaining: result.recoveryCodesRemaining } };
    },
  );
};
