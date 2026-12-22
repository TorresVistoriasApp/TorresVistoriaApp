import { assertTenantTransaction, type TenantTransaction } from "../../auth/tenant-transaction.ts";
import type { PhotoMimeType } from "./photo-input.ts";

/**
 * Repositório dos metadados das fotos (P1.6.7), no padrão dos repositórios de empresa:
 * - recebe `TenantTransaction` (contexto `app.tenant_id` já definido para a RLS);
 * - INSERT: `tenant_id` é a PRIMEIRA coluna, ligado a `$1` = `tx.scope.tenantId`;
 * - SELECT/UPDATE: filtro explícito `tenant_id = $1` e a vistoria do caminho;
 * - SQL fixo e parametrizado. O escopo da vistoria (empresa, responsável, rascunho) é conferido ANTES, pelo
 *   serviço, com a vistoria bloqueada; o banco confere de novo (gatilho, FK composta e CHECK da chave do objeto).
 *
 * A chave do objeto nunca sai da API: as visões públicas (`StoredPhoto`) não a têm.
 */

const PUBLIC_COLUMNS = "id, category, mime_type, size_bytes, width, height, sha256, created_by_account_id, created_at";

/** Envios pendentes contam para o limite só por este prazo (depois, são sobra a limpar). */
export const PHOTO_PENDING_WINDOW = "15 minutes";

/**
 * Registro da foto ANTES do arquivo (pendente). $1 empresa · $2 foto · $3 vistoria · $4 categoria · $5 chave ·
 * $6 tipo · $7 bytes · $8 largura · $9 altura · $10 sha256 · $11 conta.
 */
export const INSERT_PHOTO_SQL = `INSERT INTO vistoria.inspection_photos
  (tenant_id, id, inspection_id, category, object_key, mime_type, size_bytes, width, height, sha256, created_by_account_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  RETURNING ${PUBLIC_COLUMNS}`;

/** Fotos que ocupam vaga, por categoria: armazenadas e envios recentes em andamento. $1 empresa · $2 vistoria. */
export const COUNT_PHOTOS_SQL = `SELECT category, count(*)::int AS total FROM vistoria.inspection_photos
  WHERE tenant_id = $1 AND inspection_id = $2 AND deleted_at IS NULL
    AND (stored_at IS NOT NULL OR created_at > now() - interval '${PHOTO_PENDING_WINDOW}')
  GROUP BY category`;

/** Confirma o envio (arquivo gravado). $1 empresa · $2 foto · $3 vistoria. */
export const MARK_PHOTO_STORED_SQL = `UPDATE vistoria.inspection_photos SET stored_at = now()
  WHERE tenant_id = $1 AND id = $2 AND inspection_id = $3 AND stored_at IS NULL AND deleted_at IS NULL
  RETURNING ${PUBLIC_COLUMNS}`;

/** Fotos armazenadas e vigentes da vistoria, na ordem de envio. $1 empresa · $2 vistoria. */
export const LIST_PHOTOS_SQL = `SELECT ${PUBLIC_COLUMNS} FROM vistoria.inspection_photos
  WHERE tenant_id = $1 AND inspection_id = $2 AND stored_at IS NOT NULL AND deleted_at IS NULL
  ORDER BY created_at, id`;

/** Uma foto armazenada e vigente da vistoria, com a chave do objeto (só para a API). $1 empresa · $2 vistoria · $3 foto. */
export const GET_PHOTO_SQL = `SELECT ${PUBLIC_COLUMNS}, object_key FROM vistoria.inspection_photos
  WHERE tenant_id = $1 AND inspection_id = $2 AND id = $3 AND stored_at IS NOT NULL AND deleted_at IS NULL`;

/** Exclusão lógica (foto armazenada ou envio descartado). $1 empresa · $2 vistoria · $3 foto · $4 conta. */
export const MARK_PHOTO_DELETED_SQL = `UPDATE vistoria.inspection_photos SET deleted_at = now(), deleted_by_account_id = $4
  WHERE tenant_id = $1 AND inspection_id = $2 AND id = $3 AND deleted_at IS NULL
  RETURNING id, object_key`;

/** Arquivo removido do armazenamento. $1 empresa · $2 foto. */
export const MARK_PHOTO_PURGED_SQL = `UPDATE vistoria.inspection_photos SET purged_at = now()
  WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NOT NULL AND purged_at IS NULL
  RETURNING id`;

