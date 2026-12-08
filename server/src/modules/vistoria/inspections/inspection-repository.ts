import { assertTenantTransaction, type TenantTransaction } from "../../auth/tenant-transaction.ts";
import {
  escapeLikePattern,
  filledColumns,
  INSPECTION_LIST_SORTS,
  INSPECTION_PAGE_LIMITS,
  type CreateInspectionInput,
  type InspectionListFilters,
  type InspectionListSort,
} from "./inspection-input.ts";

/**
 * Repositório das vistorias (P1.4.4.3). Padrão de repositório de empresa:
 * - recebe `TenantTransaction` (contexto `app.tenant_id` já definido para a RLS);
 * - INSERT: `tenant_id` é a PRIMEIRA coluna, ligado a `$1` = `tx.scope.tenantId`;
 * - SELECT/UPDATE: filtro explícito `tenant_id = $1`;
 * - SQL fixo e parametrizado (filtros opcionais por `$n IS NULL OR ...`; a
 *   ordenação escolhe entre textos prontos);
 * - escopo do responsável decidido AQUI, a partir de `tx.scope.role`, com falha
 *   fechada: só SUPER_ADMIN vê a empresa toda; qualquer outro papel vê apenas
 *   as vistorias em que é o responsável.
 */

/** Responsável a filtrar: `null` só para SUPER_ADMIN (escopo da empresa). */
export function responsibleScopeOf(tx: TenantTransaction): string | null {
  assertTenantTransaction(tx);
  return tx.scope.role === "SUPER_ADMIN" ? null : tx.scope.accountId;
}

const DETAIL_COLUMNS = `id, number, status, inspection_type_id, responsible_account_id, created_by_account_id,
  inspection_date::text AS inspection_date, inspection_time::text AS inspection_time, location,
  client_name, client_document, client_phone, client_email,
  plate, chassis, renavam, brand, model, version, color, fuel, manufacture_year, model_year, mileage,
  situation, row_version, created_at, updated_at`;

const SUMMARY_COLUMNS = `id, number, status, inspection_type_id, responsible_account_id,
  inspection_date::text AS inspection_date, client_name, plate, brand, model, situation, created_at, updated_at`;

/** Tipo de vistoria ATIVO da empresa do escopo. */
export const ACTIVE_TYPE_EXISTS_SQL = "SELECT 1 FROM vistoria.inspection_types WHERE tenant_id = $1 AND id = $2 AND is_active";

/** Próximo número da empresa: atômico, na mesma transação (a linha fica bloqueada até o fim dela). */
export const NEXT_NUMBER_SQL = `INSERT INTO vistoria.inspection_counters (tenant_id, last_number) VALUES ($1, 1)
  ON CONFLICT (tenant_id) DO UPDATE SET last_number = vistoria.inspection_counters.last_number + 1, updated_at = now()
  RETURNING last_number`;

/** Rascunho: responsável = criador = conta da sessão ($3). */
export const INSERT_INSPECTION_SQL = `INSERT INTO vistoria.inspections (tenant_id, number, responsible_account_id, created_by_account_id,
  inspection_type_id, inspection_date, inspection_time, location,
  client_name, client_document, client_phone, client_email,
  plate, chassis, renavam, brand, model, version, color, fuel, manufacture_year, model_year, mileage, situation)
  VALUES ($1, $2, $3, $3, $4, $5::date, $6::time, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
  RETURNING ${DETAIL_COLUMNS}`;

export const INSERT_CREATED_EVENT_SQL = `INSERT INTO vistoria.inspection_events (tenant_id, inspection_id, account_id, event, from_status, to_status, changed_fields, row_version)
  VALUES ($1, $2, $3, 'created', NULL, 'DRAFT', $4::text[], 1)`;

export const GET_INSPECTION_SQL = `SELECT ${DETAIL_COLUMNS} FROM vistoria.inspections
  WHERE tenant_id = $1 AND id = $2 AND deleted_at IS NULL AND ($3::uuid IS NULL OR responsible_account_id = $3)`;

