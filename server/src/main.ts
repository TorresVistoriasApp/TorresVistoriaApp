import type { FastifyInstance } from "fastify";
import { ConfigError, describeConfig, loadConfig, type ApiConfig } from "./config/env.ts";
import { RequiredSchemaRejectedError } from "./infra/database/required-schema-guard.ts";
import { RuntimeRoleRejectedError } from "./infra/database/runtime-role-guard.ts";
import { serializeError } from "./infra/logging/sanitize.ts";
import { createShutdownController, installProcessHandlers } from "./infra/process/lifecycle.ts";
import { prepareApi } from "./startup.ts";

/** Ponto de entrada do processo: único lugar que lê `process.env`. */
async function main(): Promise<void> {
  let config: ApiConfig;
  try {
    config = loadConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      // As mensagens de ConfigError nunca contêm valores das variáveis.
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  // P1.5.1: monta, prepara e verifica o papel de banco da API ANTES de escutar (falha fechada).
  let app: FastifyInstance;
  try {
    app = await prepareApi(config);
  } catch (error) {
    if (error instanceof RuntimeRoleRejectedError || error instanceof RequiredSchemaRejectedError) {
      // Mensagem só com as categorias; o log estruturado já foi emitido por prepareApi.
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }
  const controller = createShutdownController({
    app,
    exit: (code) => process.exit(code),
    timeoutMs: config.timeouts.shutdownMs,
  });
  installProcessHandlers(process, controller);

  await app.listen({ host: config.host, port: config.port });
  app.log.info(describeConfig(config), "api started");
}

main().catch((error: unknown) => {
  console.error("Falha ao iniciar a API.", JSON.stringify(serializeError(error)));
  process.exit(1);
});
