import { failureCode, forEachLimited } from "../../../infra/backup/file-backup.ts";
import { sha256Hex, type FileBackupStore } from "../../../infra/backup/file-backup-store.ts";
import { PhotoStorageError } from "../../../infra/storage/photo-storage.ts";
import type { ObjectStore } from "../../../infra/storage/r2-photo-storage.ts";
import { SET_TENANT_CONTEXT_SQL } from "../../auth/tenant-transaction.ts";

/**
 * Banco restaurado × arquivos (docs/backup-recovery.md). Restaurar o banco NÃO traz os arquivos, e pode trazer de volta
 * referências a arquivos que já não existem.
 *
 * - `restoreMissingFiles`: para cada arquivo que o BANCO espera e o bucket principal não tem, traz a cópia do backup. Foto
 *   já removida pela limpeza não volta. Nunca sobrescreve nem apaga;
 * - `checkFiles`: baixa e confere (tamanho e SHA-256) tudo o que o banco espera, e aponta o que sobra. Só leitura.
 *
 * Nada é corrigido no banco e nenhum arquivo é apagado: cada divergência vira uma linha do relatório, com o id do laudo ou
 * da foto. Lê com o dono do banco, uma empresa por vez, porque a RLS vale também para ele.
 */

const SOURCE_PREFIX = "tenants/";
const LIST_TENANTS_SQL = "SELECT id FROM tenancy.tenants ORDER BY id";
export const RECOVERY_PHOTOS_SQL = `SELECT id, object_key, size_bytes, sha256, stored_at IS NOT NULL AS stored, deleted_at IS NOT NULL AS deleted, purged_at IS NOT NULL AS purged
  FROM vistoria.inspection_photos WHERE tenant_id = $1`;
export const RECOVERY_LAUDOS_SQL = `SELECT id, object_key, size_bytes, sha256 FROM vistoria.inspection_laudos WHERE tenant_id = $1`;
export const RECOVERY_EMISSIONS_SQL = `SELECT id, object_key, state FROM vistoria.inspection_laudo_emissions WHERE tenant_id = $1`;

export interface RecoveryClient {
  query<Row extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: Row[] }>;
}
interface FileRow {
  id: string;
  object_key: string;
  size_bytes: number;
  sha256: string;
}
type PhotoRow = FileRow & { stored: boolean; deleted: boolean; purged: boolean };
type EmissionRow = { id: string; object_key: string; state: "pending" | "confirmed" | "discarded" | "orphaned" };

