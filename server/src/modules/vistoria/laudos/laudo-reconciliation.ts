import { createHash } from "node:crypto";
import type { Database, DatabaseTransaction } from "../../../infra/database/postgres.ts";
import type { SessionAdvisoryLock } from "../../../infra/database/session-advisory-lock.ts";
import { PhotoStorageError, type PhotoStorage } from "../../../infra/storage/photo-storage.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../auth/tenant-transaction.ts";
import { laudoObjectKey } from "./laudo-requirements.ts";

/**
 * Conciliação entre laudos no banco e PDFs no armazenamento. Roda junto com a manutenção de fotos
 * (photo-maintenance.ts). NUNCA apaga arquivo, em nenhum caso.
 *
 * 1. Emissões pendentes antigas (processo caiu, COMMIT sem resposta). A linha é reservada com
 *    `FOR UPDATE SKIP LOCKED`: quem emite a mantém bloqueada, então conseguir o bloqueio prova que a emissão
 *    terminou. Só depois o laudo é procurado:
 *    - há laudo → `confirmed`;
 *    - não há laudo nem arquivo → `discarded`;
 *    - não há laudo, mas há arquivo → `orphaned`: preservado, para decisão manual.
 * 2. Laudos emitidos: o PDF existe, com o tamanho e o SHA-256 registrados? `ok`, `missing` ou `corrupt`. O laudo não
 *    muda e o PDF não é refeito (não seria idêntico): a recuperação é restaurar o arquivo original do backup, e a
 *    execução seguinte volta a marcar `ok`.
 *
 * 3. Laudos sem emissão correspondente (gravados por uma versão antiga da API, ou restauração parcial): contados e
 *    registrados no log, com código de saída 2. O laudo e o PDF não são tocados e nenhuma emissão é criada aqui
 *    (docs/laudo-oficial.md, "Laudo sem emissão").
 *
 * Armazenamento fora do ar não prova nada: a linha fica como está, com nova tentativa em intervalo crescente. O
 * gatilho do banco recusa qualquer estado que contradiga o laudo registrado.
 *
 * "Objeto inexistente" também não basta: num bucket errado, mas existente, TODO objeto é inexistente. Só vale depois
 * de o bucket ser comprovado, com a leitura de uma foto registrada ou de um laudo íntegro nesta execução. Sem essa
 * prova, nada vira `discarded` nem `missing`.
 *
 * Logs: só códigos, contagens e o id do laudo (aleatório). Nunca chave, empresa ou conteúdo.
 */

export const LAUDO_RECONCILIATION_LOCK_KEY = "4418820937715502931";
/** Muito além do prazo de uma emissão (90 s). A segurança vem do bloqueio da linha, não deste prazo. */
export const LAUDO_PENDING_MIN_AGE_SECONDS = 1_800;
/** Reserva e primeira espera; dobra a cada tentativa, até o máximo. */
const RETRY_BASE_SECONDS = 900;
const RETRY_MAX_SECONDS = 86_400;
const MAX_CONSECUTIVE_FAILURES = 3;
const LIST_TENANTS_SQL = "SELECT id FROM tenancy.tenants ORDER BY id";

/** Fotos registradas que podem comprovar o bucket. Uma ou outra pode ter se perdido. */
const MAX_BUCKET_WITNESSES = 5;
/** Ids de laudos sem emissão citados no log, por empresa. O total é sempre contado. */
const MAX_UNTRACKED_LOGGED = 20;

const NEXT_CHECK = "now() + make_interval(secs => LEAST($4::double precision, $3::double precision * power(2::double precision, LEAST(check_attempts, 20))))";

/** Pendente mais antiga, bloqueada. $1 empresa · $2 idade mínima (s). */
export const CLAIM_PENDING_EMISSION_SQL = `SELECT id, inspection_id, object_key FROM vistoria.inspection_laudo_emissions
 WHERE tenant_id = $1 AND state = 'pending' AND created_at < now() - $2::integer * interval '1 second'
   AND (next_check_at IS NULL OR next_check_at <= now())
 ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`;

