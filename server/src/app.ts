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

export interface BuildAppOptions {
  config: ApiConfig;
  /** Destino alternativo dos logs (testes). Padrão: stdout. */
  logDestination?: LogDestination;
  /** Banco injetado (testes). Ausente: pool real a partir de `config.database`. */
  database?: Database | null;
}

/**
 * Monta a aplicação sem abrir porta. `main.ts` chama `listen`; testes usam `inject`.
 *
 * Novos domínios (auth, vistorias, laudos, pagamentos, webhooks...) entram como
 * plugins em `modules/<dominio>/` registrados abaixo, de preferência sob `/api/v1`.
 */
export async function buildApp({ config, logDestination, database }: BuildAppOptions): Promise<FastifyInstance> {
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

  // Node exige headersTimeout <= requestTimeout; o padrão (60s) excederia 30s.
  app.server.headersTimeout = Math.min(60_000, config.timeouts.requestMs);

  app.addSchema(errorResponseSchema);

  // Antes dos plugins de segurança: até respostas 429 levam o x-request-id.
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
  });

  await registerSecurityHeaders(app);
  const rateLimitPreHandler = await registerRateLimit(app, config.rateLimit);

  registerErrorHandling(app, {
    exposeInternalMessages: config.exposeInternalErrors,
    notFoundPreHandler: rateLimitPreHandler,
  });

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

  if (config.corsOrigins.length > 0) {
    void app.register(cors, {
      origin: config.corsOrigins,
      credentials: true,
      methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      exposedHeaders: ["x-request-id"],
    });
  }

  registerOpenApi(app, config);
  registerDatabase(app, { config, ...(database !== undefined ? { database } : {}) });

  void app.register(healthRoutes, {
    serviceName: SERVICE_NAME,
    version: config.version,
    databaseConfigured: config.database !== null,
    startedAt,
    rateLimitMax: config.rateLimit.healthMax,
  });

  return app;
}
