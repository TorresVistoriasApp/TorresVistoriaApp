import { ConfigError, loadPhotoMaintenanceConfig, SERVICE_NAME, type PhotoMaintenanceConfig } from "./config/env.ts";
import { MaintenanceRoleRejectedError, verifyMaintenanceDatabaseRole } from "./infra/database/maintenance-role-guard.ts";
import { createPostgresDatabase, tlsOptions } from "./infra/database/postgres.ts";
import { createSessionAdvisoryLock } from "./infra/database/session-advisory-lock.ts";
import { sanitizeLogObject, serializeError } from "./infra/logging/sanitize.ts";
import { createR2PhotoStorage } from "./infra/storage/r2-photo-storage.ts";
import {
  PHOTO_MAINTENANCE_LOCK_KEY,
  runPhotoMaintenance,
  photoMaintenanceExitCode,
  type PhotoMaintenanceLogger,
} from "./modules/vistoria/photos/photo-maintenance.ts";

/**
 * Manutenção do armazenamento de fotos (P1.6.8): UMA execução por chamada, para um agendador externo
 * (cron do servidor, systemd timer, job do orquestrador) ou execução manual. Nenhuma rota HTTP dispara isto.
 *
 *   node --env-file-if-exists=.env src/photo-maintenance.ts      (desenvolvimento: npm run maintenance:photos)
 *   node dist/photo-maintenance.js                               (produção, depois do build)
 *
 * Ambiente (ver server/.env.example): MAINTENANCE_DATABASE_URL (login membro de torres_maintenance; nunca a
 * DATABASE_URL da API nem a MIGRATION_DATABASE_URL), MAINTENANCE_DATABASE_TLS, R2_* e PHOTO_CLEANUP_*.
 *
 * Saída: uma linha JSON por evento (stdout), a última com o resumo (`PHOTO_CLEANUP_FINISHED`). Código de saída:
 *   0 → concluída, ou outra execução já estava em andamento (`skipped`);
 *   1 → não executou (configuração inválida, papel recusado, banco indisponível);
 *   2 → interrompida (armazenamento recusou/indisponível, falha no banco, trava perdida): nova execução
 *       retoma do ponto em que parou.
 *
 * Único ponto, além de main.ts e migrate.ts, que lê `process.env`.
 */

function write(level: "info" | "warn" | "error", object: Record<string, unknown>, message: string): void {
  const entry = { level, time: new Date().toISOString(), service: `${SERVICE_NAME}-photo-maintenance`, msg: message, ...(sanitizeLogObject(object) as Record<string, unknown>) };
  (level === "info" ? process.stdout : process.stderr).write(`${JSON.stringify(entry)}\n`);
}

const logger: PhotoMaintenanceLogger = {
  info: (object, message) => write("info", object, message),
  warn: (object, message) => write("warn", object, message),
  error: (object, message) => write("error", object, message),
};

async function run(config: PhotoMaintenanceConfig): Promise<number> {
  const db = createPostgresDatabase(config.database, { logger: { error: (object, message) => logger.error(object, message) } });
  try {
    const verdict = await verifyMaintenanceDatabaseRole(db);
    if (!verdict.ok) throw new MaintenanceRoleRejectedError(verdict.reasons);
    const lock = createSessionAdvisoryLock({
      key: PHOTO_MAINTENANCE_LOCK_KEY,
      clientConfig: {
        connectionString: config.database.url.reveal(),
        connectionTimeoutMillis: config.database.connectTimeoutMs,
        statement_timeout: config.database.statementTimeoutMs,
        application_name: `${SERVICE_NAME}-photo-maintenance-lock`,
        ssl: tlsOptions(config.database),
      },
    });
    const summary = await runPhotoMaintenance(
      { db, storage: createR2PhotoStorage({ config: config.storage }), lock, logger },
      {
        batchSize: config.batchSize,
        maxAttempts: config.maxAttempts,
        pendingMinAgeSeconds: config.pendingMinAgeSeconds,
        retryBaseSeconds: config.retryBaseSeconds,
        retryMaxSeconds: config.retryMaxSeconds,
      },
    );
    return photoMaintenanceExitCode(summary);
  } finally {
    await db.close();
  }
}

async function main(): Promise<void> {
  let config: PhotoMaintenanceConfig;
  try {
    config = loadPhotoMaintenanceConfig(process.env);
  } catch (error) {
    if (error instanceof ConfigError) {
      // As mensagens de ConfigError nunca contêm valores das variáveis.
      logger.error({ code: "PHOTO_CLEANUP_CONFIG_INVALID", issues: error.issues }, "configuração da manutenção de fotos inválida");
      process.exitCode = 1;
      return;
    }
    throw error;
  }
  try {
    process.exitCode = await run(config);
  } catch (error) {
    if (error instanceof MaintenanceRoleRejectedError) {
      logger.error({ code: error.code, reasons: error.reasons }, "papel de banco recusado para a manutenção de fotos");
    } else {
      logger.error({ code: "PHOTO_CLEANUP_FAILED", error: serializeError(error) }, "manutenção de fotos não executada");
    }
    process.exitCode = 1;
  }
}

void main();
