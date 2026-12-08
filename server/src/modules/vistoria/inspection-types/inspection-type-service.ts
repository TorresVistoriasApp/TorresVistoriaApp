import type { Database } from "../../../infra/database/postgres.ts";
import type { TenantScope } from "../../auth/tenant-scope.ts";
import { withTenantTransaction } from "../../auth/tenant-transaction.ts";
import {
  listActiveInspectionTypes,
  type InspectionTypePageRequest,
  type InspectionTypeView,
} from "./inspection-type-repository.ts";

/** Catálogo de tipos de vistoria (P1.4.4.2): só leitura, sempre no escopo da empresa da sessão. */
export interface InspectionTypePage {
  items: InspectionTypeView[];
  page: { limit: number; offset: number; total: number };
}

export interface InspectionTypeService {
  listActive(scope: TenantScope, page: InspectionTypePageRequest): Promise<InspectionTypePage>;
}

export function createInspectionTypeService(options: { db: Pick<Database, "transaction"> }): InspectionTypeService {
  return {
    async listActive(scope, page) {
      const result = await withTenantTransaction(options.db, scope, (tx) => listActiveInspectionTypes(tx, page));
      return { items: result.items, page: { limit: page.limit, offset: page.offset, total: result.total } };
    },
  };
}
