import pg from "pg";
import { ConfigError, loadRecoveryConfig, SERVICE_NAME, type RecoveryConfig } from "./config/env.ts";
import { buildRemoteClientConfig, safeErrorCode } from "./infra/database/remote-migrations.ts";
import { createFileBackupStore } from "./infra/backup/file-backup-store.ts";
import { createJobLogger } from "./infra/logging/job-logger.ts";
import { createObjectStore } from "./infra/storage/r2-photo-storage.ts";
import { checkFiles, restoreMissingFiles, type RecoveryClient } from "./modules/vistoria/recovery/file-recovery.ts";

/**
 * Recuperação dos arquivos depois de restaurar o banco (docs/backup-recovery.md). Comando manual.
 *
 *   node dist/recovery.js check           compara banco e arquivos; não grava nada
 *   node dist/recovery.js restore-files   traz do backup só o que o banco espera e falta; repetir é seguro
 *
 * Nunca apaga. Saída: 0 sem divergência · 1 não executou · 2 há itens no relatório.
 */
const logger = createJobLogger(`${SERVICE_NAME}-recovery`);

async function main(args: string[]): Promise<number> {
  const [command] = args;
  if (args.length !== 1 || (command !== "check" && command !== "restore-files")) {
    logger.error({ code: "RECOVERY_USAGE" }, "use: recovery check | restore-files");
    return 1;
  }
  let config: RecoveryConfig;
  try {
    config = loadRecoveryConfig(process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    logger.error({ code: "RECOVERY_CONFIG_INVALID", issues: error.issues }, "configuração da recuperação inválida");
    return 1;
  }
  const client = new pg.Client({ ...buildRemoteClientConfig(config.database), application_name: `${SERVICE_NAME}-recovery` });
  client.on("error", () => undefined);
  await client.connect();
  try {
    const deps = { client: client as unknown as RecoveryClient, storage: createObjectStore({ config: config.storage }), logger };
    const summary =
      command === "check" ? await checkFiles(deps) : await restoreMissingFiles({ ...deps, backup: createFileBackupStore(createObjectStore({ config: config.destination }), config.keys) });
    return summary.status === "ok" || summary.status === "completed" ? 0 : 2;
  } finally {
    await client.end();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  // Só o código: a mensagem do driver ou da CA pode citar host, papel ou caminho.
  logger.error({ code: "RECOVERY_FAILED", failure: (error as { code?: unknown } | null)?.code === undefined ? "unexpected" : safeErrorCode(error) }, "recuperação não executada");
  process.exitCode = 1;
}