// Filtros escritos POR EXTENSO em cada instrução: o filtro de empresa nunca vem de um trecho interpolado
// (só a lista de colunas é interpolada). $1 empresa · $2 responsável (NULL só para SUPER_ADMIN) ·
// $3 status · $4 placa exata · $5 prefixo de placa (escapado) · $6 trecho do nome do cliente (escapado) ·
// $7 tipo · $8 limite · $9 deslocamento.
const LIST_SQL: Readonly<Record<InspectionListSort, string>> = Object.freeze({
  createdAt: `SELECT ${SUMMARY_COLUMNS} FROM vistoria.inspections
  WHERE tenant_id = $1 AND deleted_at IS NULL
    AND ($2::uuid IS NULL OR responsible_account_id = $2)
    AND ($3::text IS NULL OR status = $3)
    AND ($4::text IS NULL OR plate = $4)
    AND ($5::text IS NULL OR plate LIKE $5 || '%' ESCAPE '\\')
    AND ($6::text IS NULL OR client_name ILIKE '%' || $6 || '%' ESCAPE '\\')
    AND ($7::uuid IS NULL OR inspection_type_id = $7)
  ORDER BY created_at DESC, id DESC LIMIT $8 OFFSET $9`,
  number: `SELECT ${SUMMARY_COLUMNS} FROM vistoria.inspections
  WHERE tenant_id = $1 AND deleted_at IS NULL
    AND ($2::uuid IS NULL OR responsible_account_id = $2)
    AND ($3::text IS NULL OR status = $3)
    AND ($4::text IS NULL OR plate = $4)
    AND ($5::text IS NULL OR plate LIKE $5 || '%' ESCAPE '\\')
    AND ($6::text IS NULL OR client_name ILIKE '%' || $6 || '%' ESCAPE '\\')
    AND ($7::uuid IS NULL OR inspection_type_id = $7)
  ORDER BY number DESC LIMIT $8 OFFSET $9`,
  inspectionDate: `SELECT ${SUMMARY_COLUMNS} FROM vistoria.inspections
  WHERE tenant_id = $1 AND deleted_at IS NULL
    AND ($2::uuid IS NULL OR responsible_account_id = $2)
    AND ($3::text IS NULL OR status = $3)
    AND ($4::text IS NULL OR plate = $4)
    AND ($5::text IS NULL OR plate LIKE $5 || '%' ESCAPE '\\')
    AND ($6::text IS NULL OR client_name ILIKE '%' || $6 || '%' ESCAPE '\\')
    AND ($7::uuid IS NULL OR inspection_type_id = $7)
  ORDER BY inspection_date DESC NULLS LAST, created_at DESC, id DESC LIMIT $8 OFFSET $9`,
});

export const COUNT_INSPECTIONS_SQL = `SELECT count(*)::int AS total FROM vistoria.inspections
  WHERE tenant_id = $1 AND deleted_at IS NULL
    AND ($2::uuid IS NULL OR responsible_account_id = $2)
    AND ($3::text IS NULL OR status = $3)
    AND ($4::text IS NULL OR plate = $4)
    AND ($5::text IS NULL OR plate LIKE $5 || '%' ESCAPE '\\')
    AND ($6::text IS NULL OR client_name ILIKE '%' || $6 || '%' ESCAPE '\\')
    AND ($7::uuid IS NULL OR inspection_type_id = $7)`;

/** Todas as consultas deste repositório (para os testes de arquitetura e de guarda de SQL). */
export const INSPECTION_REPOSITORY_SQL: readonly string[] = Object.freeze([
  ACTIVE_TYPE_EXISTS_SQL,
  NEXT_NUMBER_SQL,
  INSERT_INSPECTION_SQL,
  INSERT_CREATED_EVENT_SQL,
  GET_INSPECTION_SQL,
  ...Object.values(LIST_SQL),
  COUNT_INSPECTIONS_SQL,
]);

interface InspectionRow {
  [column: string]: unknown;
  id: string;
  number: number;
  status: string;
  inspection_type_id: string | null;
  responsible_account_id: string;
  created_by_account_id?: string;
  inspection_date: string | null;
  inspection_time?: string | null;
  location?: string | null;
  client_name: string | null;
  client_document?: string | null;
  client_phone?: string | null;
  client_email?: string | null;
  plate: string | null;
  chassis?: string | null;
  renavam?: string | null;
  brand: string | null;
  model: string | null;
  version?: string | null;
  color?: string | null;
  fuel?: string | null;
  manufacture_year?: number | null;
  model_year?: number | null;
  mileage?: number | null;
  situation: string | null;
  row_version?: number;
  created_at: Date | string;
  updated_at: Date | string;
}

export interface InspectionView {
  id: string;
  number: number;
  status: string;
  inspectionTypeId: string | null;
  responsibleAccountId: string;
  createdByAccountId: string;
  inspectionDate: string | null;
  inspectionTime: string | null;
  location: string | null;
  clientName: string | null;
  clientDocument: string | null;
  clientPhone: string | null;
  clientEmail: string | null;
  plate: string | null;
  chassis: string | null;
  renavam: string | null;
  brand: string | null;
  model: string | null;
  version: string | null;
  color: string | null;
  fuel: string | null;
  manufactureYear: number | null;
  modelYear: number | null;
  mileage: number | null;
  situation: string | null;
  rowVersion: number;
  createdAt: string;
  updatedAt: string;
}

export type InspectionSummary = Pick<
  InspectionView,
  "id" | "number" | "status" | "inspectionTypeId" | "responsibleAccountId" | "inspectionDate" | "clientName" | "plate" | "brand" | "model" | "situation" | "createdAt" | "updatedAt"
>;

const iso = (value: Date | string) => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());

