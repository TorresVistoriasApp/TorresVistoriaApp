import { ConfigError, loadFileBackupConfig, SERVICE_NAME, type FileBackupConfig } from "./config/env.ts";
import { createFileBackupStore } from "./infra/backup/file-backup-store.ts";
import { runFileBackup, verifyFileBackup } from "./infra/backup/file-backup.ts";
import { createJobLogger } from "./infra/logging/job-logger.ts";
import { serializeError } from "./infra/logging/sanitize.ts";
import { installJobStop } from "./infra/process/job-stop.ts";
import { createObjectStore } from "./infra/storage/r2-photo-storage.ts";

/**
 * Cópia das fotos e dos PDFs para o destino de backup. UMA execução por chamada, para o agendador do servidor.
 *
 *   node dist/file-backup.js run            copia o que falta
 *   node dist/file-backup.js verify         confere 1/30 da cópia (tudo, em 30 dias)
 *   node dist/file-backup.js verify --all   confere a cópia inteira
 *
 * A credencial do bucket principal deve ser SÓ de leitura; a do destino, sem permissão de excluir.
 * Saída: 0 concluída · 1 não executou (configuração) · 2 incompleta ou com divergência (ver `reason`).
 */
const logger = createJobLogger(`${SERVICE_NAME}-file-backup`);

async function main(args: string[]): Promise<number> {
  const mode = args.join(" ");
  if (!["run", "verify", "verify --all"].includes(mode)) {
    logger.error({ code: "FILE_BACKUP_USAGE" }, "use: file-backup run | verify | verify --all");
    return 1;
  }
  let config: FileBackupConfig;
  try {
    config = loadFileBackupConfig(process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    logger.error({ code: "FILE_BACKUP_CONFIG_INVALID", issues: error.issues }, "configuração da cópia dos arquivos inválida");
    return 1;
  }
  const stop = installJobStop({ onStop: (reason) => logger.warn({ code: "FILE_BACKUP_STOP_REQUESTED", reason }, "parada pedida") });
  try {
    const backup = createFileBackupStore(createObjectStore({ config: config.destination }), config.keys);
    const deps = { backup, logger, stopRequested: stop.requested };
    const summary = mode === "run" ? await runFileBackup({ ...deps, source: createObjectStore({ config: config.source }) }) : await verifyFileBackup({ ...deps, all: mode === "verify --all" });
    return summary.status === "completed" ? 0 : 2;
  } finally {
    stop.dispose();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  logger.error({ code: "FILE_BACKUP_FAILED", error: serializeError(error) }, "cópia dos arquivos não executada");
  process.exitCode = 1;
}
