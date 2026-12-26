import { assertTenantTransaction, type TenantTransaction } from "../../auth/tenant-transaction.ts";

/**
 * Repositório do catálogo de tipos de vistoria (P1.4.4.2).
 *
 * Regras do padrão de repositório de empresa:
 * - recebe `TenantTransaction` (nunca `tenantId` solto) e a valida com
 *   `assertTenantTransaction`: só transações de `withTenantTransaction`, com
 *   `app.tenant_id` já definido para a RLS;
 * - TODA consulta filtra `tenant_id = $1` com `tx.scope.tenantId` (primeira
 *   barreira; a RLS é a segunda);
 * - SQL fixo e parametrizado: a ordenação escolhe entre textos prontos, nada da
 *   entrada é concatenado.
 */

export const INSPECTION_TYPE_SORTS = ["sortOrder", "name"] as const;
export type InspectionTypeSort = (typeof INSPECTION_TYPE_SORTS)[number];

export const INSPECTION_TYPE_PAGE_LIMITS = Object.freeze({ defaultLimit: 50, maxLimit: 100, maxOffset: 10_000 });

export interface InspectionTypePageRequest {
  limit: number;
  offset: number;
  sort: InspectionTypeSort;
}

export interface InspectionTypeView {
  id: string;
  name: string;
  /** Decimal com 2 casas, como texto (sem arredondamento de ponto flutuante). */
  price: string;
  sortOrder: number;
}

export interface InspectionTypeListResult {
  items: InspectionTypeView[];
  total: number;
}

const COLUMNS = "id, name, price::text AS price, sort_order";

const LIST_SQL: Readonly<Record<InspectionTypeSort, string>> = Object.freeze({
  sortOrder: `SELECT ${COLUMNS} FROM vistoria.inspection_types WHERE tenant_id = $1 AND is_active ORDER BY sort_order, name, id LIMIT $2 OFFSET $3`,
  name: `SELECT ${COLUMNS} FROM vistoria.inspection_types WHERE tenant_id = $1 AND is_active ORDER BY lower(name), id LIMIT $2 OFFSET $3`,
});

export const COUNT_ACTIVE_INSPECTION_TYPES_SQL =
  "SELECT count(*)::int AS total FROM vistoria.inspection_types WHERE tenant_id = $1 AND is_active";

/** Consultas de LEITURA deste repositório (só tipos ativos). As escritas estão em INSPECTION_TYPE_WRITE_SQL. */
export const INSPECTION_TYPE_REPOSITORY_SQL: readonly string[] = Object.freeze([...Object.values(LIST_SQL), COUNT_ACTIVE_INSPECTION_TYPES_SQL]);

/**
 * Cadastro (P1.7.5): empresa do escopo, nome e preço; `id`, ativo (true), ordem (0) e datas ficam com o padrão da
 * tabela. O índice único (empresa, lower(nome)) recusa nome repetido (23505).
 */
export const INSERT_INSPECTION_TYPE_SQL = `INSERT INTO vistoria.inspection_types (tenant_id, name, price) VALUES ($1, $2, $3::numeric) RETURNING ${COLUMNS}`;

/**
 * Edição (P1.7.5): só nome e preço de um tipo ATIVO da empresa do escopo (`NULL` mantém o valor atual). Empresa,
 * ativo/inativo e ordem nunca mudam aqui; o vínculo das vistorias (FK por empresa e id) continua o mesmo.
 */
export const UPDATE_INSPECTION_TYPE_SQL =
  `UPDATE vistoria.inspection_types SET name = COALESCE($3::text, name), price = COALESCE($4::numeric, price) WHERE tenant_id = $1 AND id = $2 AND is_active RETURNING ${COLUMNS}`;

/** Escritas deste repositório (para os testes de arquitetura e da guarda de SQL). */
export const INSPECTION_TYPE_WRITE_SQL: readonly string[] = Object.freeze([INSERT_INSPECTION_TYPE_SQL, UPDATE_INSPECTION_TYPE_SQL]);

interface InspectionTypeRow {
  [column: string]: unknown;
  id: string;
  name: string;
  price: string;
  sort_order: number;
}

const toView = (row: InspectionTypeRow): InspectionTypeView => ({ id: row.id, name: row.name, price: row.price, sortOrder: row.sort_order });

/** Página dentro dos limites (defesa em profundidade: a rota já valida). */
export function assertInspectionTypePage(page: InspectionTypePageRequest): void {
  const { maxLimit, maxOffset } = INSPECTION_TYPE_PAGE_LIMITS;
  if (!Number.isInteger(page.limit) || page.limit < 1 || page.limit > maxLimit) throw new RangeError("limit fora dos limites.");
  if (!Number.isInteger(page.offset) || page.offset < 0 || page.offset > maxOffset) throw new RangeError("offset fora dos limites.");
  if (!(INSPECTION_TYPE_SORTS as readonly string[]).includes(page.sort)) throw new RangeError("sort inválido.");
}

/** Tipos ATIVOS da empresa do escopo, paginados, e o total de ativos. */
export async function listActiveInspectionTypes(tx: TenantTransaction, page: InspectionTypePageRequest): Promise<InspectionTypeListResult> {
  assertTenantTransaction(tx);
  assertInspectionTypePage(page);
  const tenantId = tx.scope.tenantId;
  const rows = await tx.query<InspectionTypeRow>(LIST_SQL[page.sort], [tenantId, page.limit, page.offset]);
  const count = await tx.query<{ total: number }>(COUNT_ACTIVE_INSPECTION_TYPES_SQL, [tenantId]);
  return {
    items: rows.rows.map(toView),
    total: count.rows[0]?.total ?? 0,
  };
}

/** Cadastra um tipo ATIVO na empresa do escopo. Nome e preço já validados (inspection-type-input.ts). */
export async function insertInspectionType(tx: TenantTransaction, input: { name: string; price: string }): Promise<InspectionTypeView> {
  assertTenantTransaction(tx);
  const result = await tx.query<InspectionTypeRow>(INSERT_INSPECTION_TYPE_SQL, [tx.scope.tenantId, input.name, input.price]);
  const row = result.rows[0];
  if (!row) throw new Error("insertInspectionType: tipo não gravado.");
  return toView(row);
}

/** Altera nome e/ou preço de um tipo ATIVO da empresa do escopo; `null` se não houver (outra empresa, inativo, inexistente). */
export async function updateActiveInspectionType(
  tx: TenantTransaction,
  id: string,
  changes: { name?: string; price?: string },
): Promise<InspectionTypeView | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<InspectionTypeRow>(UPDATE_INSPECTION_TYPE_SQL, [tx.scope.tenantId, id, changes.name ?? null, changes.price ?? null]);
  const row = result.rows[0];
  return row ? toView(row) : null;
}
