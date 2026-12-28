import type { Database, DatabaseTransaction } from "../../../infra/database/postgres.ts";
import type { SessionAdvisoryLock } from "../../../infra/database/session-advisory-lock.ts";
import { PHOTO_OBJECT_KEY_PATTERN, photoObjectKey, PhotoStorageError, type PhotoStorage } from "../../../infra/storage/photo-storage.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../auth/tenant-transaction.ts";

/**
 * Manutenção do armazenamento de fotos (P1.6.8): limpeza e recuperação do que sobrou dos fluxos da P1.6.7.
 *
 * Fila: a MESMA da P1.6.7 (sem mecanismo paralelo). Sobra = linha de vistoria.inspection_photos com
 * `purged_at` NULL e (`stored_at` NULL ou `deleted_at` preenchido), pelo índice inspection_photos_cleanup_idx:
 * - foto excluída cujo arquivo não foi removido (a remoção da API falhou);
 * - envio pendente ABANDONADO: sem confirmação há mais que `pendingMinAgeSeconds` (sempre além da janela de 15
 *   minutos da API e do prazo máximo de gravação no R2). Pode ter deixado arquivo no bucket: é o único caso em
 *   que um objeto ficaria sem foto vigente, e o registro (gravado ANTES do arquivo) é o que o encontra.
 *
 * Uma execução:
 * 1. trava consultiva de sessão (`SessionAdvisoryLock`): outra execução em andamento → `skipped`, nada feito;
 * 2. empresa por empresa (RLS ENABLE + FORCE valendo, contexto `app.tenant_id` só da transação), em pedaços:
 *    RESERVA as linhas prontas (`FOR UPDATE SKIP LOCKED`) numa transação curta: envio abandonado é DESCARTADO
 *    (deleted_at, sem autor) e toda linha reservada ganha `purge_next_at = agora + reserva`. Descartar antes de
 *    remover o arquivo é o que impede a API de confirmar, depois da remoção, um envio atrasado (ficaria foto
 *    "armazenada" sem arquivo);
 * 3. por foto, FORA de transação: confere a chave (formato e igualdade com empresa/vistoria/foto da própria
 *    linha; fora disso, nada é apagado), remove o arquivo pela `PhotoStorage` e SÓ DEPOIS de confirmada a
 *    remoção (ou de o objeto já não existir) registra `purged_at`;
 * 4. falha: `purge_attempts` + 1, `purge_failure` (só o código) e `purge_next_at` com intervalo progressivo.
 *    Ao atingir `maxAttempts`, a linha sai da fila e aparece em `exhaustedTotal` (decisão manual).
 *
 * Falhas temporárias (`unavailable`, `unexpected`): nova tentativa com intervalo; três seguidas interrompem a
 * execução (armazenamento fora do ar). Permanentes: `rejected` (credencial ou permissão: interrompe a execução,
 * vale para todas as fotos) e chave inválida (a linha desiste na hora, nada é apagado).
 *
 * Idempotência: remover um objeto inexistente é sucesso; marcar `purged_at` só vale para quem ainda não tem
 * (a API pode ter removido em paralelo: conta como `alreadyPurged`); a reserva impede reprocessar a mesma linha
 * na mesma janela, mesmo que a trava se perca; o gatilho do banco recusa marcos para trás.
 *
 * Logs: só códigos, contagens e o id da foto (aleatório). Nunca chave do objeto, empresa, conteúdo ou credencial.
 */

/** Chave da trava consultiva da rotina (64 bits, fixa). */
export const PHOTO_MAINTENANCE_LOCK_KEY = "7310298476510348117";
/** Linhas reservadas por transação (limita o que fica preso se o processo cair no meio). */
export const PHOTO_MAINTENANCE_CHUNK = 25;
/** Reserva de uma linha durante a execução: depois disso, outra execução pode retomá-la. */
export const PHOTO_MAINTENANCE_LEASE_SECONDS = 900;
/** Falhas temporárias SEGUIDAS do armazenamento que interrompem a execução. */
export const PHOTO_MAINTENANCE_MAX_CONSECUTIVE_FAILURES = 3;

const CLEANUP_STATE = "purged_at IS NULL AND (stored_at IS NULL OR deleted_at IS NOT NULL)";

/** Empresas (só o id). Na manutenção, o papel não vê mais nada de tenancy. */
export const LIST_MAINTENANCE_TENANTS_SQL = "SELECT id FROM tenancy.tenants ORDER BY id";

/**
 * Reserva as próximas sobras da empresa. $1 empresa · $2 idade mínima do envio pendente (s) · $3 limite de
 * tentativas · $4 quantidade · $5 reserva (s). Envio abandonado é descartado aqui (deleted_at, sem autor).
 */
