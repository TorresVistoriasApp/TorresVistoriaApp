import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { SessionConfig } from "../../../config/env.ts";
import { errorResponseRef } from "../../../http/error-response.ts";
import { rateLimitedError } from "../../../http/security.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { expireSessionCookie, issueSessionCookie } from "../auth-plugin.ts";
import { clearMfaChallengeCookie, mfaChallengeCookieProfile, readMfaChallengeCookie, setMfaChallengeCookie } from "../http/mfa-challenge-cookie.ts";
import { readSessionCookie, sessionCookieProfile } from "../http/session-cookie.ts";
import type { MfaLoginService } from "../mfa/mfa-login-service.ts";
import { MAX_PASSWORD_BYTES } from "../password/password-hasher.ts";
import { TENANT_ROLES, type PrincipalLoader, type TenantRole } from "../principal/load-principal.ts";
import type { AuthProduct } from "../products.ts";
import { assertExpectedSession, readExpectedSession } from "../session/expected-session.ts";
import type { SessionPrincipal, SessionService } from "../session/session-service.ts";
import { MAX_EMAIL_LENGTH, normalizeLoginEmail, type LoginService } from "./login-service.ts";

/**
 * P1.4.1 — login por senha, logout e sessão atual do Torres Vistoria (camada HTTP).
 *
 * Políticas (route-auth-policy.ts):
 * - login: `public` (ainda não há sessão), com CSRF obrigatório (método mutável,
 *   rota sem isenção) ANTES de qualquer acesso ao banco.
 * - logout: `public`, com CSRF. Não usa `requireSession` de propósito: logout
 *   repetido, com sessão já revogada/expirada ou sem cookie responde sempre
 *   204 e apaga o cookie (idempotente), em vez de 401.
 * - sessão atual: `public` (GET). Responde `{ authenticated: false }` quando
 *   não há sessão válida, em vez de 401, para o frontend sondar o estado.
 *
 * Nenhuma resposta contém token, hash, cookie, e-mail, `accountId`,
 * `sessionId`, `familyId` ou `membershipId`.
 */

export interface AuthRouteOptions {
  /** `null` sem banco: login/logout com cookie respondem 503. */
  login: LoginService | null;
  sessions: SessionService | null;
  principals: PrincipalLoader | null;
  sessionConfig: SessionConfig;
  /** P1.5.2.4: segundo fator do login. `null` sem banco: a verificação responde 503. */
  mfa?: MfaLoginService | null;
}

export const LOGIN_URL = "/api/v1/vistoria/auth/login";
/** P1.5.2.4: conclui o login de conta com MFA (cookie do desafio + código). */
export const MFA_VERIFY_URL = "/api/v1/vistoria/auth/mfa/verify";
export const LOGOUT_URL = "/api/v1/vistoria/auth/logout";
export const CURRENT_SESSION_URL = "/api/v1/vistoria/session";

const PRODUCT: AuthProduct = "vistoria";

const PUBLIC_LOGIN = { reason: "login por senha: cria a sessão; ainda não existe sessão a exigir" } as const;
const PUBLIC_LOGOUT = { reason: "logout idempotente: sessão ausente, revogada ou expirada também responde 204 e apaga o cookie" } as const;
const PUBLIC_SESSION = { reason: "sessão atual: informa autenticado ou não autenticado sem responder 401" } as const;
const PUBLIC_MFA_VERIFY = {
  reason: "segundo fator do login: ainda não existe sessão; a conta vem do desafio emitido após a senha certa (cookie HttpOnly)",
} as const;

/** Exatamente UM: código TOTP ou código de recuperação. Qualquer outro campo é recusado (400). */
const mfaVerifyBodySchema = {
  type: "object",
  minProperties: 1,
  maxProperties: 1,
  propertyNames: { enum: ["code", "recoveryCode"] },
  properties: {
    code: { type: "string", minLength: 1, maxLength: 16 },
    recoveryCode: { type: "string", minLength: 1, maxLength: 64 },
  },
} as const;

/** Login de conta com MFA ativo: sem sessão ainda; o desafio vai no cookie HttpOnly (nunca no corpo). */
const mfaRequiredSchema = {
  type: "object",
  required: ["authenticated", "mfaRequired", "mfaExpiresAt"],
  additionalProperties: false,
  properties: {
    authenticated: { type: "boolean", enum: [false] },
    mfaRequired: { type: "boolean", enum: [true] },
    mfaExpiresAt: { type: "string", format: "date-time" },
  },
} as const;