/** Consulta SEPARADA da reserva: com o bloqueio obtido, enxerga tudo o que a emissão confirmou. $1 empresa · $2 laudo. */
export const LAUDO_EXISTS_SQL = "SELECT EXISTS (SELECT 1 FROM vistoria.inspection_laudos WHERE tenant_id = $1 AND id = $2) AS found";

/** Próximo laudo a conferir: nunca conferido, com problema ou com conferência vencida. $1 empresa · $2 validade (s). */
export const CLAIM_LAUDO_FILE_SQL = `SELECT id, inspection_id, object_key,
       (SELECT l.size_bytes FROM vistoria.inspection_laudos l WHERE l.tenant_id = e.tenant_id AND l.id = e.id) AS size_bytes,
       (SELECT l.sha256 FROM vistoria.inspection_laudos l WHERE l.tenant_id = e.tenant_id AND l.id = e.id) AS sha256
  FROM vistoria.inspection_laudo_emissions e
 WHERE tenant_id = $1 AND state = 'confirmed' AND (next_check_at IS NULL OR next_check_at <= now())
   AND (file_checked_at IS NULL OR file_status <> 'ok' OR file_checked_at < now() - $2::integer * interval '1 second')
 ORDER BY file_checked_at NULLS FIRST, id LIMIT 1 FOR UPDATE SKIP LOCKED`;

/** Reserva da linha enquanto o armazenamento é consultado. $1 empresa · $2 laudo · $3 base (s) · $4 máximo (s). */
export const RESERVE_EMISSION_SQL = `UPDATE vistoria.inspection_laudo_emissions
   SET check_attempts = check_attempts + 1, next_check_at = ${NEXT_CHECK}
 WHERE tenant_id = $1 AND id = $2`;

/** $1 empresa · $2 laudo · $3 estado. */
export const SETTLE_EMISSION_SQL = `UPDATE vistoria.inspection_laudo_emissions SET state = $3, next_check_at = NULL, last_failure = NULL
 WHERE tenant_id = $1 AND id = $2 AND state = 'pending' RETURNING id`;

/** $1 empresa · $2 laudo · $3 código da falha. A próxima tentativa já foi marcada na reserva. */
export const RECORD_EMISSION_FAILURE_SQL = "UPDATE vistoria.inspection_laudo_emissions SET last_failure = $3 WHERE tenant_id = $1 AND id = $2";

/** $1 empresa · $2 laudo · $3 situação do arquivo. Com problema, volta a ser conferido a cada execução. */
export const RECORD_LAUDO_FILE_SQL = `UPDATE vistoria.inspection_laudo_emissions
   SET file_status = $3, file_checked_at = now(), next_check_at = NULL, last_failure = NULL
 WHERE tenant_id = $1 AND id = $2 AND state = 'confirmed'`;

/** $1 empresa · $2 idade mínima (s). */
export const COUNT_EMISSIONS_SQL = `SELECT
   count(*) FILTER (WHERE state = 'pending' AND created_at < now() - $2::integer * interval '1 second')::int AS pending,
   count(*) FILTER (WHERE state = 'orphaned')::int AS orphaned,
   count(*) FILTER (WHERE file_status = 'missing')::int AS missing,
   count(*) FILTER (WHERE file_status = 'corrupt')::int AS corrupt
  FROM vistoria.inspection_laudo_emissions WHERE tenant_id = $1`;

/** Fotos gravadas e vigentes, as mais recentes. $1 empresa · $2 quantas. */
export const BUCKET_WITNESSES_SQL = `SELECT object_key FROM vistoria.inspection_photos
 WHERE tenant_id = $1 AND stored_at IS NOT NULL AND deleted_at IS NULL
 ORDER BY created_at DESC, id LIMIT $2`;

/** Laudos sem emissão pendente ou confirmada, com o total em cada linha. $1 empresa · $2 quantos ids. */
export const UNTRACKED_LAUDOS_SQL = `SELECT l.id, count(*) OVER ()::int AS total FROM vistoria.inspection_laudos l
 WHERE tenant_id = $1 AND NOT EXISTS (
   SELECT 1 FROM vistoria.inspection_laudo_emissions e
    WHERE e.tenant_id = l.tenant_id AND e.id = l.id AND e.state IN ('pending', 'confirmed'))
 ORDER BY l.id LIMIT $2`;

