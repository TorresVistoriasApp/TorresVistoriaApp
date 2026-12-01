import type { FastifyPluginAsync } from "fastify";
import { errorResponseRef } from "../../http/error-response.ts";

export type DatabaseCheck = "not_configured" | "not_checked";

export interface HealthRouteOptions {
  serviceName: string;
  version: string | null;
  databaseConfigured: boolean;
  startedAt: number;
  /** Limite próprio (mais folgado) para monitoramento; ignorado se o rate limit estiver desligado. */
  rateLimitMax: number;
}

export interface HealthResponse {
  status: "ok";
  service: string;
  version: string | null;
  uptimeSeconds: number;
  timestamp: string;
  checks: { database: DatabaseCheck };
}

const healthResponseSchema = {
  type: "object",
  required: ["status", "service", "version", "uptimeSeconds", "timestamp", "checks"],
  properties: {
    status: { type: "string", enum: ["ok"], description: "Processo da API ativo e respondendo." },
    service: { type: "string", examples: ["torres-api"] },
    version: { type: ["string", "null"], description: "Versão publicada, quando informada." },
    uptimeSeconds: { type: "integer", minimum: 0 },
    timestamp: { type: "string", format: "date-time" },
    checks: {
      type: "object",
      required: ["database"],
      properties: {
        database: {
          type: "string",
          enum: ["not_configured", "not_checked"],
          description:
            "Liveness não consulta o banco: `not_checked` indica DATABASE_URL configurada " +
            "(verificada em /health/ready); `not_configured`, ausente.",
        },
      },
    },
  },
} as const;

export type ReadinessDatabaseCheck = "ok" | "unavailable" | "not_configured";

export interface ReadinessResponse {
  status: "ready" | "not_ready";
  checks: { database: ReadinessDatabaseCheck };
}

const readinessResponseSchema = {
  type: "object",
  required: ["status", "checks"],
  properties: {
    status: { type: "string", enum: ["ready", "not_ready"] },
    checks: {
      type: "object",
      required: ["database"],
      properties: {
        database: {
          type: "string",
          enum: ["ok", "unavailable", "not_configured"],
          description:
            "`ok`: SELECT 1 respondeu dentro do prazo. `unavailable`: falhou ou excedeu o prazo. " +
            "`not_configured`: DATABASE_URL ausente.",
        },
      },
    },
  },
} as const;

/**
 * Liveness (`/health`): não consulta dependências; `ok` se o processo atende.
 * Readiness (`/health/ready`): 200 só se o PostgreSQL responder a um `SELECT 1`;
 * caso contrário 503. Nenhum detalhe do erro ou da conexão vai na resposta.
 */
export const healthRoutes: FastifyPluginAsync<HealthRouteOptions> = async (app, options) => {
  app.get(
    "/health/ready",
    {
      config: { rateLimit: { max: options.rateLimitMax } },
      schema: {
        tags: ["system"],
        summary: "Verifica se a API consegue usar o PostgreSQL",
        response: {
          200: readinessResponseSchema,
          503: readinessResponseSchema,
          429: errorResponseRef,
          500: errorResponseRef,
        },
      },
    },
    async (request, reply): Promise<ReadinessResponse> => {
      const database = app.db;
      if (!database) {
        reply.status(503);
        return { status: "not_ready", checks: { database: "not_configured" } };
      }
      try {
        await database.ping();
        return { status: "ready", checks: { database: "ok" } };
      } catch (error) {
        request.log.warn({ err: error }, "readiness check failed");
        reply.status(503);
        return { status: "not_ready", checks: { database: "unavailable" } };
      }
    },
  );

  app.get(
    "/health",
    {
      config: { rateLimit: { max: options.rateLimitMax } },
      schema: {
        tags: ["system"],
        summary: "Verifica se a API está no ar",
        response: {
          200: healthResponseSchema,
          429: errorResponseRef,
          500: errorResponseRef,
        },
      },
    },
    async (): Promise<HealthResponse> => ({
      status: "ok",
      service: options.serviceName,
      version: options.version,
      uptimeSeconds: Math.floor((Date.now() - options.startedAt) / 1000),
      timestamp: new Date().toISOString(),
      checks: { database: options.databaseConfigured ? "not_checked" : "not_configured" },
    }),
  );
};
