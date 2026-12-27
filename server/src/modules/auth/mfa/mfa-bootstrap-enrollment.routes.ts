import type { FastifyPluginAsync, FastifyReply } from "fastify";
import type { SessionConfig } from "../../../config/env.ts";
import { errorResponseRef } from "../../../http/error-response.ts";
import { rateLimitedError } from "../../../http/security.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import {
  clearMfaChallengeCookie,
  mfaBootstrapCookieProfile,
  MFA_BOOTSTRAP_COOKIE_PATH,
  readMfaChallengeCookie,
  setMfaChallengeCookie,
} from "../http/mfa-challenge-cookie.ts";
import { MAX_EMAIL_LENGTH, normalizeLoginEmail } from "../login/login-service.ts";
import { MAX_PASSWORD_BYTES } from "../password/password-hasher.ts";
import { MFA_CHALLENGE_MAX_ATTEMPTS } from "./mfa-challenge-repository.ts";
import type { BootstrapEnrollmentLimitScope, BootstrapEnrollmentService } from "./mfa-bootstrap-enrollment-service.ts";

/**
 * Primeiro acesso administrativo (camada HTTP): cadastro obrigatório do MFA com senha + autorização de bootstrap.
 *
 * As duas rotas são `public` (ainda não existe sessão), com CSRF e origem conferidos pelo plugin ANTES de qualquer
 * acesso ao banco. Nenhuma cria sessão nem emite o cookie de sessão.
 *
 * Respostas genéricas: uma só para qualquer recusa no início e outra para qualquer recusa na confirmação. O motivo vai
 * só para o log, como código fechado. Senha, código, segredo e códigos de recuperação andam só no corpo, nunca na URL.
 */

export const MFA_BOOTSTRAP_START_URL = MFA_BOOTSTRAP_COOKIE_PATH;
export const MFA_BOOTSTRAP_CONFIRM_URL = `${MFA_BOOTSTRAP_COOKIE_PATH}/confirm`;

const PRODUCT = "vistoria";

const PUBLIC_START = { reason: "primeiro acesso administrativo: em production não há sessão antes do MFA; exige senha e autorização de bootstrap" } as const;
const PUBLIC_CONFIRM = { reason: "confirmação do cadastro do MFA: a conta vem do desafio aberto com a senha e a autorização (cookie HttpOnly)" } as const;

const startBodySchema = {
  type: "object",
  required: ["email", "password", "bootstrapCode"],
  propertyNames: { enum: ["email", "password", "bootstrapCode"] },
  properties: {
    email: { type: "string", minLength: 3, maxLength: MAX_EMAIL_LENGTH },
    password: { type: "string", minLength: 1, maxLength: MAX_PASSWORD_BYTES },
    // Formato errado recebe a mesma resposta de código inexistente: aqui só o tamanho máximo.
    bootstrapCode: { type: "string", minLength: 1, maxLength: 128 },
  },
} as const;

const startResponseSchema = {
  type: "object",
  required: ["enrollment"],
  additionalProperties: false,
  properties: {
    enrollment: {
      type: "object",
      required: ["otpauthUri", "manualEntryKey", "expiresAt", "maxAttempts"],
      additionalProperties: false,
      properties: {
        otpauthUri: { type: "string", description: "URI para o QR Code. Contém o segredo; exibida uma única vez." },
        manualEntryKey: { type: "string", description: "O mesmo segredo, para digitação manual." },
        expiresAt: { type: "string", format: "date-time" },
        maxAttempts: { type: "integer" },
      },
    },
  },
} as const;

const confirmBodySchema = {
  type: "object",
  required: ["code"],
  propertyNames: { enum: ["code"] },
  properties: { code: { type: "string", minLength: 1, maxLength: 16 } },
} as const;

const confirmResponseSchema = {
  type: "object",
  required: ["recoveryCodes"],
  additionalProperties: false,
  properties: {
    recoveryCodes: { type: "array", items: { type: "string" }, description: "Exibidos uma única vez; o banco guarda só o HMAC." },
  },
} as const;

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 429: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };

const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");
const invalidRequest = () => new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.");
/** Mesma resposta para TODA recusa: conta, senha, status, MFA já ativo e qualquer problema da autorização. */
const invalidStart = () => new HttpError(401, "MFA_BOOTSTRAP_INVALID", "Não foi possível iniciar o primeiro acesso com os dados informados.");
/** Mesma resposta para TODA recusa da confirmação. */
const invalidConfirmation = () => new HttpError(401, "MFA_INVALID", "Código inválido ou cadastro expirado. Recomece o primeiro acesso se necessário.");