export const LAUDO_RECONCILIATION_SQL: readonly string[] = Object.freeze([
  CLAIM_PENDING_EMISSION_SQL,
  LAUDO_EXISTS_SQL,
  CLAIM_LAUDO_FILE_SQL,
  RESERVE_EMISSION_SQL,
  SETTLE_EMISSION_SQL,
  RECORD_EMISSION_FAILURE_SQL,
  RECORD_LAUDO_FILE_SQL,
  COUNT_EMISSIONS_SQL,
  BUCKET_WITNESSES_SQL,
  UNTRACKED_LAUDOS_SQL,
]);

export interface LaudoReconciliationSettings {
  /** Emissões e laudos conferidos por execução, somados. */
  batchSize: number;
  /** Validade da conferência de um PDF íntegro. */
  recheckSeconds: number;
}

export type LaudoReconciliationAbortReason = "storage_rejected" | "storage_unavailable" | "storage_unverified" | "database_error" | "lock_lost" | "interrupted";

export interface LaudoReconciliationSummary {
  status: "completed" | "skipped" | "aborted";
  abortReason: LaudoReconciliationAbortReason | null;
  /** Nesta execução. */
  confirmed: number;
  discarded: number;
  orphaned: number;
  filesOk: number;
  failures: number;
  /** Totais de todas as empresas (monitoramento); `null` se não apurados. */
  totals: { pending: number; orphaned: number; missing: number; corrupt: number; untracked: number } | null;
}

interface LaudoReconciliationLogger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export interface LaudoReconciliationDeps {
  db: Pick<Database, "query" | "transaction">;
  /** Só leitura: a conciliação não apaga nem grava arquivo. */
  storage: Pick<PhotoStorage, "get">;
  lock: SessionAdvisoryLock;
  logger: LaudoReconciliationLogger;
  /** Encerramento pedido (sinal ou prazo): para antes do próximo item. */
  stopRequested?: () => boolean;
}

interface EmissionRow {
  id: string;
  inspection_id: string;
  object_key: string;
}
type LaudoFileRow = EmissionRow & { size_bytes: number; sha256: string };

class Abort extends Error {
  readonly reason: LaudoReconciliationAbortReason;
  constructor(reason: LaudoReconciliationAbortReason) {
    super(reason);
    this.reason = reason;
  }
}

