import { ConfigError } from "./config/env.ts";
import { MigrationManifestError } from "./infra/database/migration-manifest.ts";
import { AdminOutcomeUnknownError, AdminRefusedError, runRemoteAdmin } from "./modules/platform-admin/remote-admin.ts";

/**
 * CLI da administração inicial em production (docs/backend-production-config.md, "Administração inicial").
 *
 * Não lê `.env`: as variáveis, as mesmas de `migrate:remote`, chegam pelo ambiente do processo. Código de saída:
 *   0 → concluído;
 *   1 → recusado ou falhou, e nada foi gravado;
 *   2 → resultado incerto (a conexão caiu durante o COMMIT): execute status antes de repetir.
 */

runRemoteAdmin({ argv: process.argv.slice(2), env: process.env, input: process.stdin, output: process.stdout }).catch((error: unknown) => {
  if (error instanceof AdminOutcomeUnknownError) {
    console.error(error.message);
    process.exitCode = 2;
    return;
  }
  if (error instanceof AdminRefusedError) console.error(`Comando recusado: ${error.message}`);
  else if (error instanceof ConfigError || error instanceof MigrationManifestError) console.error(error.message);
  // Erro inesperado: nenhum detalhe, porque a mensagem poderia citar valores.
  else console.error("Falha inesperada no comando administrativo.");
  process.exitCode = 1;
});
