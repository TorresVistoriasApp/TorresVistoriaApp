import { assertTenantTransaction, type TenantTransaction } from "../../auth/tenant-transaction.ts";
import type { ChecklistStatus, SaveChecklistItemInput } from "./checklist-input.ts";

/**
 * Repositório das respostas do checklist (P1.6.5), no padrão dos repositórios de empresa:
 * - recebe `TenantTransaction` (contexto `app.tenant_id` já definido para a RLS);
 * - INSERT: `tenant_id` é a PRIMEIRA coluna, ligado a `$1` = `tx.scope.tenantId`;
 * - SELECT/UPDATE: filtro explícito `tenant_id = $1`;
 * - SQL fixo e parametrizado. O escopo da vistoria (empresa, responsável, rascunho) é conferido ANTES, pelo
 *   serviço, com a vistoria bloqueada na mesma transação; o banco confere de novo o rascunho (gatilho).
 */

const ITEM_COLUMNS = "category, item_name, status, notes, row_version, updated_at";

/** Respostas gravadas de uma vistoria. $1 empresa · $2 vistoria. */
export const LIST_CHECKLIST_ITEMS_SQL = `SELECT ${ITEM_COLUMNS} FROM vistoria.inspection_checklist_items
  WHERE tenant_id = $1 AND inspection_id = $2`;

/**
 * Primeira resposta de um item. $1 empresa · $2 vistoria · $3 categoria · $4 item · $5 status · $6 observação · $7 conta.
 * Sem ON CONFLICT: o serviço bloqueia a vistoria (FOR UPDATE) antes de ler e gravar, então duas primeiras respostas do
 * mesmo item não correm em paralelo pela API; fora dela, a chave única recusa a segunda.
 */
export const INSERT_CHECKLIST_ITEM_SQL = `INSERT INTO vistoria.inspection_checklist_items
  (tenant_id, inspection_id, category, item_name, status, notes, created_by_account_id, updated_by_account_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
  RETURNING ${ITEM_COLUMNS}`;

/** Resposta na versão esperada. $1 empresa · $2 vistoria · $3 categoria · $4 item · $5 status · $6 observação · $7 conta · $8 versão. */
export const UPDATE_CHECKLIST_ITEM_SQL = `UPDATE vistoria.inspection_checklist_items
  SET status = $5, notes = $6, updated_by_account_id = $7
  WHERE tenant_id = $1 AND inspection_id = $2 AND category = $3 AND item_name = $4 AND row_version = $8
  RETURNING ${ITEM_COLUMNS}`;

export const CHECKLIST_REPOSITORY_SQL: readonly string[] = Object.freeze([LIST_CHECKLIST_ITEMS_SQL, INSERT_CHECKLIST_ITEM_SQL, UPDATE_CHECKLIST_ITEM_SQL]);

type ChecklistItemRow = {
  category: string;
  item_name: string;
  status: ChecklistStatus;
  notes: string | null;
  row_version: number;
  updated_at: Date | string;
};

/** Resposta gravada de um item. */
export interface StoredChecklistItem {
  category: string;
  itemName: string;
  status: ChecklistStatus;
  notes: string | null;
  rowVersion: number;
  updatedAt: string;
}

const toItem = (row: ChecklistItemRow): StoredChecklistItem => ({
  category: row.category,
  itemName: row.item_name,
  status: row.status,
  notes: row.notes,
  rowVersion: row.row_version,
  updatedAt: new Date(row.updated_at).toISOString(),
});

export async function listChecklistItems(tx: TenantTransaction, inspectionId: string): Promise<StoredChecklistItem[]> {
  assertTenantTransaction(tx);
  const result = await tx.query<ChecklistItemRow>(LIST_CHECKLIST_ITEMS_SQL, [tx.scope.tenantId, inspectionId]);
  return result.rows.map(toItem);
}

/** Primeira resposta. */
export async function insertChecklistItem(tx: TenantTransaction, inspectionId: string, input: SaveChecklistItemInput): Promise<StoredChecklistItem | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<ChecklistItemRow>(INSERT_CHECKLIST_ITEM_SQL, [
    tx.scope.tenantId,
    inspectionId,
    input.category,
    input.itemName,
    input.status,
    input.notes,
    tx.scope.accountId,
  ]);
  return result.rows[0] ? toItem(result.rows[0]) : null;
}

/** Nova resposta na versão esperada. `null` se a versão não é mais a atual. */
export async function updateChecklistItem(tx: TenantTransaction, inspectionId: string, input: SaveChecklistItemInput): Promise<StoredChecklistItem | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<ChecklistItemRow>(UPDATE_CHECKLIST_ITEM_SQL, [
    tx.scope.tenantId,
    inspectionId,
    input.category,
    input.itemName,
    input.status,
    input.notes,
    tx.scope.accountId,
    input.rowVersion,
  ]);
  return result.rows[0] ? toItem(result.rows[0]) : null;
}