export const PHOTO_REPOSITORY_SQL: readonly string[] = Object.freeze([
  INSERT_PHOTO_SQL,
  COUNT_PHOTOS_SQL,
  MARK_PHOTO_STORED_SQL,
  LIST_PHOTOS_SQL,
  GET_PHOTO_SQL,
  MARK_PHOTO_DELETED_SQL,
  MARK_PHOTO_PURGED_SQL,
]);

type PhotoRow = {
  id: string;
  category: string;
  mime_type: PhotoMimeType;
  size_bytes: number;
  width: number;
  height: number;
  sha256: string;
  created_by_account_id: string;
  created_at: Date | string;
};

/** Foto como a API mostra (sem chave do objeto). */
export interface StoredPhoto {
  id: string;
  category: string;
  mimeType: PhotoMimeType;
  sizeBytes: number;
  width: number;
  height: number;
  sha256: string;
  createdByAccountId: string;
  createdAt: string;
}

const toPhoto = (row: PhotoRow): StoredPhoto => ({
  id: row.id,
  category: row.category,
  mimeType: row.mime_type,
  sizeBytes: row.size_bytes,
  width: row.width,
  height: row.height,
  sha256: row.sha256,
  createdByAccountId: row.created_by_account_id,
  createdAt: new Date(row.created_at).toISOString(),
});

export interface NewPhotoRecord {
  id: string;
  inspectionId: string;
  category: string;
  objectKey: string;
  mimeType: PhotoMimeType;
  sizeBytes: number;
  width: number;
  height: number;
  sha256: string;
}

export async function insertPendingPhoto(tx: TenantTransaction, record: NewPhotoRecord): Promise<StoredPhoto> {
  assertTenantTransaction(tx);
  const result = await tx.query<PhotoRow>(INSERT_PHOTO_SQL, [
    tx.scope.tenantId,
    record.id,
    record.inspectionId,
    record.category,
    record.objectKey,
    record.mimeType,
    record.sizeBytes,
    record.width,
    record.height,
    record.sha256,
    tx.scope.accountId,
  ]);
  return toPhoto(result.rows[0]!);
}

/** Vagas ocupadas por categoria. */
export async function countPhotosByCategory(tx: TenantTransaction, inspectionId: string): Promise<Map<string, number>> {
  assertTenantTransaction(tx);
  const result = await tx.query<{ category: string; total: number }>(COUNT_PHOTOS_SQL, [tx.scope.tenantId, inspectionId]);
  return new Map(result.rows.map((row) => [row.category, Number(row.total)]));
}

/** `null` se a foto não está mais pendente (excluída ou já confirmada). */
export async function markPhotoStored(tx: TenantTransaction, inspectionId: string, photoId: string): Promise<StoredPhoto | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<PhotoRow>(MARK_PHOTO_STORED_SQL, [tx.scope.tenantId, photoId, inspectionId]);
  return result.rows[0] ? toPhoto(result.rows[0]) : null;
}

export async function listStoredPhotos(tx: TenantTransaction, inspectionId: string): Promise<StoredPhoto[]> {
  assertTenantTransaction(tx);
  const result = await tx.query<PhotoRow>(LIST_PHOTOS_SQL, [tx.scope.tenantId, inspectionId]);
  return result.rows.map(toPhoto);
}

/** Foto vigente com a chave do objeto; `null` se não existir nesta vistoria e empresa. */
export async function findStoredPhoto(tx: TenantTransaction, inspectionId: string, photoId: string): Promise<{ photo: StoredPhoto; objectKey: string } | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<PhotoRow & { object_key: string }>(GET_PHOTO_SQL, [tx.scope.tenantId, inspectionId, photoId]);
  const row = result.rows[0];
  return row ? { photo: toPhoto(row), objectKey: row.object_key } : null;
}

/** Exclusão lógica. `null` se não havia foto vigente com esse id nesta vistoria e empresa. */
export async function markPhotoDeleted(tx: TenantTransaction, inspectionId: string, photoId: string): Promise<{ id: string; objectKey: string } | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<{ id: string; object_key: string }>(MARK_PHOTO_DELETED_SQL, [tx.scope.tenantId, inspectionId, photoId, tx.scope.accountId]);
  const row = result.rows[0];
  return row ? { id: row.id, objectKey: row.object_key } : null;
}

export async function markPhotoPurged(tx: TenantTransaction, photoId: string): Promise<boolean> {
  assertTenantTransaction(tx);
  const result = await tx.query<{ id: string }>(MARK_PHOTO_PURGED_SQL, [tx.scope.tenantId, photoId]);
  return result.rows.length === 1;
}
