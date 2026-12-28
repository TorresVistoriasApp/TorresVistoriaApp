import { PhotoStorageError } from "../storage/photo-storage.ts";
import type { ObjectStore } from "../storage/r2-photo-storage.ts";
import { sha256Hex, type FileBackupStore, type ManifestEntry } from "./file-backup-store.ts";
import { BackupCipherError } from "./file-cipher.ts";

/**
 * Cópia independente das fotos e dos PDFs de laudo (docs/backup-recovery.md). Nunca apaga nem sobrescreve, em nenhum dos
 * dois lados. Não consulta o banco: copia tudo o que a API guarda, inclusive PDF ainda sem laudo.
 *
 * - `runFileBackup`: copia o que falta no destino e registra no manifesto. Repetir é seguro: um objeto que já esteja lá
 *   é aberto, conferido com o original e só então registrado;
 * - `verifyFileBackup`: baixa, abre e confere com o manifesto. Por padrão, 1/30 dos arquivos por dia.
 *
 * Logs: só contagens e códigos, nunca chaves.
 */

const SOURCE_PREFIX = "tenants/";
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
export const BACKED_UP_KEY = new RegExp(`^tenants/${UUID}/inspections/${UUID}/(?:photos/${UUID}|laudos/${UUID}\\.pdf)$`);
export const VERIFY_SLOTS = 30;
const CONCURRENCY = 4;
const FLUSH_EVERY = 200;
const MAX_FAILURES = 5;

interface Logger {
  info(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export interface FileBackupSummary {
  code: "FILE_BACKUP_FINISHED";
  status: "completed" | "incomplete";
  reason: string | null;
  startedAt: string;
  finishedAt: string;
  /** Arquivos no armazenamento principal. */
  sourceFiles: number;
  copied: number;
  copiedBytes: number;
  /** Copiados com o manifesto dizendo que já deveriam estar no destino: alguém os excluiu de lá. */
  restoredInBackup: number;
  /** No destino, e não mais no principal. Exclusão legítima de fotos passa por aqui. */
  onlyInBackup: number;
  /** Tamanho diferente do registrado, ou objeto do destino que não confere com o original. */
  mismatched: number;
  /** Fora do formato da API: não copiados. */
  ignored: number;
  failures: number;
}

export interface FileVerifySummary {
  code: "FILE_VERIFY_FINISHED";
  status: "completed" | "incomplete";
  reason: string | null;
  startedAt: string;
  finishedAt: string;
  manifestFiles: number;
  missing: number;
  verified: number;
  corrupt: number;
  keyMissing: number;
  failures: number;
}

/** Tarefas em paralelo, parando cedo se `stop` disser. */
export async function forEachLimited<T>(items: readonly T[], work: (item: T) => Promise<void>, stop: () => boolean): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      while (next < items.length && !stop()) await work(items[next++]!);
    }),
  );
}

export const failureCode = (error: unknown): string => (error instanceof PhotoStorageError ? error.code : error instanceof BackupCipherError ? error.code : "unexpected");