/** Segredos na resposta: nunca em cache. */
function noStore(reply: FastifyReply): void {
  reply.header("cache-control", "no-store");
}

export interface MfaBootstrapEnrollmentRouteOptions {
  /** `null` sem banco: 503. */
  service: BootstrapEnrollmentService | null;
  sessionConfig: SessionConfig;
}

export const mfaBootstrapEnrollmentRoutes: FastifyPluginAsync<MfaBootstrapEnrollmentRouteOptions> = async (app, { service, sessionConfig }) => {
  const profile = mfaBootstrapCookieProfile(sessionConfig, PRODUCT);

  function limited(reply: FastifyReply, step: "start" | "confirm", result: { scope: BootstrapEnrollmentLimitScope; retryAfterMs: number }): HttpError {
    reply.log.info({ code: "MFA_BOOTSTRAP_RATE_LIMITED", step, scope: result.scope, product: PRODUCT }, "mfa bootstrap rate limited");
    const error = rateLimitedError(result.retryAfterMs);
    reply.header("retry-after", (error.details as { retryAfterSeconds: number }).retryAfterSeconds);
    return error;
  }

  app.post<{ Body: { email: string; password: string; bootstrapCode: string } }>(
    MFA_BOOTSTRAP_START_URL,
    {
      config: { auth: { public: PUBLIC_START } },
      schema: {
        tags: ["auth"],
        summary: "Primeiro acesso administrativo: abre o cadastro do MFA com senha e código de autorização",
        body: startBodySchema,
        response: { 200: startResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const email = normalizeLoginEmail(request.body.email);
      if (email === null) throw invalidRequest();
      if (!service) throw unavailable();
      const result = await service.start({
        email,
        password: request.body.password,
        bootstrapCode: request.body.bootstrapCode,
        ip: request.ip,
        userAgent: request.headers["user-agent"],
      });
      if (!result.ok) {
        if (result.kind === "rate_limited") throw limited(reply, "start", result);
        if (result.kind === "unavailable") {
          request.log.warn({ code: "MFA_BOOTSTRAP_UNAVAILABLE", step: "start", reason: result.reason, product: PRODUCT }, "mfa bootstrap unavailable");
          throw unavailable();
        }
        request.log.info({ code: "MFA_BOOTSTRAP_REFUSED", step: "start", reason: result.reason, product: PRODUCT }, "mfa bootstrap refused");
        throw invalidStart();
      }
      setMfaChallengeCookie(reply, profile, result.challenge.token, result.challenge.expiresAt);
      request.log.info({ code: "MFA_BOOTSTRAP_STARTED", product: PRODUCT }, "mfa bootstrap enrollment started");
      return {
        enrollment: {
          otpauthUri: result.otpauthUri.reveal(),
          manualEntryKey: result.manualEntryKey.reveal(),
          expiresAt: result.challenge.expiresAt,
          maxAttempts: MFA_CHALLENGE_MAX_ATTEMPTS,
        },
      };
    },
  );

  app.post<{ Body: { code: string } }>(
    MFA_BOOTSTRAP_CONFIRM_URL,
    {
      config: { auth: { public: PUBLIC_CONFIRM } },
      schema: {
        tags: ["auth"],
        summary: "Primeiro acesso administrativo: confirma o autenticador e devolve os códigos de recuperação (não cria sessão)",
        body: confirmBodySchema,
        response: { 200: confirmResponseSchema, ...errorResponses },
      },
    },
    async (request, reply) => {
      noStore(reply);
      if (!service) throw unavailable();
      const cookie = readMfaChallengeCookie(request.headers.cookie, profile);
      const result = await service.confirm({ token: cookie.status === "present" ? cookie.token : null, code: request.body.code, ip: request.ip });
      if (!result.ok) {
        if (result.kind === "rate_limited") throw limited(reply, "confirm", result);
        if (result.kind === "unavailable") {
          request.log.warn({ code: "MFA_BOOTSTRAP_UNAVAILABLE", step: "confirm", reason: result.reason, product: PRODUCT }, "mfa bootstrap unavailable");
          throw unavailable();
        }
        request.log.info({ code: "MFA_BOOTSTRAP_REFUSED", step: "confirm", reason: result.reason, product: PRODUCT }, "mfa bootstrap refused");
        if (result.challengeEnded) clearMfaChallengeCookie(reply, profile);
        throw invalidConfirmation();
      }
      clearMfaChallengeCookie(reply, profile);
      request.log.info({ code: "MFA_BOOTSTRAP_COMPLETED", sessionsRevoked: result.sessionsRevoked, product: PRODUCT }, "mfa bootstrap enrollment completed");
      return { recoveryCodes: result.recoveryCodes.reveal() };
    },
  );
};
