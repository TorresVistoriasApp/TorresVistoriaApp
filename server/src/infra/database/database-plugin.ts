import type { FastifyInstance } from "fastify";
import type { ApiConfig } from "../../config/env.ts";
import { createPostgresDatabase, type Database } from "./postgres.ts";

declare module "fastify" {
  interface FastifyInstance {
    /** Acesso ao PostgreSQL. `null` quando DATABASE_URL não está configurada. */
    db: Database | null;
  }
}

export interface DatabasePluginOptions {
  config: ApiConfig;
  /** Banco injetado (testes). Quando ausente, cria o pool real a partir da config. */
  database?: Database | null;
}

/**
 * Integra o banco ao ciclo de vida do Fastify (na instância raiz):
 * - `app.db` disponível para os módulos;
 * - `onReady`: um `SELECT 1` informativo — banco fora do ar NÃO impede a
 *   subida; a prontidão é exposta em /health/ready;
 * - `onClose`: fecha o pool (o prazo total do shutdown é do lifecycle).
 */
export function registerDatabase(app: FastifyInstance, options: DatabasePluginOptions): void {
  const database =
    options.database !== undefined
      ? options.database
      : options.config.database
        ? createPostgresDatabase(options.config.database, { logger: app.log })
        : null;

  app.decorate("db", database);
  if (!database) return;

  if (options.config.env === "production" && options.config.database?.tls === "unspecified") {
    app.log.warn({}, "DATABASE_TLS não definido em production; defina verify (recomendado) ou disable");
  }

  app.addHook("onReady", async () => {
    try {
      await database.ping();
      app.log.info({}, "database reachable");
    } catch (error) {
      app.log.warn({ err: error }, "database unavailable at startup; /health/ready will report not_ready");
    }
  });

  app.addHook("onClose", async () => {
    await database.close();
    app.log.info({}, "database pool closed");
  });
}
