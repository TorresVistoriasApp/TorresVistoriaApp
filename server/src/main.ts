import { buildApp } from "./app.ts";
import { ConfigError, describeConfig, loadConfig, type ApiConfig } from "./config/env.ts";
import { serializeError } from "./infra/logging/sanitize.ts";
import { createShutdownController, installProcessHandlers } from "./infra/process/lifecycle.ts";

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

  const app = await buildApp({ config });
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