export const CLAIM_PHOTO_CLEANUP_SQL = `WITH candidates AS (
  SELECT id, deleted_at IS NULL AS abandoned FROM vistoria.inspection_photos
   WHERE tenant_id = $1 AND ${CLEANUP_STATE}
     AND (deleted_at IS NOT NULL OR created_at < now() - $2::integer * interval '1 second')
     AND purge_attempts < $3
     AND (purge_next_at IS NULL OR purge_next_at <= now())
   ORDER BY created_at, id
   LIMIT $4
   FOR UPDATE SKIP LOCKED
)
UPDATE vistoria.inspection_photos AS p
   SET deleted_at = COALESCE(p.deleted_at, now()),
       purge_next_at = now() + $5::integer * interval '1 second'
  FROM candidates AS c
 WHERE p.tenant_id = $1 AND p.id = c.id
RETURNING p.id, p.inspection_id, p.object_key, c.abandoned`;

/** Arquivo removido (confirmado pelo armazenamento). $1 empresa · $2 foto. */
export const MARK_PHOTO_CLEANUP_DONE_SQL = `UPDATE vistoria.inspection_photos SET purged_at = now(), purge_next_at = NULL
 WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NOT NULL AND purged_at IS NULL
RETURNING id`;

/**
 * Falha ao remover. $1 empresa · $2 foto · $3 código · $4 permanente · $5 limite de tentativas · $6 base (s) ·
 * $7 máximo (s). Intervalo: base × 2^(tentativas anteriores), até o máximo. Permanente: vai direto ao limite.
 */
export const RECORD_PHOTO_CLEANUP_FAILURE_SQL = `UPDATE vistoria.inspection_photos
   SET purge_attempts = CASE WHEN $4::boolean THEN GREATEST(purge_attempts + 1, $5::integer) ELSE purge_attempts + 1 END,
       purge_failure = $3,
       purge_next_at = now() + make_interval(secs => LEAST($7::double precision, $6::double precision * power(2::double precision, purge_attempts)))
 WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NOT NULL AND purged_at IS NULL
RETURNING purge_attempts`;

/** Sobras que atingiram o limite de tentativas (aguardam decisão manual). $1 empresa · $2 limite. */
export const COUNT_PHOTO_CLEANUP_EXHAUSTED_SQL = `SELECT count(*)::int AS total FROM vistoria.inspection_photos
 WHERE tenant_id = $1 AND ${CLEANUP_STATE} AND purge_attempts >= $2`;

export const PHOTO_MAINTENANCE_SQL: readonly string[] = Object.freeze([
  LIST_MAINTENANCE_TENANTS_SQL,
  CLAIM_PHOTO_CLEANUP_SQL,
  MARK_PHOTO_CLEANUP_DONE_SQL,
  RECORD_PHOTO_CLEANUP_FAILURE_SQL,
  COUNT_PHOTO_CLEANUP_EXHAUSTED_SQL,
]);

export interface PhotoMaintenanceSettings {
  batchSize: number;
  maxAttempts: number;
  pendingMinAgeSeconds: number;
  retryBaseSeconds: number;
  retryMaxSeconds: number;
}

export interface PhotoMaintenanceLogger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export type PhotoMaintenanceStatus = "completed" | "skipped" | "aborted";
export type PhotoMaintenanceAbortReason = "storage_rejected" | "storage_unavailable" | "database_error" | "lock_lost" | "interrupted";

export interface PhotoMaintenanceSummary {
  status: PhotoMaintenanceStatus;
  abortReason: PhotoMaintenanceAbortReason | null;
  /** Empresas visitadas. */
  tenants: number;
  /** Linhas reservadas nesta execução (no máximo `batchSize`). */
  claimed: number;
  /** Das reservadas, envios abandonados descartados agora. */
  abandonedDiscarded: number;
  /** Arquivos removidos e registrados. */
  purged: number;
  /** Arquivo removido, mas a remoção já estava registrada (a API concluiu em paralelo). */
  alreadyPurged: number;
  /** Falhas com nova tentativa agendada. */
  retryScheduled: number;
  /** Linhas que atingiram o limite nesta execução. */
  exhausted: number;
  /** Chaves fora do formato ou que não batem com a linha (nada apagado). */
  invalidKeys: number;
  /** Total de sobras no limite de tentativas, em todas as empresas (monitoramento); null se não apurado. */
  exhaustedTotal: number | null;
  durationMs: number;
}

