import { assertTenantTransaction, type TenantTransaction } from "../../auth/tenant-transaction.ts";
import { responsibleScopeOf } from "../inspections/inspection-repository.ts";
import {
  assertDashboardYear,
  DASHBOARD_BRAND_TOP_LIMIT,
  type BrandRow,
  type DashboardScope,
  type InspectionStatusTotals,
  type MonthlyCountRow,
} from "./dashboard-input.ts";

/**
 * Repositório do Dashboard (P1.7.1): só AGREGAÇÕES de `vistoria.inspections`, calculadas no PostgreSQL
 * (nenhuma linha de vistoria chega à aplicação). Mesmo padrão dos repositórios de empresa:
 * - recebe `TenantTransaction` (contexto `app.tenant_id` já definido para a RLS);
 * - filtro explícito `tenant_id = $1` (empresa do escopo) em toda instrução, além da RLS;
 * - responsável em `$2`, decidido por `responsibleScopeOf(tx)` (a MESMA regra da listagem: `null` só para
 *   SUPER_ADMIN; qualquer outro papel vê apenas as vistorias em que é o responsável), aplicado no WHERE,
 *   ANTES de qualquer COUNT/GROUP BY — nenhuma vistoria de outro responsável entra em contagem, mês ou marca;
 * - exclusão lógica (`deleted_at`) sempre fora; os três status (DRAFT, COMPLETED, ARCHIVED) contam;
 * - SQL fixo e parametrizado; nenhum valor é interpolado.
 */

/** Totais por status. Sem data também conta. */
export const STATUS_TOTALS_SQL = `SELECT count(*)::int AS total,
    (count(*) FILTER (WHERE status = 'DRAFT'))::int AS draft,
    (count(*) FILTER (WHERE status = 'COMPLETED'))::int AS completed,
    (count(*) FILTER (WHERE status = 'ARCHIVED'))::int AS archived
  FROM vistoria.inspections
  WHERE tenant_id = $1 AND deleted_at IS NULL
    AND ($2::uuid IS NULL OR responsible_account_id = $2)`;

/**
 * Vistorias por mês de `inspection_date` no ano `$3` (intervalo fechado-aberto, que usa o índice
 * `inspections_tenant_date_idx`). Sem data fica fora. Só os meses com vistorias; a série de 12 é montada na aplicação.
 */
export const MONTHLY_COUNTS_SQL = `SELECT EXTRACT(MONTH FROM inspection_date)::int AS month, count(*)::int AS count
  FROM vistoria.inspections
  WHERE tenant_id = $1 AND deleted_at IS NULL
    AND ($2::uuid IS NULL OR responsible_account_id = $2)
    AND inspection_date >= make_date($3::int, 1, 1)
    AND inspection_date < make_date($3::int + 1, 1, 1)
  GROUP BY 1
  ORDER BY 1`;

/**
 * Marcas de todas as datas. `scoped` aplica empresa, exclusão e responsável ANTES do agrupamento.
 * Normalização para agrupar: espaços nas pontas removidos e sequências de espaço reduzidas a um
 * (`label`); a chave ignora maiúsculas/minúsculas (`lower`). Nula ou vazia = desconhecida.
 * Nome exibido: a grafia normalizada mais frequente do grupo (`mode`, desempate pela ordem binária).
 * Top `$3` por quantidade (desempate pela chave); as demais somam em `others`.
 */
export const BRANDS_SQL = `WITH scoped AS (
    SELECT NULLIF(btrim(regexp_replace(brand, '[[:space:]]+', ' ', 'g')), '') AS label
    FROM vistoria.inspections
    WHERE tenant_id = $1 AND deleted_at IS NULL
      AND ($2::uuid IS NULL OR responsible_account_id = $2)
  ),
  grouped AS (
    SELECT lower(label) AS brand_key, mode() WITHIN GROUP (ORDER BY label COLLATE "C") AS label, count(*)::int AS count
    FROM scoped
    WHERE label IS NOT NULL
    GROUP BY lower(label)
  ),
  ranked AS (
    SELECT label, count, (row_number() OVER (ORDER BY count DESC, brand_key COLLATE "C"))::int AS position
    FROM grouped
  )
  SELECT 'brand' AS kind, label, count, position FROM ranked WHERE position <= $3::int
  UNION ALL
  SELECT 'others', NULL, COALESCE(sum(count), 0)::int, NULL FROM ranked WHERE position > $3::int
  UNION ALL
  SELECT 'unknown', NULL, count(*)::int, NULL FROM scoped WHERE label IS NULL
  UNION ALL
  SELECT 'total', NULL, count(*)::int, NULL FROM scoped
  ORDER BY position NULLS LAST, kind`;

/** Todas as consultas deste repositório (para os testes de arquitetura e de guarda de SQL). */
export const DASHBOARD_REPOSITORY_SQL: readonly string[] = Object.freeze([STATUS_TOTALS_SQL, MONTHLY_COUNTS_SQL, BRANDS_SQL]);

/** Escopo exposto na resposta, derivado da MESMA decisão que filtra as consultas. */
export function dashboardScopeOf(tx: TenantTransaction): DashboardScope {
  return responsibleScopeOf(tx) === null ? "TENANT" : "OWN";
}

export async function getStatusTotals(tx: TenantTransaction): Promise<InspectionStatusTotals> {
  assertTenantTransaction(tx);
  const result = await tx.query<{ total: number; draft: number; completed: number; archived: number }>(STATUS_TOTALS_SQL, [
    tx.scope.tenantId,
    responsibleScopeOf(tx),
  ]);
  const row = result.rows[0];
  if (!row) throw new Error("Totais do Dashboard sem resultado.");
  return { total: row.total, draft: row.draft, completed: row.completed, archived: row.archived };
}

export async function getMonthlyCounts(tx: TenantTransaction, year: number): Promise<MonthlyCountRow[]> {
  assertTenantTransaction(tx);
  assertDashboardYear(year);
  const result = await tx.query<{ month: number; count: number }>(MONTHLY_COUNTS_SQL, [tx.scope.tenantId, responsibleScopeOf(tx), year]);
  return result.rows.map((row) => ({ month: row.month, count: row.count }));
}

export async function getBrandRows(tx: TenantTransaction): Promise<BrandRow[]> {
  assertTenantTransaction(tx);
  const result = await tx.query<{ kind: BrandRow["kind"]; label: string | null; count: number; position: number | null }>(BRANDS_SQL, [
    tx.scope.tenantId,
    responsibleScopeOf(tx),
    DASHBOARD_BRAND_TOP_LIMIT,
  ]);
  return result.rows.map((row) => ({ kind: row.kind, label: row.label, count: row.count, position: row.position }));
}
