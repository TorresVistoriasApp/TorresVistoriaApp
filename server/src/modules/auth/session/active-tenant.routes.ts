import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { SessionConfig } from "../../../config/env.ts";
import { errorResponseRef } from "../../../http/error-response.ts";
import { createRouteLimiter, type RequestLimiter } from "../../../http/security.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { issueSessionCookie, requireSession } from "../auth-plugin.ts";
import { TENANT_ROLES } from "../principal/load-principal.ts";
import type { SessionService } from "./session-service.ts";

/**
 * P1.3.6.2 — rotas HTTP de seleção da empresa ativa (só a camada HTTP).
 *
 * Toda regra de negócio está em `SessionService.listSelectableTenants` e
 * `SessionService.switchActiveTenant` (P1.3.6.1): elegibilidade, rotação do
 * token, revogação `tenant_changed` e auditoria `tenant_switched`, atômicas no
 * PostgreSQL. Aqui só: política de rota, validação do corpo, resposta e cookie.
 *
 * Política: `requireSession: { reason }` (não `requirePrincipal`): sem empresa
 * ativa, `loadPrincipal` recusa a identidade (`tenant_not_selected`), então a
 * seleção só pode exigir a sessão. O CSRF do mecanismo existente vale para o
 * PUT (método mutável) antes de qualquer acesso à sessão.
 *
 * `tenantId` no corpo do PUT é a ÚNICA entrada de empresa aceita do cliente em
 * toda a API (exceção explícita do teste de arquitetura). Ele só escolhe entre
 * as empresas em que a conta da sessão tem vínculo; conta, sessão e papel nunca
 * vêm do cliente.
 */

export interface ActiveTenantRouteOptions {
  /** `null` sem banco: as rotas respondem 503 (o plugin de autenticação já recusa antes). */
  sessions: SessionService | null;
  sessionConfig: SessionConfig;
}

export const LIST_TENANTS_URL = "/api/v1/vistoria/session/tenants";
export const SWITCH_TENANT_URL = "/api/v1/vistoria/session/active-tenant";

const SESSION_ONLY = {
  reason: "seleção de empresa: sem empresa ativa ainda não existe identidade de negócio (tenant_not_selected)",
} as const;

const selectableTenantSchema = {
  type: "object",
  required: ["tenantId", "role", "displayName"],
  additionalProperties: false,
  properties: {
    tenantId: { type: "string", format: "uuid" },
    role: { type: "string", enum: [...TENANT_ROLES] },
    // P1.4.3.1: `tenancy.tenants.display_name`; sempre presente, `null` quando a empresa ainda não tem nome.
    displayName: { type: ["string", "null"], maxLength: 200 },
  },
} as const;

const listResponseSchema = {
  type: "object",
  required: ["tenants"],
  additionalProperties: false,
  properties: { tenants: { type: "array", items: selectableTenantSchema } },
} as const;

/** Só `tenantId`: qualquer outro campo (accountId, sessionId, role...) é recusado com 400. */
const switchBodySchema = {
  type: "object",
  required: ["tenantId"],
  // `propertyNames` em vez de `additionalProperties: false`: com o `removeAdditional`
  // padrão do Fastify, campos extras seriam removidos em silêncio; aqui são recusados.
  propertyNames: { enum: ["tenantId"] },
  properties: { tenantId: { type: "string", format: "uuid" } },
} as const;

/** A nova sessão, sem token, hash nem identificadores internos. */
const switchResponseSchema = {
  type: "object",
  required: ["session"],
  additionalProperties: false,
  properties: {
    session: {
      type: "object",
      required: ["activeTenantId", "idleExpiresAt", "absoluteExpiresAt"],
      additionalProperties: false,
      properties: {
        activeTenantId: { type: "string", format: "uuid" },
        idleExpiresAt: { type: "string", format: "date-time" },
        absoluteExpiresAt: { type: "string", format: "date-time" },
      },
    },
  },
} as const;

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };

/**
 * Limites ADICIONAIS da troca de empresa (P1.3.6.3), além do limite geral
 * (que já roda antes da autenticação). Cada troca revoga uma sessão, cria a
 * sucessora e grava auditoria; uso legítimo é raro (o usuário escolhe uma
 * empresa e trabalha nela).
 *
 * - Por SESSÃO LÓGICA: 10/min. Chave = `familyId` da sessão já validada pelo
 *   servidor (nunca token, nunca dado do cliente). Não se usa o hash do token
 *   porque cada troca bem-sucedida ROTACIONA o token: um contador por hash
 *   recomeçaria do zero a cada troca e não limitaria uma sequência de trocas.
 *   A família sobrevive às rotações e identifica a mesma sessão de login.
 * - Por IP: 30/min, independente do anterior: limita quem abre várias sessões
 *   e ainda acomoda vários usuários legítimos atrás do mesmo NAT.
 * Contam todas as tentativas que passaram pela autenticação e pelo CSRF
 * (inclusive corpo inválido e empresa não selecionável).
 */
export const SWITCH_LIMITS = {
  perSession: { max: 10, timeWindowMs: 60_000 },
  perIp: { max: 30, timeWindowMs: 60_000 },
} as const;

/** Chave do limite por sessão: só o identificador da família (validado pelo servidor). */
export function switchSessionKey(request: FastifyRequest): string {
  return `troca-empresa:familia:${request.auth?.session?.familyId ?? "sem-sessao"}`;
}

const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");
/** Mesma resposta para empresa inexistente, de outra conta, suspensa, cancelada ou sem vínculo ativo. */
const notSelectable = () => new HttpError(404, "TENANT_NOT_SELECTABLE", "Empresa indisponível para seleção.");

export const activeTenantRoutes: FastifyPluginAsync<ActiveTenantRouteOptions> = async (app, options) => {
  // Hooks DE ROTA: rodam depois do CSRF e da sessão (hooks da aplicação). Por IP primeiro (mais barato de explicar no 429).
  const switchLimiters = [
    createRouteLimiter(app, SWITCH_LIMITS.perIp),
    createRouteLimiter(app, { ...SWITCH_LIMITS.perSession, key: switchSessionKey }),
  ].filter((limiter): limiter is RequestLimiter => limiter !== null);

  app.get(
    LIST_TENANTS_URL,
    {
      config: { auth: { requireSession: SESSION_ONLY } },
      schema: {
        tags: ["session"],
        summary: "Lista as empresas que a conta da sessão pode selecionar",
        response: { 200: listResponseSchema, ...errorResponses },
      },
    },
    async (request) => {
      const session = requireSession(request);
      if (!options.sessions) throw unavailable();
      return { tenants: await options.sessions.listSelectableTenants(session) };
    },
  );

  app.put<{ Body: { tenantId: string } }>(
    SWITCH_TENANT_URL,
    {
      config: { auth: { requireSession: SESSION_ONLY } },
      ...(switchLimiters.length > 0 ? { onRequest: switchLimiters } : {}),
      schema: {
        tags: ["session"],
        summary: "Troca a empresa ativa da sessão (novo token no cookie)",
        body: switchBodySchema,
        response: { 200: switchResponseSchema, 404: errorResponseRef, 429: errorResponseRef, ...errorResponses },
      },
    },
    async (request, reply) => {
      const session = requireSession(request);
      if (!options.sessions) throw unavailable();
      const issued = await options.sessions.switchActiveTenant(session, request.body.tenantId);
      if (!issued) {
        // Motivo não distinguido de propósito (nem no log): nada revela se a empresa existe.
        request.log.info({ code: "TENANT_NOT_SELECTABLE", product: session.product }, "active tenant switch refused");
        throw notSelectable();
      }
      issueSessionCookie(reply, options.sessionConfig, issued);
      request.log.info({ code: "ACTIVE_TENANT_SWITCHED", product: session.product }, "active tenant switched");
      return {
        session: {
          activeTenantId: issued.principal.activeTenantId!,
          idleExpiresAt: issued.principal.idleExpiresAt,
          absoluteExpiresAt: issued.principal.absoluteExpiresAt,
        },
      };
    },
  );
};