export interface PhotoMaintenanceDeps {
  db: Pick<Database, "query" | "transaction">;
  storage: PhotoStorage;
  lock: SessionAdvisoryLock;
  logger: PhotoMaintenanceLogger;
  /** Ordem de visita das empresas (padrão: aleatória, para nenhuma ficar sempre por último). */
  random?: () => number;
  now?: () => number;
  /** Encerramento pedido (sinal ou prazo): para antes do próximo arquivo. */
  stopRequested?: () => boolean;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type ClaimedRow = {
  id: string;
  inspection_id: string;
  object_key: string;
  abandoned: boolean;
};

type ItemOutcome = { abort: PhotoMaintenanceAbortReason } | null;

/** Transação com o contexto da empresa (a RLS só mostra e deixa alterar linhas dela). */
function withMaintenanceTenant<T>(db: Pick<Database, "transaction">, tenantId: string, work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
  if (!UUID_PATTERN.test(tenantId)) throw new TypeError("Empresa inválida para a manutenção.");
  return db.transaction(async (tx) => {
    await tx.query(SET_TENANT_CONTEXT_SQL, [tenantId]);
    return work(tx);
  });
}

/** A chave só é aceita se tiver o formato da API E for exatamente a da própria linha (empresa, vistoria, foto). */
export function isExpectedObjectKey(tenantId: string, row: { id: string; inspection_id: string; object_key: string }): boolean {
  if (![tenantId, row.inspection_id, row.id].every((value) => UUID_PATTERN.test(value))) return false;
  return PHOTO_OBJECT_KEY_PATTERN.test(row.object_key) && row.object_key === photoObjectKey(tenantId, row.inspection_id, row.id);
}

function shuffled<T>(items: T[], random: () => number): T[] {
  const copy = [...items];
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random() * (index + 1));
    [copy[index], copy[other]] = [copy[other]!, copy[index]!];
  }
  return copy;
}

export function assertMaintenanceSettings(settings: PhotoMaintenanceSettings): void {
  const integers = [settings.batchSize, settings.maxAttempts, settings.pendingMinAgeSeconds, settings.retryBaseSeconds, settings.retryMaxSeconds];
  if (!integers.every((value) => Number.isInteger(value) && value >= 1)) throw new RangeError("Configuração da manutenção inválida.");
  // Nunca antes da janela de 15 minutos em que a API ainda pode confirmar o envio.
  if (settings.pendingMinAgeSeconds < 30 * 60) throw new RangeError("Envio pendente só é abandonado depois de 30 minutos.");
  if (settings.retryMaxSeconds < settings.retryBaseSeconds) throw new RangeError("Intervalo máximo menor que o inicial.");
}

