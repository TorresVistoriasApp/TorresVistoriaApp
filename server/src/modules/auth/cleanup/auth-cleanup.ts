import type { Database } from "../../../infra/database/postgres.ts";
import type { SessionAdvisoryLock } from "../../../infra/database/session-advisory-lock.ts";
import { deleteExpiredChallenges } from "../mfa/mfa-challenge-repository.ts";
import type { MfaQuery } from "../mfa/mfa-repository.ts";
import { sqlMfaRepository } from "../mfa/mfa-repository.ts";
import { MFA_ABANDONED_RETENTION_DAYS, MFA_CHALLENGE_RETENTION_DAYS, purgeAbandonedEnrollments, purgeExpiredChallenges } from "../mfa/mfa-retention.ts";

/**
 * Limpeza da autenticação (docs/backend-production-config.md, "Limpeza da autenticação"): uma execução por chamada, para
 * um agendador externo. Só três coisas saem, cada uma com a retenção que já estava documentada:
 * - tentativas de LOGIN (`login_email`, `login_ip`) de janelas expiradas (docs/backend-rate-limit.md);
 * - desafios de MFA expirados há mais de 7 dias e cadastros de MFA abandonados há mais de 30 (docs/backend-mfa.md).
 *
 * Contadores `mfa_*` e `reset_*` não têm retenção documentada e ficam. Os de MFA ainda são lidos pelo bloqueio progressivo
 * depois de a janela expirar.
 *
 * Lotes curtos, uma transação cada: o que foi confirmado fica, e uma nova execução continua dali. Repetir é seguro.
 * Resumo e logs: só nome da tarefa, contagens e código de erro.
 */

/** Trava consultiva da rotina (64 bits, fixa). */
export const AUTH_CLEANUP_LOCK_KEY = "6120947385512907431";

export const AUTH_CLEANUP_TASKS = ["login_attempts", "mfa_challenges", "mfa_abandoned_enrollments"] as const;
export type AuthCleanupTask = (typeof AUTH_CLEANUP_TASKS)[number];

/** Dias além da expiração (ou da criação, nos cadastros). `null` = sem retenção definida: a tarefa não roda. */
export type AuthCleanupRetention = Readonly<Record<AuthCleanupTask, number | null>>;
export const AUTH_CLEANUP_RETENTION: AuthCleanupRetention = Object.freeze({
  // A janela expirada não é mais lida pelo login: o critério documentado é a própria expiração.
  login_attempts: 0,
  mfa_challenges: MFA_CHALLENGE_RETENTION_DAYS,
  mfa_abandoned_enrollments: MFA_ABANDONED_RETENTION_DAYS,
});

/** $1 dias além da expiração · $2 linhas por lote. */
export const DELETE_EXPIRED_LOGIN_ATTEMPTS_SQL = `DELETE FROM iam.auth_attempts AS a
 WHERE (a.scope, a.key_hash, a.window_start) IN (
         SELECT x.scope, x.key_hash, x.window_start FROM iam.auth_attempts x
          WHERE x.scope IN ('login_email', 'login_ip') AND x.expires_at < now() - $1::integer * interval '1 day'
          ORDER BY x.expires_at
          LIMIT $2
       )
   AND a.scope IN ('login_email', 'login_ip') AND a.expires_at < now() - $1::integer * interval '1 day'
RETURNING a.scope`;

export type AuthCleanupTaskStatus = "completed" | "failed" | "retention_undefined" | "not_run";

export interface AuthCleanupTaskReport {
  readonly task: AuthCleanupTask;
  readonly status: AuthCleanupTaskStatus;
  /** Linhas excluídas em lotes confirmados. */
  readonly deleted: number;
  readonly batches: number;
}

export interface AuthCleanupSummary {
  /** `skipped`: outra execução em andamento. `incomplete`: alguma tarefa não terminou. */
  readonly status: "completed" | "skipped" | "incomplete";
  readonly tasks: readonly AuthCleanupTaskReport[];
}