export async function runFileBackup(deps: { source: Pick<ObjectStore, "get" | "list">; backup: FileBackupStore; logger: Logger; stopRequested?: () => boolean; now?: () => Date }): Promise<FileBackupSummary> {
  const { source, backup, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const summary: FileBackupSummary = {
    code: "FILE_BACKUP_FINISHED", status: "completed", reason: null, startedAt: now().toISOString(), finishedAt: "",
    sourceFiles: 0, copied: 0, copiedBytes: 0, restoredInBackup: 0, onlyInBackup: 0, mismatched: 0, ignored: 0, failures: 0,
  };
  try {
    const { entries: manifest, needsFull } = await backup.loadManifest();
    const listed = await source.list(SOURCE_PREFIX);
    const files = listed.filter((entry) => BACKED_UP_KEY.test(entry.key));
    summary.sourceFiles = files.length;
    summary.ignored = listed.length - files.length;
    const present = await backup.list();
    const sourceKeys = new Set(files.map((entry) => entry.key));
    summary.onlyInBackup = [...present.keys()].filter((key) => !sourceKeys.has(key)).length;

    const todo = files.filter((entry) => {
      const known = manifest.get(entry.key);
      if (known && known.size !== entry.size) {
        summary.mismatched += 1;
        return false;
      }
      return !known || present.get(entry.key) !== known.size;
    });
    let pending: ManifestEntry[] = [];
    const flush = async () => {
      const batch = pending;
      pending = [];
      if (batch.length > 0) await backup.saveManifest("delta", batch);
    };
    const stop = () => summary.failures >= MAX_FAILURES || deps.stopRequested?.() === true;
    try {
      await forEachLimited(todo, async ({ key }) => {
        try {
          let body: Buffer;
          try {
            body = await source.get(key);
          } catch (error) {
            if (error instanceof PhotoStorageError && error.code === "not_found") return; // excluído durante a execução
            throw error;
          }
          const sha256 = sha256Hex(body);
          const known = manifest.get(key);
          if (known && known.sha256 !== sha256) {
            summary.mismatched += 1; // o principal mudou: a cópia registrada fica como está
            return;
          }
          if (await backup.add(key, body)) {
            summary.copied += 1;
            summary.copiedBytes += body.length;
            if (known) summary.restoredInBackup += 1;
          } else if (sha256Hex(await backup.read(key)) !== sha256) {
            summary.mismatched += 1;
            return;
          }
          const entry = { key, size: body.length, sha256, copiedAt: now().toISOString() };
          manifest.set(key, entry);
          pending.push(entry);
          if (pending.length >= FLUSH_EVERY) await flush();
        } catch (error) {
          summary.failures += 1;
          logger.error({ code: "FILE_BACKUP_COPY_FAILED", failure: failureCode(error) }, "arquivo não copiado; nova tentativa na próxima execução");
        }
      }, stop);
    } finally {
      await flush();
    }
    if (needsFull && manifest.size > 0) await backup.saveManifest("full", manifest.values());

    if (deps.stopRequested?.()) summary.reason = "interrupted";
    else if (summary.failures > 0) summary.reason = "copy_failed";
    else if (summary.mismatched > 0) summary.reason = "content_mismatch";
    else if (summary.restoredInBackup > 0) summary.reason = "backup_objects_were_missing";
    // Metade dos arquivos sumiu do principal: bucket errado ou perda em massa, não exclusão de fotos.
    else if (summary.onlyInBackup > files.length) summary.reason = "source_shrunk";
  } catch (error) {
    summary.reason = failureCode(error);
    summary.failures += 1;
  }
  if (summary.reason !== null) summary.status = "incomplete";
  summary.finishedAt = now().toISOString();
  logger[summary.status === "completed" ? "info" : "error"]({ ...summary }, "cópia dos arquivos encerrada");
  return summary;
}

const slotOf = (key: string) => Number.parseInt(sha256Hex(Buffer.from(key)).slice(0, 8), 16) % VERIFY_SLOTS;

export async function verifyFileBackup(deps: { backup: FileBackupStore; logger: Logger; all: boolean; stopRequested?: () => boolean; now?: () => Date }): Promise<FileVerifySummary> {
  const { backup, logger } = deps;
  const now = deps.now ?? (() => new Date());
  const summary: FileVerifySummary = {
    code: "FILE_VERIFY_FINISHED", status: "completed", reason: null, startedAt: now().toISOString(), finishedAt: "",
    manifestFiles: 0, missing: 0, verified: 0, corrupt: 0, keyMissing: 0, failures: 0,
  };
  try {
    const { entries } = await backup.loadManifest();
    const present = await backup.list();
    summary.manifestFiles = entries.size;
    summary.missing = [...entries.keys()].filter((key) => !present.has(key)).length;
    const slot = Math.floor(now().getTime() / 86_400_000) % VERIFY_SLOTS;
    const due = [...entries.values()].filter((entry) => present.has(entry.key) && (deps.all || slotOf(entry.key) === slot));
    await forEachLimited(due, async (entry) => {
      try {
        const body = await backup.read(entry.key);
        if (body.length === entry.size && sha256Hex(body) === entry.sha256) summary.verified += 1;
        else summary.corrupt += 1;
      } catch (error) {
        const failure = failureCode(error);
        if (failure === "corrupt") summary.corrupt += 1;
        else if (failure === "key_missing") summary.keyMissing += 1;
        else if (failure === "not_found") summary.missing += 1;
        else summary.failures += 1;
      }
    }, () => summary.failures >= MAX_FAILURES || deps.stopRequested?.() === true);
    if (summary.corrupt > 0) summary.reason = "corrupt";
    else if (summary.keyMissing > 0) summary.reason = "key_missing";
    else if (summary.missing > 0) summary.reason = "missing";
    else if (summary.failures > 0) summary.reason = "read_failed";
    else if (deps.stopRequested?.()) summary.reason = "interrupted";
  } catch (error) {
    summary.reason = failureCode(error);
    summary.failures += 1;
  }
  if (summary.reason !== null) summary.status = "incomplete";
  summary.finishedAt = now().toISOString();
  logger[summary.status === "completed" ? "info" : "error"]({ ...summary }, "verificação da cópia dos arquivos encerrada");
  return summary;
}
