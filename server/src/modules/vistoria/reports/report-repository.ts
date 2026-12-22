import { assertTenantTransaction, type TenantTransaction } from "../../auth/tenant-transaction.ts";
import type { PhotoMimeType } from "../photos/photo-input.ts";

/**
 * Consultas do relatório em PDF da vistoria (P1.6.9), no padrão dos repositórios de empresa: `TenantTransaction`
 * (contexto `app.tenant_id` da RLS já definido), filtro explícito pela empresa do escopo (`$1 = tx.scope.tenantId`),
 * SQL fixo e parametrizado, somente leitura. A vistoria em si e o checklist vêm dos repositórios já existentes.
 *
 * A chave do objeto das fotos é lida para a API buscar o arquivo no armazenamento privado; nunca entra no PDF nem
 * em resposta ou log.
 */

/** Nome de exibição da empresa do escopo (pode não existir). $1 empresa. */
export const GET_REPORT_TENANT_NAME_SQL = "SELECT display_name FROM tenancy.tenants WHERE id = $1";

/** Nome do tipo da vistoria, mesmo inativo (o tipo pode ter sido desativado depois). $1 empresa · $2 tipo. */
export const GET_REPORT_INSPECTION_TYPE_SQL = "SELECT name FROM vistoria.inspection_types WHERE tenant_id = $1 AND id = $2";

/** Fotos armazenadas e vigentes da vistoria, na ordem de envio, com a chave do objeto. $1 empresa · $2 vistoria. */
export const LIST_REPORT_PHOTOS_SQL = `SELECT id, category, mime_type, size_bytes, sha256, created_at, object_key FROM vistoria.inspection_photos
  WHERE tenant_id = $1 AND inspection_id = $2 AND stored_at IS NOT NULL AND deleted_at IS NULL
  ORDER BY created_at, id`;

export const REPORT_REPOSITORY_SQL: readonly string[] = Object.freeze([GET_REPORT_TENANT_NAME_SQL, GET_REPORT_INSPECTION_TYPE_SQL, LIST_REPORT_PHOTOS_SQL]);

/** Foto do relatório (só para a API; `objectKey` nunca sai dela). */
export interface ReportPhoto {
  id: string;
  category: string;
  mimeType: PhotoMimeType;
  sizeBytes: number;
  sha256: string;
  createdAt: string;
  objectKey: string;
}

export async function findReportTenantName(tx: TenantTransaction): Promise<string | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<{ display_name: string | null }>(GET_REPORT_TENANT_NAME_SQL, [tx.scope.tenantId]);
  return result.rows[0]?.display_name ?? null;
}

export async function findReportInspectionTypeName(tx: TenantTransaction, inspectionTypeId: string | null): Promise<string | null> {
  assertTenantTransaction(tx);
  if (inspectionTypeId === null) return null;
  const result = await tx.query<{ name: string }>(GET_REPORT_INSPECTION_TYPE_SQL, [tx.scope.tenantId, inspectionTypeId]);
  return result.rows[0]?.name ?? null;
}

export async function listReportPhotos(tx: TenantTransaction, inspectionId: string): Promise<ReportPhoto[]> {
  assertTenantTransaction(tx);
  const result = await tx.query<{
    id: string;
    category: string;
    mime_type: PhotoMimeType;
    size_bytes: number;
    sha256: string;
    created_at: Date | string;
    object_key: string;
  }>(LIST_REPORT_PHOTOS_SQL, [tx.scope.tenantId, inspectionId]);
  return result.rows.map((row) => ({
    id: row.id,
    category: row.category,
    mimeType: row.mime_type,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    createdAt: new Date(row.created_at).toISOString(),
    objectKey: row.object_key,
  }));
}
