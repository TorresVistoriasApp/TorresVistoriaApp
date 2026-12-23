import type { Database } from "../../../infra/database/postgres.ts";
import type { TenantScope } from "../../auth/tenant-scope.ts";
import { withTenantTransaction } from "../../auth/tenant-transaction.ts";
import {
  assertStatusTotals,
  buildBrandDistribution,
  buildMonthlySeries,
  type BrandDistribution,
  type DashboardScope,
  type InspectionStatusTotals,
  type MonthlyPoint,
} from "./dashboard-input.ts";
import { dashboardScopeOf, getBrandRows, getMonthlyCounts, getStatusTotals } from "./dashboard-repository.ts";

/**
 * Indicadores operacionais do Dashboard (P1.7.1), só leitura. Cada indicador é UMA
 * `withTenantTransaction` (contexto `app.tenant_id` para a RLS); empresa e responsável vêm
 * exclusivamente do escopo da sessão. Sem receita, despesas ou lucro nesta etapa.
 */

export interface DashboardSummary {
  scope: DashboardScope;
  inspections: InspectionStatusTotals;
}

export interface DashboardMonthly {
  scope: DashboardScope;
  year: number;
  months: MonthlyPoint[];
}

export interface DashboardBrands extends BrandDistribution {
  scope: DashboardScope;
}

export interface DashboardService {
  summary(scope: TenantScope): Promise<DashboardSummary>;
  monthly(scope: TenantScope, year: number): Promise<DashboardMonthly>;
  brands(scope: TenantScope): Promise<DashboardBrands>;
}

export function createDashboardService(options: { db: Pick<Database, "transaction"> }): DashboardService {
  return {
    summary(scope) {
      return withTenantTransaction(options.db, scope, async (tx) => ({
        scope: dashboardScopeOf(tx),
        inspections: assertStatusTotals(await getStatusTotals(tx)),
      }));
    },

    monthly(scope, year) {
      return withTenantTransaction(options.db, scope, async (tx) => ({
        scope: dashboardScopeOf(tx),
        year,
        months: buildMonthlySeries(year, await getMonthlyCounts(tx, year)),
      }));
    },

    brands(scope) {
      return withTenantTransaction(options.db, scope, async (tx) => ({
        scope: dashboardScopeOf(tx),
        ...buildBrandDistribution(await getBrandRows(tx)),
      }));
    },
  };
}
