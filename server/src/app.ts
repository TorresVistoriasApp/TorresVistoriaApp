import cors from "@fastify/cors";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import { SERVICE_NAME, type ApiConfig } from "./config/env.ts";
import { registerErrorHandling } from "./http/error-handler.ts";
import { errorResponseSchema } from "./http/error-response.ts";
import { registerOpenApi } from "./http/openapi.ts";
import { registerRateLimit, registerSecurityHeaders } from "./http/security.ts";
import {
  buildLoggerOptions,
  pathWithoutQuery,
  resolveRequestId,
  type LogDestination,
} from "./infra/logging/logger.ts";
import { createTrustedPeerMatcher } from "./infra/http/trusted-proxy.ts";
import { registerDatabase } from "./infra/database/database-plugin.ts";
import type { Database } from "./infra/database/postgres.ts";
import { healthRoutes } from "./modules/health/health.routes.ts";
import { registerAuth } from "./modules/auth/auth-plugin.ts";
import { corsOptionsFor, hasCorsOrigins } from "./modules/auth/http/cors-policy.ts";
import { createPrincipalLoader, type PrincipalLoader } from "./modules/auth/principal/load-principal.ts";
import { registerRouteAuthValidation } from "./modules/auth/route-auth-policy.ts";
import { activeTenantRoutes } from "./modules/auth/session/active-tenant.routes.ts";
import { createSessionService, type SessionService } from "./modules/auth/session/session-service.ts";

export interface BuildAppOptions {
  config: ApiConfig;
  /** Destino alternativo dos logs (testes). Padrão: stdout. */
  logDestination?: LogDestination;
  /** Banco injetado (testes). Ausente: pool real a partir de `config.database`. */
  database?: Database | null;
  /** Serviço de sessão injetado (testes). Ausente: criado sobre `app.db` (ou nenhum, sem banco). */
  sessions?: SessionService | null;
  /** Resolução de identidade injetada (testes). Ausente: criada sobre `app.db` (ou nenhuma, sem banco). */
  principals?: PrincipalLoader | null;
}

/**
 * Monta a aplicação sem abrir porta. `main.ts` chama `listen`; testes usam `inject`.
 *
 * Novos domínios (auth, vistorias, laudos, pagamentos, webhooks...) entram como
 * plugins em `modules/<dominio>/` registrados abaixo, de preferência sob `/api/v1`.
 */
export async function buildApp({
  config,
  logDestination,
  database,
  sessions,
  principals,
}: BuildAppOptions): Promise<FastifyInstance> {
  const startedAt = Date.now();
  const isTrustedPeer = createTrustedPeerMatcher(config.trustProxy);

  const app = Fastify({
    logger: buildLoggerOptions(config, logDestination),
    // Log padrão por requisição desligado: o hook onResponse emite uma linha enxuta.
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: "requestId" }),
    requestIdHeader: false,
    // x-request-id externo só de proxy confiável: o par imediato do socket precisa estar na faixa.
    genReqId: (request) =>
      resolveRequestId(
        request.headers["x-request-id"],
        config.trustRequestId && isTrustedPeer(request.socket?.remoteAddress),
      ),
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
    return503OnClosing: true,
    // Timeouts: ver TimeoutConfig em config/env.ts e server/.env.example.
    requestTimeout: config.timeouts.requestMs,
    handlerTimeout: config.timeouts.handlerMs,
    keepAliveTimeout: config.timeouts.keepAliveMs,
    connectionTimeout: config.timeouts.connectionMs,
    // Em "idle", close() derruba conexões keep-alive ociosas; as ativas terminam.
    forceCloseConnections: "idle",
  });

  // PRIMEIRO de tudo: validação de autenticação de toda rota registrada depois
  // daqui (CORS, documentação, saúde, produtos). Ver route-auth-policy.ts.
  registerRouteAuthValidation(app, { environment: config.env });

  // Node exige headersTimeout <= requestTimeout; o padrão (60s) excederia 30s.
  app.server.headersTimeout = Math.min(60_000, config.timeouts.requestMs);

  app.addSchema(errorResponseSchema);

  // Antes dos plugins de segurança: até respostas 429 levam o x-request-id.
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  await registerSecurityHeaders(app);
  // Limite geral como hook `onRequest` da aplicação, ANTES de CORS e autenticação
  // (P1.3.6.3): cobre também 404, então o 404 não precisa de preHandler próprio.
  await registerRateLimit(app, config.rateLimit);

  registerErrorHandling(app, { exposeInternalMessages: config.exposeInternalErrors });

  app.addHook("onResponse", async (request, reply) => {
    request.log.info(
      {
        method: request.method,
        path: pathWithoutQuery(request.url),
        statusCode: reply.statusCode,
        responseTimeMs: Math.round(reply.elapsedTime),
      },
      "request completed",
    );
  });

  // CORS por produto, coerente com as allowlists do CSRF (ver modules/auth/http/cors-policy.ts).
  // `await`: o hook do CORS fica registrado ANTES do de sessão/CSRF, então respostas
  // 401/403 para uma origem liberada também levam os cabeçalhos CORS (o front
  // consegue ler o status) e o preflight é respondido antes da autenticação.
  if (hasCorsOrigins(config)) {
    await app.register(cors, {
      delegator: (request, callback) => callback(null, corsOptionsFor(config, request)),
    });
  }

  registerOpenApi(app, config);
  registerDatabase(app, { config, ...(database !== undefined ? { database } : {}) });

  // Sessões e CSRF: antes das rotas, para validar a configuração de cada uma no registro.
  // Mesma instância do serviço de sessão para o plugin e para as rotas de sessão.
  const sessionService =
    sessions !== undefined ? sessions : app.db ? createSessionService({ db: app.db, config: config.session }) : null;
  registerAuth(app, {
    config: config.session,
    environment: config.env,
    sessions: sessionService,
    principals: principals !== undefined ? principals : app.db ? createPrincipalLoader({ db: app.db }) : null,
  });

  // Seleção da empresa ativa (P1.3.6.2): GET/PUT sob /api/v1/vistoria/session.
  void app.register(activeTenantRoutes, { sessions: sessionService, sessionConfig: config.session });

  void app.register(healthRoutes, {
    serviceName: SERVICE_NAME,
    version: config.version,
    databaseConfigured: config.database !== null,
    startedAt,
    rateLimitMax: config.rateLimit.healthMax,
  });

  return app;
}
