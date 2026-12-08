import type { Database } from "../../../infra/database/postgres.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import type { TenantScope } from "../../auth/tenant-scope.ts";
import { withTenantTransaction } from "../../auth/tenant-transaction.ts";
import type { CreateInspectionInput, InspectionListFilters } from "./inspection-input.ts";
import {
  activeInspectionTypeExists,
  findInspectionById,
  insertDraftInspection,
  listInspections,
  type InspectionSummary,
  type InspectionView,
} from "./inspection-repository.ts";

/**
 * Vistorias (P1.4.4.3): criação de rascunho, consulta e listagem, sempre no
 * escopo da sessão (empresa; responsável para quem não é SUPER_ADMIN).
 * Cada operação é UMA `withTenantTransaction`: qualquer falha desfaz tudo
 * (número do contador, vistoria e evento).
 */

export interface InspectionPage {
  items: InspectionSummary[];
  page: { limit: number; offset: number; total: number };
}

export interface InspectionService {
  createDraft(scope: TenantScope, input: CreateInspectionInput): Promise<InspectionView>;
  getById(scope: TenantScope, id: string): Promise<InspectionView>;
  list(scope: TenantScope, filters: InspectionListFilters): Promise<InspectionPage>;
}

/** Tipo informado que não é um tipo ATIVO da empresa da sessão (inexistente, de outra empresa ou inativo). */
export const inspectionTypeUnavailable = () =>
  new HttpError(422, "INSPECTION_TYPE_UNAVAILABLE", "Tipo de vistoria indisponível para esta empresa.");

/** Inexistente, de outra empresa, de outro responsável (INSPECTOR) ou excluída: a mesma resposta. */
export const inspectionNotFound = () => new HttpError(404, "INSPECTION_NOT_FOUND", "Vistoria não encontrada.");

export function createInspectionService(options: { db: Pick<Database, "transaction"> }): InspectionService {
  return {
    createDraft(scope, input) {
      return withTenantTransaction(options.db, scope, async (tx) => {
        if (input.inspectionTypeId !== null && !(await activeInspectionTypeExists(tx, input.inspectionTypeId))) {
          throw inspectionTypeUnavailable();
        }
        return insertDraftInspection(tx, input);
      });
    },

    async getById(scope, id) {
      const found = await withTenantTransaction(options.db, scope, (tx) => findInspectionById(tx, id));
      if (!found) throw inspectionNotFound();
      return found;
    },

    async list(scope, filters) {
      const result = await withTenantTransaction(options.db, scope, (tx) => listInspections(tx, filters));
      return { items: result.items, page: { limit: filters.limit, offset: filters.offset, total: result.total } };
    },
  };
}
