import { DatabaseQueryError, type Database } from "../../../infra/database/postgres.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import type { TenantScope } from "../../auth/tenant-scope.ts";
import { withTenantTransaction } from "../../auth/tenant-transaction.ts";
import type { CreateInspectionTypeInput, UpdateInspectionTypeInput } from "./inspection-type-input.ts";
import {
  insertInspectionType,
  listActiveInspectionTypes,
  updateActiveInspectionType,
  type InspectionTypePageRequest,
  type InspectionTypeView,
} from "./inspection-type-repository.ts";

/**
 * Catálogo de tipos de vistoria, sempre no escopo da empresa da sessão.
 * - Leitura (P1.4.4.2): tipos ativos, paginados.
 * - Cadastro e edição (P1.7.5): só SUPER_ADMIN (política da rota). Cada operação é UMA `withTenantTransaction`
 *   (contexto `app.tenant_id` para a RLS) com UMA instrução; a edição só alcança tipo ATIVO da empresa e muda só
 *   nome e preço. Vistorias continuam ligadas ao mesmo tipo (mesmo id); laudos emitidos não mudam (PDF e digest
 *   gravados na emissão).
 */
export interface InspectionTypePage {
  items: InspectionTypeView[];
  page: { limit: number; offset: number; total: number };
}

export interface InspectionTypeService {
  listActive(scope: TenantScope, page: InspectionTypePageRequest): Promise<InspectionTypePage>;
  create(scope: TenantScope, input: CreateInspectionTypeInput): Promise<InspectionTypeView>;
  update(scope: TenantScope, id: string, changes: UpdateInspectionTypeInput): Promise<InspectionTypeView>;
}

/** Já existe tipo com o mesmo nome na empresa (sem diferenciar maiúsculas), ativo ou não. */
export const inspectionTypeNameTaken = () =>
  new HttpError(409, "INSPECTION_TYPE_NAME_TAKEN", "Já existe um tipo de vistoria com este nome nesta empresa.");

/** Inexistente, de outra empresa ou inativo: a mesma resposta. */
export const inspectionTypeNotFound = () => new HttpError(404, "INSPECTION_TYPE_NOT_FOUND", "Tipo de vistoria não encontrado.");

/** 23505 em `vistoria.inspection_types` só pode vir do índice único (empresa, lower(nome)): o id é gerado pelo banco. */
async function withNameConflict<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof DatabaseQueryError && error.code === "PG_23505") throw inspectionTypeNameTaken();
    throw error;
  }
}

export function createInspectionTypeService(options: { db: Pick<Database, "transaction"> }): InspectionTypeService {
  return {
    async listActive(scope, page) {
      const result = await withTenantTransaction(options.db, scope, (tx) => listActiveInspectionTypes(tx, page));
      return { items: result.items, page: { limit: page.limit, offset: page.offset, total: result.total } };
    },

    async create(scope, input) {
      return withNameConflict(() => withTenantTransaction(options.db, scope, (tx) => insertInspectionType(tx, input)));
    },

    async update(scope, id, changes) {
      const updated = await withNameConflict(() => withTenantTransaction(options.db, scope, (tx) => updateActiveInspectionType(tx, id, changes)));
      if (!updated) throw inspectionTypeNotFound();
      return updated;
    },
  };
}