export async function runPhotoMaintenance(deps: PhotoMaintenanceDeps, settings: PhotoMaintenanceSettings): Promise<PhotoMaintenanceSummary> {
  assertMaintenanceSettings(settings);
  const { db, storage, lock, logger } = deps;
  const now = deps.now ?? Date.now;
  const started = now();
  const summary: PhotoMaintenanceSummary = {
    status: "completed",
    abortReason: null,
    tenants: 0,
    claimed: 0,
    abandonedDiscarded: 0,
    purged: 0,
    alreadyPurged: 0,
    retryScheduled: 0,
    exhausted: 0,
    invalidKeys: 0,
    exhaustedTotal: null,
    durationMs: 0,
  };
  const finish = () => {
    summary.durationMs = Math.max(0, now() - started);
    return summary;
  };

  if (!(await lock.tryAcquire())) {
    summary.status = "skipped";
    logger.info({ code: "PHOTO_CLEANUP_SKIPPED" }, "outra execução da manutenção de fotos está em andamento");
    return finish();
  }

  let consecutiveFailures = 0;
  const abort = (reason: PhotoMaintenanceAbortReason): ItemOutcome => ({ abort: reason });

  async function recordFailure(tenantId: string, photoId: string, failure: string, permanent: boolean): Promise<void> {
    const result = await withMaintenanceTenant(db, tenantId, (tx) =>
      tx.query<{ purge_attempts: number }>(RECORD_PHOTO_CLEANUP_FAILURE_SQL, [
        tenantId,
        photoId,
        failure,
        permanent,
        settings.maxAttempts,
        settings.retryBaseSeconds,
        settings.retryMaxSeconds,
      ]),
    );
    const row = result.rows[0];
    if (!row) {
      // A API registrou a remoção enquanto isso: nada mais a fazer nesta linha.
      summary.alreadyPurged += 1;
      return;
    }
    if (Number(row.purge_attempts) >= settings.maxAttempts) {
      summary.exhausted += 1;
      logger.warn({ code: "PHOTO_CLEANUP_EXHAUSTED", photoId, failure, attempts: Number(row.purge_attempts) }, "foto excedeu as tentativas de limpeza; decisão manual");
    } else {
      summary.retryScheduled += 1;
      logger.warn({ code: "PHOTO_CLEANUP_RETRY", photoId, failure, attempts: Number(row.purge_attempts) }, "remoção do arquivo falhou; nova tentativa agendada");
    }
  }

  async function processRow(tenantId: string, row: ClaimedRow): Promise<ItemOutcome> {
    if (!isExpectedObjectKey(tenantId, row)) {
      summary.invalidKeys += 1;
      logger.error({ code: "PHOTO_CLEANUP_INVALID_KEY", photoId: row.id }, "chave do objeto fora do namespace da foto; nada foi apagado");
      await recordFailure(tenantId, row.id, "invalid_key", true);
      return null;
    }
    try {
      await storage.delete(row.object_key);
    } catch (error) {
      if (!(error instanceof PhotoStorageError && error.code === "not_found")) {
        const failure = error instanceof PhotoStorageError ? error.code : "unexpected";
        await recordFailure(tenantId, row.id, failure, false);
        if (failure === "rejected") return abort("storage_rejected");
        consecutiveFailures += 1;
        return consecutiveFailures >= PHOTO_MAINTENANCE_MAX_CONSECUTIVE_FAILURES ? abort("storage_unavailable") : null;
      }
      // Objeto inexistente: a remoção já está feita.
    }
    consecutiveFailures = 0;
    const marked = await withMaintenanceTenant(db, tenantId, (tx) => tx.query(MARK_PHOTO_CLEANUP_DONE_SQL, [tenantId, row.id]));
    if (marked.rows.length === 1) summary.purged += 1;
    else summary.alreadyPurged += 1;
    return null;
  }

  try {
    logger.info({ code: "PHOTO_CLEANUP_STARTED", batchSize: settings.batchSize, maxAttempts: settings.maxAttempts }, "manutenção de fotos iniciada");
    const tenants = (await db.query<{ id: string }>(LIST_MAINTENANCE_TENANTS_SQL)).rows.map((row) => String(row.id));
    let budget = settings.batchSize;
    visit: for (const tenantId of shuffled(tenants, deps.random ?? Math.random)) {
      if (budget <= 0) break;
      summary.tenants += 1;
      while (budget > 0) {
        if (lock.isLost() || deps.stopRequested?.()) {
          summary.status = "aborted";
          summary.abortReason = lock.isLost() ? "lock_lost" : "interrupted";
          break visit;
        }
        const size = Math.min(budget, PHOTO_MAINTENANCE_CHUNK);
        const claimed = await withMaintenanceTenant(db, tenantId, (tx) =>
          tx.query<ClaimedRow>(CLAIM_PHOTO_CLEANUP_SQL, [tenantId, settings.pendingMinAgeSeconds, settings.maxAttempts, size, PHOTO_MAINTENANCE_LEASE_SECONDS]),
        );
        const rows = claimed.rows.map((row) => ({ ...row, id: String(row.id), inspection_id: String(row.inspection_id), object_key: String(row.object_key), abandoned: row.abandoned === true }));
        budget -= rows.length;
        summary.claimed += rows.length;
        summary.abandonedDiscarded += rows.filter((row) => row.abandoned).length;
        for (const row of rows) {
          // Linhas reservadas e não tratadas ficam para depois da reserva (purge_next_at).
          const outcome = deps.stopRequested?.() ? abort("interrupted") : await processRow(tenantId, row);
          if (outcome) {
            summary.status = "aborted";
            summary.abortReason = outcome.abort;
            break visit;
          }
        }
        if (rows.length < size) break;
      }
    }
    if (summary.abortReason !== "storage_rejected" && summary.abortReason !== "lock_lost" && summary.abortReason !== "interrupted") {
      let total = 0;
      for (const tenantId of tenants) {
        const counted = await withMaintenanceTenant(db, tenantId, (tx) => tx.query<{ total: number }>(COUNT_PHOTO_CLEANUP_EXHAUSTED_SQL, [tenantId, settings.maxAttempts]));
        total += Number(counted.rows[0]?.total ?? 0);
      }
      summary.exhaustedTotal = total;
    }
  } catch (error) {
    summary.status = "aborted";
    summary.abortReason = "database_error";
    logger.error({ code: "PHOTO_CLEANUP_DATABASE_ERROR", error: error instanceof Error ? error.name : "unknown", sqlState: databaseCode(error) }, "manutenção de fotos interrompida por falha no banco");
  } finally {
    await lock.release();
  }

  finish();
  const level = summary.status === "aborted" || (summary.exhaustedTotal ?? 0) > 0 ? "warn" : "info";
  logger[level]({ code: "PHOTO_CLEANUP_FINISHED", ...summary }, "manutenção de fotos concluída");
  return summary;
}

/** Código de saída do processo: 0 concluída ou ignorada (outra em andamento); 2 interrompida. */
export function photoMaintenanceExitCode(summary: Pick<PhotoMaintenanceSummary, "status">): number {
  return summary.status === "aborted" ? 2 : 0;
}

/** Só o código do erro de banco (ex.: PG_23514), nunca a mensagem. */
function databaseCode(error: unknown): string | null {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : null;
}
