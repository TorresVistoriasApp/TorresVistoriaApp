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
            "Nenhuma verificação real de banco é feita nesta versão: `not_checked` indica " +
            "DATABASE_URL configurada mas não testada; `not_configured`, ausente.",
        },
      },
    },
  },
} as const;

/**
 * Liveness da API. Não consulta dependências externas: responde `ok` se o
 * processo está atendendo requisições. Checks reais (banco) virão em `/health/ready`.
 */
export const healthRoutes: FastifyPluginAsync<HealthRouteOptions> = async (app, options) => {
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
