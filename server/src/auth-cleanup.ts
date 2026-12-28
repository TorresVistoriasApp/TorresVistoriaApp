import { ConfigError, loadAuthCleanupConfig, SERVICE_NAME, type AuthCleanupConfig } from "./config/env.ts";
import { verifyAuthCleanupDatabaseRole } from "./infra/database/auth-cleanup-role-guard.ts";
import { createPostgresDatabase, tlsOptions } from "./infra/database/postgres.ts";
import { createSessionAdvisoryLock } from "./infra/database/session-advisory-lock.ts";
import { sanitizeLogObject, serializeError } from "./infra/logging/sanitize.ts";
import { installJobStop } from "./infra/process/job-stop.ts";
import { AUTH_CLEANUP_LOCK_KEY, authCleanupExitCode, runAuthCleanup, type AuthCleanupLogger } from "./modules/auth/cleanup/auth-cleanup.ts";

/**
 * Limpeza da autenticação: UMA execução por chamada, para um agendador externo. Nenhuma rota HTTP dispara isto.
 *
 *   node dist/auth-cleanup.js                  (production, depois do build)
 *   npm run maintenance:auth                   (desenvolvimento, em server/)
 *
 * Ambiente: AUTH_CLEANUP_DATABASE_URL (login membro só de torres_auth_maintenance), AUTH_CLEANUP_DATABASE_TLS e
 * AUTH_CLEANUP_BATCH_SIZE. Os prazos de retenção não são configuráveis.
 *
 * Saída: uma linha JSON por evento, a última com o resumo (`AUTH_CLEANUP_FINISHED`), só com contagens. Código de saída:
 *   0 → concluída, ou outra execução já estava em andamento;
 *   1 → não executou (configuração, papel recusado ou banco indisponível);
 *   2 → incompleta (falha em um lote, trava perdida, parada pedida ou retenção não definida). A próxima execução continua.
 * SIGTERM, SIGINT ou 15 minutos de execução: termina o lote em andamento e para (job-stop.ts).
 */

function write(level: "info" | "error", object: Record<string, unknown>, message: string): void {
  const entry = { level, time: new Date().toISOString(), service: `${SERVICE_NAME}-auth-cleanup`, msg: message, ...(sanitizeLogObject(object) as Record<string, unknown>) };
  (level === "info" ? process.stdout : process.stderr).write(`${JSON.stringify(entry)}\n`);
}

const logger: AuthCleanupLogger = {
  info: (object, message) => write("info", object, message),
  error: (object, message) => write("error", object, message),
};

async function run(config: AuthCleanupConfig): Promise<number> {
  const stop = installJobStop({ onStop: (reason) => logger.error({ code: "AUTH_CLEANUP_STOP_REQUESTED", reason }, "parada da limpeza pedida") });
  const db = createPostgresDatabase(config.database, { logger: { error: (object, message) => logger.error(object, message) } });
  try {
    const verdict = await verifyAuthCleanupDatabaseRole(db);
    if (!verdict.ok) {
      logger.error({ code: "AUTH_CLEANUP_ROLE_REJECTED", reasons: verdict.reasons }, "papel de banco recusado para a limpeza da autenticação");
      return 1;
    }
    const lock = createSessionAdvisoryLock({
      key: AUTH_CLEANUP_LOCK_KEY,
      clientConfig: {
        connectionString: config.database.url.reveal(),
        connectionTimeoutMillis: config.database.connectTimeoutMs,
        statement_timeout: config.database.statementTimeoutMs,
        application_name: `${SERVICE_NAME}-auth-cleanup-lock`,
        ssl: tlsOptions(config.database),
      },
    });
    return authCleanupExitCode(await runAuthCleanup({ db, lock, logger, batchSize: config.batchSize, stopRequested: stop.requested }));
  } finally {
    stop.dispose();
    await db.close();
  }
}

try {
  process.exitCode = await run(loadAuthCleanupConfig(process.env));
} catch (error) {
  // As mensagens de ConfigError nunca contêm valores das variáveis.
  if (error instanceof ConfigError) logger.error({ code: "AUTH_CLEANUP_CONFIG_INVALID", issues: error.issues }, "configuração da limpeza da autenticação inválida");
  else logger.error({ code: "AUTH_CLEANUP_FAILED", error: serializeError(error) }, "limpeza da autenticação não executada");
  process.exitCode = 1;
}