interface Logger {
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

/** Tudo o que o banco sabe dos arquivos, numa única fotografia (transação só de leitura). */
async function readDatabase(client: RecoveryClient) {
  const photos: PhotoRow[] = [];
  const laudos: FileRow[] = [];
  const emissions: EmissionRow[] = [];
  await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  try {
    for (const { id } of (await client.query<{ id: string }>(LIST_TENANTS_SQL)).rows) {
      await client.query(SET_TENANT_CONTEXT_SQL, [id]);
      photos.push(...(await client.query<PhotoRow>(RECOVERY_PHOTOS_SQL, [id])).rows);
      laudos.push(...(await client.query<FileRow>(RECOVERY_LAUDOS_SQL, [id])).rows);
      emissions.push(...(await client.query<EmissionRow>(RECOVERY_EMISSIONS_SQL, [id])).rows);
    }
  } finally {
    await client.query("ROLLBACK");
  }
  return { photos, laudos, emissions };
}

export interface RestoreFilesSummary {
  code: "RECOVERY_FILES_FINISHED";
  status: "completed" | "incomplete";
  expected: number;
  alreadyPresent: number;
  restored: number;
  restoredBytes: number;
  /** Nem no principal nem no backup. */
  notInBackup: number;
  /** A cópia não abre ou não confere com o banco: não foi gravada. */
  rejected: number;
  failures: number;
  seconds: number;
}

export async function restoreMissingFiles(deps: { client: RecoveryClient; storage: Pick<ObjectStore, "put" | "list">; backup: FileBackupStore; logger: Logger }): Promise<RestoreFilesSummary> {
  const started = Date.now();
  const { photos, laudos, emissions } = await readDatabase(deps.client);
  const laudoIds = new Set(laudos.map((row) => row.id));
  const wanted: Array<{ kind: "photo" | "laudo" | "emission"; id: string; key: string; size?: number; sha256?: string }> = [
    ...laudos.map((row) => ({ kind: "laudo" as const, id: row.id, key: row.object_key, size: Number(row.size_bytes), sha256: row.sha256 })),
    ...photos.filter((row) => row.stored && !row.deleted).map((row) => ({ kind: "photo" as const, id: row.id, key: row.object_key, size: Number(row.size_bytes), sha256: row.sha256 })),
    // PDF preservado de emissão não apurada ou órfã: sem hash no banco; a cifra autentica o conteúdo.
    ...emissions.filter((row) => (row.state === "pending" || row.state === "orphaned") && !laudoIds.has(row.id)).map((row) => ({ kind: "emission" as const, id: row.id, key: row.object_key })),
  ];
  const present = new Set((await deps.storage.list(SOURCE_PREFIX)).map((entry) => entry.key));
  const summary: RestoreFilesSummary = { code: "RECOVERY_FILES_FINISHED", status: "completed", expected: wanted.length, alreadyPresent: 0, restored: 0, restoredBytes: 0, notInBackup: 0, rejected: 0, failures: 0, seconds: 0 };
  await forEachLimited(wanted, async (item) => {
    if (present.has(item.key)) {
      summary.alreadyPresent += 1;
      return;
    }
    let failure: string;
    try {
      const body = await deps.backup.read(item.key);
      if (item.sha256 !== undefined && (body.length !== item.size || sha256Hex(body) !== item.sha256)) failure = "hash_mismatch";
      else {
        await deps.storage.put(item.key, body, item.kind === "photo" ? imageType(body) : "application/pdf", sha256Hex(body));
        summary.restored += 1;
        summary.restoredBytes += body.length;
        return;
      }
    } catch (error) {
      failure = failureCode(error);
    }
    // Emissão interrompida pode nunca ter gravado o PDF: não é perda.
    if (failure === "not_found" && item.kind === "emission") return;
    if (failure === "not_found") summary.notInBackup += 1;
    else if (["corrupt", "key_missing", "hash_mismatch"].includes(failure)) summary.rejected += 1;
    else summary.failures += 1;
    deps.logger.error({ code: "RECOVERY_FILE_NOT_RESTORED", kind: item.kind, id: item.id, failure }, "arquivo não restaurado");
  }, () => summary.failures >= 20);
  if (summary.notInBackup + summary.rejected + summary.failures > 0) summary.status = "incomplete";
  summary.seconds = Math.round((Date.now() - started) / 100) / 10;
  deps.logger[summary.status === "completed" ? "info" : "error"]({ ...summary }, "restauração dos arquivos encerrada");
  return summary;
}

/** O tipo gravado só orienta o armazenamento: a API usa o do banco. */
function imageType(body: Buffer): string {
  if (body.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return "image/jpeg";
  if (body.subarray(1, 4).toString("latin1") === "PNG") return "image/png";
  return "image/webp";
}

export interface RecoveryCheckSummary {
  code: "RECOVERY_CHECK_FINISHED";
  /** `ok`: nada a fazer. `attention`: há itens no relatório. `incomplete`: algo não pôde ser verificado. */
  status: "ok" | "attention" | "incomplete";
  laudos: number;
  photos: number;
  verified: number;
  laudosMissingPdf: number;
  photosMissing: number;
  hashMismatch: number;
  pdfsWithoutLaudo: number;
  photosOrphaned: number;
  laudosWithoutEmission: number;
  emissionsUnsettled: number;
  unverifiable: number;
  unknownObjects: number;
  seconds: number;
}

export async function checkFiles(deps: { client: RecoveryClient; storage: Pick<ObjectStore, "get" | "list">; logger: Logger }): Promise<RecoveryCheckSummary> {
  const started = Date.now();
  const { photos, laudos, emissions } = await readDatabase(deps.client);
  const live = photos.filter((row) => row.stored && !row.deleted);
  const summary: RecoveryCheckSummary = {
    code: "RECOVERY_CHECK_FINISHED", status: "ok", laudos: laudos.length, photos: live.length, verified: 0, laudosMissingPdf: 0, photosMissing: 0, hashMismatch: 0,
    pdfsWithoutLaudo: 0, photosOrphaned: 0, laudosWithoutEmission: 0, emissionsUnsettled: 0, unverifiable: 0, unknownObjects: 0, seconds: 0,
  };
  const report = (problem: keyof RecoveryCheckSummary, kind: string, id: string | null, detail: Record<string, unknown> = {}) => {
    (summary[problem] as number) += 1;
    deps.logger.warn({ code: "RECOVERY_PROBLEM", problem, kind, id, ...detail }, "divergência entre o banco e os arquivos");
  };

  const listed = new Set((await deps.storage.list(SOURCE_PREFIX)).map((entry) => entry.key));
  const files = [...laudos.map((row) => ({ ...row, kind: "laudo" as const })), ...live.map((row) => ({ ...row, kind: "photo" as const }))];
  await forEachLimited(files, async (row) => {
    try {
      const body = await deps.storage.get(row.object_key);
      if (body.length === Number(row.size_bytes) && sha256Hex(body) === row.sha256) summary.verified += 1;
      else report("hashMismatch", row.kind, row.id);
    } catch (error) {
      // Só conta como ausente se a listagem concorda: um bucket fora do ar não prova nada.
      if (error instanceof PhotoStorageError && error.code === "not_found" && !listed.has(row.object_key)) report(row.kind === "laudo" ? "laudosMissingPdf" : "photosMissing", row.kind, row.id);
      else report("unverifiable", row.kind, row.id, { failure: failureCode(error) });
    }
  }, () => false);

  const laudoIds = new Set(laudos.map((row) => row.id));
  const settled = new Map(emissions.map((row) => [row.id, row.state]));
  for (const row of laudos) if (!["pending", "confirmed"].includes(settled.get(row.id) ?? "")) report("laudosWithoutEmission", "laudo", row.id);
  for (const row of emissions) if (row.state === "pending") report("emissionsUnsettled", "emission", row.id, { file: listed.has(row.object_key) });

  const known = new Set([...laudos.map((row) => row.object_key), ...emissions.filter((row) => row.state === "pending").map((row) => row.object_key), ...photos.filter((row) => !row.purged).map((row) => row.object_key)]);
  for (const key of listed) {
    if (known.has(key)) continue;
    const match = /\/(photos|laudos)\/([0-9a-f-]{36})(?:\.pdf)?$/.exec(key);
    if (match?.[1] === "photos") report("photosOrphaned", "photo", match[2]!);
    else if (match && !laudoIds.has(match[2]!)) report("pdfsWithoutLaudo", "pdf", match[2]!, { emission: settled.get(match[2]!) ?? null });
    else report("unknownObjects", "object", null);
  }
  if (summary.unverifiable > 0) summary.status = "incomplete";
  else if (summary.verified < files.length || summary.pdfsWithoutLaudo + summary.photosOrphaned + summary.laudosWithoutEmission + summary.emissionsUnsettled + summary.unknownObjects > 0) summary.status = "attention";
  summary.seconds = Math.round((Date.now() - started) / 100) / 10;
  deps.logger[summary.status === "ok" ? "info" : "error"]({ ...summary }, "conferência entre banco e arquivos encerrada");
  return summary;
}