export interface AuthCleanupLogger {
  info(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export interface AuthCleanupOptions {
  /** Conexão de um login membro só de `torres_auth_maintenance`. */
  db: Pick<Database, "transaction">;
  lock: SessionAdvisoryLock;
  logger: AuthCleanupLogger;
  batchSize: number;
  /** Só para testes: em production vale `AUTH_CLEANUP_RETENTION`. */
  retention?: AuthCleanupRetention;
}

class LockLostError extends Error {
  readonly code = "AUTH_CLEANUP_LOCK_LOST";
}

/** Só o código (SQLSTATE ou interno). A mensagem do banco pode citar valores da linha. */
function safeCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{3,64}$/.test(code) ? code : "UNKNOWN";
}

export async function runAuthCleanup(options: AuthCleanupOptions): Promise<AuthCleanupSummary> {
  const { lock, logger, batchSize } = options;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new RangeError("batchSize deve estar entre 1 e 1000.");
  const retention = options.retention ?? AUTH_CLEANUP_RETENTION;

  if (!(await lock.tryAcquire())) {
    logger.info({ code: "AUTH_CLEANUP_SKIPPED" }, "outra limpeza da autenticação está em andamento");
    return { status: "skipped", tasks: [] };
  }
  try {
    const tasks: AuthCleanupTaskReport[] = [];
    for (const task of AUTH_CLEANUP_TASKS) {
      const report = lock.isLost() ? { task, status: "not_run" as const, deleted: 0, batches: 0 } : await runTask(options, task, retention[task], batchSize);
      tasks.push(report);
    }
    const status = tasks.every((report) => report.status === "completed") ? "completed" : "incomplete";
    logger[status === "completed" ? "info" : "error"]({ code: "AUTH_CLEANUP_FINISHED", status, tasks }, "limpeza da autenticação encerrada");
    return { status, tasks };
  } finally {
    await lock.release();
  }
}

async function runTask(options: AuthCleanupOptions, task: AuthCleanupTask, days: number | null, batchSize: number): Promise<AuthCleanupTaskReport> {
  if (days === null) {
    options.logger.error({ code: "AUTH_CLEANUP_RETENTION_UNDEFINED", task }, "retenção não definida: tarefa não executada");
    return { task, status: "retention_undefined", deleted: 0, batches: 0 };
  }

  let deleted = 0;
  let batches = 0;
  let inBatch = 0;
  // Conta só o que foi confirmado, inclusive se um lote seguinte falhar, e não começa lote sem a trava.
  const db: Pick<Database, "transaction"> = {
    async transaction(work) {
      if (options.lock.isLost()) throw new LockLostError("Trava da limpeza perdida.");
      inBatch = 0;
      const result = await options.db.transaction(work);
      deleted += inBatch;
      if (inBatch > 0) batches += 1;
      return result;
    },
  };
  const counted =
    <Input>(remove: (tx: MfaQuery, input: Input) => Promise<number>) =>
    async (tx: MfaQuery, input: Input) => {
      const removed = await remove(tx, input);
      inBatch += removed;
      return removed;
    };

  try {
    switch (task) {
      case "login_attempts": {
        const removeBatch = counted(async (tx: MfaQuery, limit: number) => (await tx.query(DELETE_EXPIRED_LOGIN_ATTEMPTS_SQL, [days, limit])).rows.length);
        while ((await db.transaction((tx) => removeBatch(tx, batchSize))) === batchSize);
        break;
      }
      case "mfa_challenges":
        await purgeExpiredChallenges({ db, retentionDays: days, batchSize, deleteBatch: counted(deleteExpiredChallenges) });
        break;
      case "mfa_abandoned_enrollments":
        await purgeAbandonedEnrollments({
          db,
          retentionDays: days,
          batchSize,
          repository: { ...sqlMfaRepository, deleteAbandonedFactors: counted(sqlMfaRepository.deleteAbandonedFactors) },
        });
        break;
    }
    return { task, status: "completed", deleted, batches };
  } catch (error) {
    options.logger.error({ code: "AUTH_CLEANUP_TASK_FAILED", task, error: safeCode(error), deleted, batches }, "tarefa da limpeza interrompida");
    return { task, status: "failed", deleted, batches };
  }
}

/** 0 = concluída ou outra em andamento; 2 = incompleta. O 1 (não executou) é do processo. */
export const authCleanupExitCode = (summary: AuthCleanupSummary): 0 | 2 => (summary.status === "incomplete" ? 2 : 0);