export async function runLaudoReconciliation(deps: LaudoReconciliationDeps, settings: LaudoReconciliationSettings): Promise<LaudoReconciliationSummary> {
  if (![settings.batchSize, settings.recheckSeconds].every((value) => Number.isInteger(value) && value >= 1)) throw new RangeError("Configuração da conciliação inválida.");
  const { db, storage, lock, logger } = deps;
  const summary: LaudoReconciliationSummary = {
    status: "completed",
    abortReason: null,
    confirmed: 0,
    discarded: 0,
    orphaned: 0,
    filesOk: 0,
    failures: 0,
    totals: null,
  };
  if (!(await lock.tryAcquire())) {
    logger.info({ code: "LAUDO_RECONCILIATION_SKIPPED" }, "outra conciliação de laudos está em andamento");
    return { ...summary, status: "skipped" };
  }

  const inTenant = <T>(tenantId: string, work: (tx: DatabaseTransaction) => Promise<T>) =>
    db.transaction(async (tx) => {
      await tx.query(SET_TENANT_CONTEXT_SQL, [tenantId]);
      return work(tx);
    });
  const reserve = (tx: DatabaseTransaction, tenantId: string, id: string) => tx.query(RESERVE_EMISSION_SQL, [tenantId, id, RETRY_BASE_SECONDS, RETRY_MAX_SECONDS]);
  const checkpoint = () => {
    if (lock.isLost()) throw new Abort("lock_lost");
    if (deps.stopRequested?.()) throw new Abort("interrupted");
  };

  const tenants: string[] = [];
  let consecutiveFailures = 0;
  let bucketProven = false;
  /**
   * O bucket configurado é o que guarda os arquivos? Lê fotos registradas, primeiro da mesma empresa. `true` com a
   * primeira que existir; `false` se nenhuma existir ou não houver foto. Falha do armazenamento é lançada.
   */
  async function proveBucket(tenantId: string): Promise<boolean> {
    let left = MAX_BUCKET_WITNESSES;
    for (const candidate of [tenantId, ...tenants.filter((id) => id !== tenantId)]) {
      if (bucketProven || left <= 0) break;
      const photos = (await inTenant(candidate, (tx) => tx.query<{ object_key: string }>(BUCKET_WITNESSES_SQL, [candidate, left]))).rows;
      for (const photo of photos) {
        left -= 1;
        try {
          if ((await storage.get(photo.object_key)).length > 0) {
            bucketProven = true;
            break;
          }
        } catch (error) {
          if (!(error instanceof PhotoStorageError && error.code === "not_found")) throw error;
        }
      }
    }
    return bucketProven;
  }

  /** O PDF, `null` se comprovadamente não existe, ou `undefined` se não deu para saber (falha já registrada). */
  async function fetchFile(tenantId: string, row: EmissionRow): Promise<Buffer | null | undefined> {
    // O banco já garante a chave; uma chave diferente aqui não é consultada.
    if (row.object_key !== laudoObjectKey(tenantId, row.inspection_id, row.id)) throw new Error("Chave do laudo fora do formato.");
    let failure: string;
    try {
      const body = await storage.get(row.object_key);
      consecutiveFailures = 0;
      return body;
    } catch (error) {
      failure = error instanceof PhotoStorageError ? error.code : "unexpected";
    }
    let unproven = false;
    if (failure === "not_found") {
      try {
        if (await proveBucket(tenantId)) {
          consecutiveFailures = 0;
          return null;
        }
        unproven = true;
        failure = "unexpected";
      } catch (error) {
        if (!(error instanceof PhotoStorageError)) throw error;
        failure = error.code;
      }
    }
    summary.failures += 1;
    consecutiveFailures += 1;
    await inTenant(tenantId, (tx) => tx.query(RECORD_EMISSION_FAILURE_SQL, [tenantId, row.id, failure]));
    logger.warn({ code: "LAUDO_RECONCILIATION_RETRY", laudoId: row.id, failure }, "arquivo do laudo não conferido; nova tentativa agendada");
    if (unproven) throw new Abort("storage_unverified");
    if (failure === "rejected") throw new Abort("storage_rejected");
    if (consecutiveFailures >= MAX_CONSECUTIVE_FAILURES) throw new Abort("storage_unavailable");
    return undefined;
  }

  /** `false` quando não há mais pendentes nesta empresa. */
  async function settleNextPending(tenantId: string): Promise<boolean> {
    const claimed = await inTenant(tenantId, async (tx) => {
      const row = (await tx.query<EmissionRow & Record<string, unknown>>(CLAIM_PENDING_EMISSION_SQL, [tenantId, LAUDO_PENDING_MIN_AGE_SECONDS])).rows[0];
      if (!row) return null;
      const issued = (await tx.query<{ found: boolean }>(LAUDO_EXISTS_SQL, [tenantId, row.id])).rows[0]?.found === true;
      if (issued) await tx.query(SETTLE_EMISSION_SQL, [tenantId, row.id, "confirmed"]);
      else await reserve(tx, tenantId, row.id);
      return { row, issued };
    });
    if (!claimed) return false;
    if (claimed.issued) {
      summary.confirmed += 1;
      return true;
    }
    const file = await fetchFile(tenantId, claimed.row);
    if (file === undefined) return true;
    const state = file === null ? "discarded" : "orphaned";
    const settled = await inTenant(tenantId, (tx) => tx.query(SETTLE_EMISSION_SQL, [tenantId, claimed.row.id, state]));
    if (settled.rows.length === 1) summary[state] += 1;
    if (state === "orphaned") logger.warn({ code: "LAUDO_FILE_ORPHANED", laudoId: claimed.row.id }, "PDF sem laudo registrado; arquivo preservado para decisão manual");
    return true;
  }

  /** `false` quando não há mais laudos a conferir nesta empresa. */
  async function checkNextFile(tenantId: string, seen: Set<string>): Promise<boolean> {
    const row = await inTenant(tenantId, async (tx) => {
      const found = (await tx.query<LaudoFileRow & Record<string, unknown>>(CLAIM_LAUDO_FILE_SQL, [tenantId, settings.recheckSeconds])).rows[0];
      if (!found || seen.has(found.id)) return null;
      await reserve(tx, tenantId, found.id);
      return found;
    });
    if (!row) return false;
    seen.add(row.id);
    const file = await fetchFile(tenantId, row);
    if (file === undefined) return true;
    const status = file === null ? "missing" : file.length === Number(row.size_bytes) && createHash("sha256").update(file).digest("hex") === row.sha256 ? "ok" : "corrupt";
    await inTenant(tenantId, (tx) => tx.query(RECORD_LAUDO_FILE_SQL, [tenantId, row.id, status]));
    if (status === "ok") {
      bucketProven = true;
      summary.filesOk += 1;
    }
    else logger.error({ code: status === "missing" ? "LAUDO_FILE_MISSING" : "LAUDO_FILE_CORRUPT", laudoId: row.id }, "laudo emitido sem o PDF original; restaurar do backup");
    return true;
  }

  try {
    tenants.push(...(await db.query<{ id: string }>(LIST_TENANTS_SQL)).rows.map((row) => String(row.id)));
    let budget = settings.batchSize;
    // Pendências de todas as empresas primeiro; a conferência periódica usa o que sobrar.
    for (const step of ["pending", "files"] as const) {
      for (const tenantId of tenants) {
        const seen = new Set<string>();
        while (budget > 0) {
          checkpoint();
          if (!(step === "pending" ? await settleNextPending(tenantId) : await checkNextFile(tenantId, seen))) break;
          budget -= 1;
        }
      }
    }
    const totals = { pending: 0, orphaned: 0, missing: 0, corrupt: 0, untracked: 0 };
    for (const tenantId of tenants) {
      const { counts, untracked } = await inTenant(tenantId, async (tx) => ({
        counts: (await tx.query<Record<string, number>>(COUNT_EMISSIONS_SQL, [tenantId, LAUDO_PENDING_MIN_AGE_SECONDS])).rows[0],
        untracked: (await tx.query<{ id: string; total: number }>(UNTRACKED_LAUDOS_SQL, [tenantId, MAX_UNTRACKED_LOGGED])).rows,
      }));
      for (const key of ["pending", "orphaned", "missing", "corrupt"] as const) totals[key] += Number(counts?.[key] ?? 0);
      totals.untracked += Number(untracked[0]?.total ?? 0);
      for (const row of untracked) logger.error({ code: "LAUDO_WITHOUT_EMISSION", laudoId: row.id }, "laudo sem registro de emissão; laudo e PDF preservados");
    }
    summary.totals = totals;
  } catch (error) {
    summary.status = "aborted";
    summary.abortReason = error instanceof Abort ? error.reason : "database_error";
    if (!(error instanceof Abort)) {
      const code = (error as { code?: unknown } | null)?.code;
      logger.error({ code: "LAUDO_RECONCILIATION_FAILED", sqlState: typeof code === "string" && /^[A-Z0-9_]{1,40}$/.test(code) ? code : null }, "conciliação de laudos interrompida");
    }
  } finally {
    await lock.release();
  }
  logger[laudoReconciliationExitCode(summary) === 0 ? "info" : "error"]({ code: "LAUDO_RECONCILIATION_FINISHED", ...summary }, "conciliação de laudos encerrada");
  return summary;
}

/** 2 = interrompida, laudo emitido sem o PDF íntegro ou laudo sem emissão (repete até ser resolvido). Órfão só avisa no log. */
export function laudoReconciliationExitCode(summary: Pick<LaudoReconciliationSummary, "status" | "totals">): 0 | 2 {
  const { missing = 0, corrupt = 0, untracked = 0 } = summary.totals ?? {};
  return summary.status === "aborted" || missing + corrupt + untracked > 0 ? 2 : 0;
}