/** Só `email` e `password`; qualquer outro campo é recusado com 400 (não removido em silêncio). */
const loginBodySchema = {
  type: "object",
  required: ["email", "password"],
  propertyNames: { enum: ["email", "password"] },
  properties: {
    email: { type: "string", minLength: 3, maxLength: MAX_EMAIL_LENGTH },
    // Caracteres; o limite em bytes UTF-8 é do hasher (MAX_PASSWORD_BYTES).
    password: { type: "string", minLength: 1, maxLength: MAX_PASSWORD_BYTES },
  },
} as const;

/**
 * Logout: corpo JSON vazio (`{}`). O CSRF existente exige `Content-Type:
 * application/json` em todo método mutável, e o Fastify recusa corpo JSON
 * vazio; por isso o contrato é `{}`, sem nenhum campo aceito.
 */
const logoutBodySchema = { type: "object", maxProperties: 0 } as const;

const nullableUuid ={ type: ["string", "null"], format: "uuid" } as const;

/** Estado da sessão exposto ao frontend (mesmo formato no login e na sessão atual). */
const sessionViewSchema = {
  type: "object",
  required: ["authenticated"],
  additionalProperties: false,
  properties: {
    authenticated: { type: "boolean" },
    principalType: { type: "string", enum: ["PLATFORM_ADMIN", "TENANT_MEMBER"] },
    activeTenantId: nullableUuid,
    role: { type: ["string", "null"], enum: [...TENANT_ROLES, null] },
    tenantSelectionRequired: { type: "boolean" },
    mfaVerified: { type: "boolean" },
    idleExpiresAt: { type: "string", format: "date-time" },
    absoluteExpiresAt: { type: "string", format: "date-time" },
  },
} as const;

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };

export type SessionView =
  | { authenticated: false }
  | {
      authenticated: true;
      principalType: "PLATFORM_ADMIN" | "TENANT_MEMBER";
      activeTenantId: string | null;
      role: TenantRole | null;
      tenantSelectionRequired: boolean;
      mfaVerified: boolean;
      idleExpiresAt: Date;
      absoluteExpiresAt: Date;
    };

const UNAUTHENTICATED: SessionView = Object.freeze({ authenticated: false });

function viewOf(
  session: SessionPrincipal,
  identity: { principalType: "PLATFORM_ADMIN" | "TENANT_MEMBER"; activeTenantId: string | null; role: TenantRole | null; tenantSelectionRequired: boolean },
): SessionView {
  return {
    authenticated: true,
    principalType: identity.principalType,
    activeTenantId: identity.activeTenantId,
    role: identity.role,
    tenantSelectionRequired: identity.tenantSelectionRequired,
    mfaVerified: session.mfaVerifiedAt !== null,
    idleExpiresAt: session.idleExpiresAt,
    absoluteExpiresAt: session.absoluteExpiresAt,
  };
}

const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");
/** Mesma resposta para TODA falha de credencial (conta, senha, status, papel, MFA, vínculo). */
const invalidCredentials = () => new HttpError(401, "INVALID_CREDENTIALS", "E-mail ou senha inválidos.");
const invalidRequest = () => new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.");
/** Mesma resposta para TODA falha do segundo fator (código, desafio expirado/ausente/esgotado, conta). */
const invalidMfa = () => new HttpError(401, "MFA_INVALID", "Código inválido ou verificação expirada. Faça login novamente se necessário.");

/** Respostas de autenticação nunca são armazenadas por caches. */
function noStore(reply: FastifyReply): void {
  reply.header("cache-control", "no-store");
}

function presentToken(request: FastifyRequest, config: SessionConfig) {
  return readSessionCookie(request.headers.cookie, sessionCookieProfile(config, PRODUCT).name);
}