function toView(row: InspectionRow): InspectionView {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    inspectionTypeId: row.inspection_type_id,
    responsibleAccountId: row.responsible_account_id,
    createdByAccountId: row.created_by_account_id!,
    inspectionDate: row.inspection_date,
    inspectionTime: row.inspection_time ?? null,
    location: row.location ?? null,
    clientName: row.client_name,
    clientDocument: row.client_document ?? null,
    clientPhone: row.client_phone ?? null,
    clientEmail: row.client_email ?? null,
    plate: row.plate,
    chassis: row.chassis ?? null,
    renavam: row.renavam ?? null,
    brand: row.brand,
    model: row.model,
    version: row.version ?? null,
    color: row.color ?? null,
    fuel: row.fuel ?? null,
    manufactureYear: row.manufacture_year ?? null,
    modelYear: row.model_year ?? null,
    mileage: row.mileage ?? null,
    situation: row.situation,
    rowVersion: row.row_version!,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function toSummary(row: InspectionRow): InspectionSummary {
  return {
    id: row.id,
    number: row.number,
    status: row.status,
    inspectionTypeId: row.inspection_type_id,
    responsibleAccountId: row.responsible_account_id,
    inspectionDate: row.inspection_date,
    clientName: row.client_name,
    plate: row.plate,
    brand: row.brand,
    model: row.model,
    situation: row.situation,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

/** O tipo informado existe, está ativo e é da empresa do escopo? */
export async function activeInspectionTypeExists(tx: TenantTransaction, inspectionTypeId: string): Promise<boolean> {
  assertTenantTransaction(tx);
  const result = await tx.query(ACTIVE_TYPE_EXISTS_SQL, [tx.scope.tenantId, inspectionTypeId]);
  return (result.rowCount ?? 0) > 0;
}

/**
 * Cria o rascunho: número (contador da empresa), vistoria e evento `created`,
 * na MESMA transação. Empresa, responsável e criador vêm só de `tx.scope`.
 */
export async function insertDraftInspection(tx: TenantTransaction, input: CreateInspectionInput): Promise<InspectionView> {
  assertTenantTransaction(tx);
  const { tenantId, accountId } = tx.scope;
  const counter = await tx.query<{ last_number: number }>(NEXT_NUMBER_SQL, [tenantId]);
  const number = counter.rows[0]!.last_number;
  const inserted = await tx.query<InspectionRow>(INSERT_INSPECTION_SQL, [
    tenantId,
    number,
    accountId,
    input.inspectionTypeId,
    input.inspectionDate,
    input.inspectionTime,
    input.location,
    input.clientName,
    input.clientDocument,
    input.clientPhone,
    input.clientEmail,
    input.plate,
    input.chassis,
    input.renavam,
    input.brand,
    input.model,
    input.version,
    input.color,
    input.fuel,
    input.manufactureYear,
    input.modelYear,
    input.mileage,
    input.situation,
  ]);
  const row = inserted.rows[0]!;
  await tx.query(INSERT_CREATED_EVENT_SQL, [tenantId, row.id, accountId, filledColumns(input)]);
  return toView(row);
}

/** Vistoria do escopo (empresa + responsável, conforme o papel), não excluída; `null` se não existir ou não for visível. */
export async function findInspectionById(tx: TenantTransaction, id: string): Promise<InspectionView | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<InspectionRow>(GET_INSPECTION_SQL, [tx.scope.tenantId, id, responsibleScopeOf(tx)]);
  const row = result.rows[0];
  return row ? toView(row) : null;
}

/** Página filtrada (escopo do papel aplicado) e o total do mesmo filtro. */
export async function listInspections(
  tx: TenantTransaction,
  filters: InspectionListFilters,
): Promise<{ items: InspectionSummary[]; total: number }> {
  assertTenantTransaction(tx);
  const { maxLimit, maxOffset } = INSPECTION_PAGE_LIMITS;
  if (!Number.isInteger(filters.limit) || filters.limit < 1 || filters.limit > maxLimit) throw new RangeError("limit fora dos limites.");
  if (!Number.isInteger(filters.offset) || filters.offset < 0 || filters.offset > maxOffset) throw new RangeError("offset fora dos limites.");
  if (!(INSPECTION_LIST_SORTS as readonly string[]).includes(filters.sort)) throw new RangeError("sort inválido.");

  // Sem a empresa: ela entra explicitamente como $1 em cada chamada abaixo.
  const filterParams = [
    responsibleScopeOf(tx),
    filters.status,
    filters.plate !== null && filters.plateMatch === "exact" ? filters.plate : null,
    filters.plate !== null && filters.plateMatch === "prefix" ? escapeLikePattern(filters.plate) : null,
    filters.clientName !== null ? escapeLikePattern(filters.clientName) : null,
    filters.inspectionTypeId,
  ];
  const rows = await tx.query<InspectionRow>(LIST_SQL[filters.sort], [tx.scope.tenantId, ...filterParams, filters.limit, filters.offset]);
  const count = await tx.query<{ total: number }>(COUNT_INSPECTIONS_SQL, [tx.scope.tenantId, ...filterParams]);
  return { items: rows.rows.map(toSummary), total: count.rows[0]?.total ?? 0 };
}