export const authRoutes: FastifyPluginAsync<AuthRouteOptions> = async (app, options) => {
  const { sessionConfig } = options;

  app.post<{ Body: { email: string; password: string } }>(
    LOGIN_URL,
    {
      config: { auth: { public: PUBLIC_LOGIN } },
      schema: {
        tags: ["auth"],
        summary: "Login por e-mail e senha (cria a sessão e entrega o cookie)",
        body: loginBodySchema,
        response: { 200: { anyOf: [sessionViewSchema, mfaRequiredSchema] }, 429: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const email = normalizeLoginEmail(request.body.email);
      if (email === null) throw invalidRequest();
      if (!options.login) throw unavailable();

      const cookie = presentToken(request, sessionConfig);
      const result = await options.login.login({
        product: PRODUCT,
        email,
        password: request.body.password,
        ip: request.ip,
        previousToken: cookie.status === "present" ? cookie.token : null,
        userAgent: request.headers["user-agent"],
      });

      if (!result.ok && result.kind === "mfa_required") {
        // P1.5.2.4: senha certa, MFA ativo. Nenhuma sessão; o desafio vai no cookie HttpOnly (D1, D9).
        setMfaChallengeCookie(reply, mfaChallengeCookieProfile(sessionConfig, PRODUCT), result.challenge.token, result.challenge.expiresAt);
        request.log.info({ code: "LOGIN_MFA_REQUIRED", rehash: result.rehash, product: PRODUCT }, "login requires mfa");
        return { authenticated: false, mfaRequired: true, mfaExpiresAt: result.challenge.expiresAt };
      }

      if (!result.ok) {
        if (result.kind === "rate_limited") {
          request.log.info({ code: "LOGIN_RATE_LIMITED", scope: result.scope, product: PRODUCT }, "login rate limited");
          const error = rateLimitedError(result.retryAfterMs);
          reply.header("retry-after", (error.details as { retryAfterSeconds: number }).retryAfterSeconds);
          throw error;
        }
        if (result.kind === "unavailable") {
          request.log.warn({ code: "LOGIN_UNAVAILABLE", reason: result.reason, product: PRODUCT }, "login unavailable");
          throw unavailable();
        }
        // Só o código do motivo: nunca e-mail, senha, hash ou identificadores.
        request.log.info({ code: "LOGIN_FAILED", reason: result.reason, product: PRODUCT }, "login failed");
        throw invalidCredentials();
      }

      issueSessionCookie(reply, sessionConfig, result.issued);
      request.log.info(
        {
          code: "LOGIN_SUCCEEDED",
          principalType: result.identity.principalType,
          tenantSelectionRequired: result.identity.tenantSelectionRequired,
          previousSessionRevoked: result.previousRevoked,
          rehash: result.rehash,
          product: PRODUCT,
        },
        "login succeeded",
      );
      return viewOf(result.issued.principal, result.identity);
    },
  );

  app.post<{ Body: { code?: string; recoveryCode?: string } }>(
    MFA_VERIFY_URL,
    {
      config: { auth: { public: PUBLIC_MFA_VERIFY } },
      schema: {
        tags: ["auth"],
        summary: "Segundo fator do login (código TOTP ou de recuperação): cria a sessão e entrega o cookie",
        body: mfaVerifyBodySchema,
        response: { 200: sessionViewSchema, 429: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      noStore(reply);
      if (!options.mfa) throw unavailable();
      const challengeProfile = mfaChallengeCookieProfile(sessionConfig, PRODUCT);
      const challenge = readMfaChallengeCookie(request.headers.cookie, challengeProfile);
      const session = presentToken(request, sessionConfig);
      const body = request.body;
      const result = await options.mfa.verify({
        product: PRODUCT,
        token: challenge.status === "present" ? challenge.token : null,
        proof: typeof body.code === "string" ? { type: "totp", code: body.code } : { type: "recovery_code", code: body.recoveryCode ?? "" },
        ip: request.ip,
        previousToken: session.status === "present" ? session.token : null,
      });

      if (!result.ok) {
        if (result.kind === "rate_limited") {
          request.log.info({ code: "MFA_LOGIN_RATE_LIMITED", scope: result.scope, product: PRODUCT }, "mfa login rate limited");
          const error = rateLimitedError(result.retryAfterMs);
          reply.header("retry-after", (error.details as { retryAfterSeconds: number }).retryAfterSeconds);
          throw error;
        }
        if (result.kind === "unavailable") {
          request.log.warn({ code: "MFA_LOGIN_UNAVAILABLE", reason: result.reason, product: PRODUCT }, "mfa login unavailable");
          throw unavailable();
        }
        // Só o código do motivo: nunca código digitado, token ou identificadores.
        request.log.info({ code: "MFA_LOGIN_FAILED", reason: result.reason, product: PRODUCT }, "mfa login failed");
        if (result.challengeEnded) clearMfaChallengeCookie(reply, challengeProfile);
        throw invalidMfa();
      }

      issueSessionCookie(reply, sessionConfig, result.issued);
      clearMfaChallengeCookie(reply, challengeProfile);
      request.log.info(
        { code: "MFA_LOGIN_SUCCEEDED", method: result.method, principalType: result.identity.principalType, previousSessionRevoked: result.previousRevoked, product: PRODUCT },
        "mfa login succeeded",
      );
      return viewOf(result.issued.principal, result.identity);
    },
  );

  app.post(
    LOGOUT_URL,
    {
      config: { auth: { public: PUBLIC_LOGOUT } },
      schema: {
        tags: ["auth"],
        summary: "Encerra a sessão atual (só ela) e apaga o cookie",
        body: logoutBodySchema,
        response: { 204: { type: "null", description: "Sessão encerrada (ou já inexistente)." }, 409: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      noStore(reply);
      const cookie = presentToken(request, sessionConfig);
      if (cookie.status === "present") {
        if (!options.login) throw unavailable();
        // Rota pública: o plugin não confere a sessão esperada. Sem isto, "Sair" numa aba antiga encerraria a
        // sessão de quem entrou por outra aba. Sessão já inválida segue para o 204 de sempre.
        if (readExpectedSession(request.headers) !== null) {
          if (!options.sessions) throw unavailable();
          const current = await options.sessions.resolveSession(PRODUCT, cookie.token);
          if (current.ok) assertExpectedSession(request, current.principal);
        }
        const revoked = await options.login.logout(PRODUCT, cookie.token);
        request.log.info({ code: revoked ? "LOGOUT" : "LOGOUT_NO_ACTIVE_SESSION", product: PRODUCT }, "logout");
      } else {
        request.log.info({ code: "LOGOUT_NO_ACTIVE_SESSION", cookie: cookie.status, product: PRODUCT }, "logout");
      }
      // Sempre: o cookie (presente, malformado, duplicado ou já inválido) é apagado com os mesmos atributos.
      expireSessionCookie(reply, sessionConfig, PRODUCT);
      return reply.code(204).send();
    },
  );

  app.get(
    CURRENT_SESSION_URL,
    {
      config: { auth: { public: PUBLIC_SESSION } },
      schema: {
        tags: ["session"],
        summary: "Estado da sessão atual (sem token nem identificadores internos)",
        response: { 200: sessionViewSchema, ...errorResponses },
      },
    },
    async (request, reply): Promise<SessionView> => {
      noStore(reply);
      const cookie = presentToken(request, sessionConfig);
      if (cookie.status === "absent") return UNAUTHENTICATED;
      if (cookie.status !== "present") {
        request.log.info({ code: "SESSION_REJECTED", reason: cookie.status, product: PRODUCT }, "session rejected");
        expireSessionCookie(reply, sessionConfig, PRODUCT);
        return UNAUTHENTICATED;
      }
      if (!options.sessions || !options.principals) throw unavailable();

      const resolved = await options.sessions.resolveSession(PRODUCT, cookie.token);
      if (!resolved.ok) {
        request.log.info({ code: "SESSION_REJECTED", reason: resolved.reason, product: PRODUCT }, "session rejected");
        // Substituída (rotação, troca de empresa, novo login): o navegador pode já ter o token novo no mesmo cookie.
        if (resolved.reason !== "rotated") expireSessionCookie(reply, sessionConfig, PRODUCT);
        return UNAUTHENTICATED;
      }
      const session = resolved.principal;

      // Identidade SEMPRE pelo banco (inclusive a regra de MFA de PLATFORM_ADMIN em production).
      const loaded = await options.principals.loadPrincipal(session);
      if (loaded.ok) {
        const principal = loaded.principal;
        return principal.type === "TENANT_MEMBER"
          ? viewOf(session, { principalType: "TENANT_MEMBER", activeTenantId: principal.tenantId, role: principal.role, tenantSelectionRequired: false })
          : viewOf(session, { principalType: "PLATFORM_ADMIN", activeTenantId: null, role: null, tenantSelectionRequired: false });
      }
      if (loaded.reason === "tenant_not_selected") {
        return viewOf(session, { principalType: "TENANT_MEMBER", activeTenantId: null, role: null, tenantSelectionRequired: true });
      }
      // Sessão válida sem identidade (vínculo suspenso, MFA exigido...): não autenticado, cookie mantido (como no plugin).
      request.log.info({ code: "PRINCIPAL_REJECTED", reason: loaded.reason, product: PRODUCT }, "principal rejected");
      return UNAUTHENTICATED;
    },
  );
};
