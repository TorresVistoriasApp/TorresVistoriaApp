import type { Database } from "../../../infra/database/postgres.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { confirmRecentMfa, type RecentMfaGrant } from "../../auth/session/recent-mfa.ts";
import type { TenantScope } from "../../auth/tenant-scope.ts";
import { withTenantTransaction } from "../../auth/tenant-transaction.ts";
import { findLaudo } from "../laudos/laudo-repository.ts";
import {
  CREATE_FIELD_COLUMNS,
  CREATE_FIELDS,
  type CreateField,
  type CreateInspectionInput,
  type InspectionListFilters,
  type UpdateInspectionInput,
} from "./inspection-input.ts";
import {
  activeInspectionTypeExists,
  archiveCompleted,
  archiveDraft,
  findInspectionById,
  insertDraftInspection,
  insertInspectionEvent,
  listInspections,
  lockInspection,
  softDeleteInspection,
  unarchiveInspection,
  updateDraftContent,
  type InspectionSummary,
  type InspectionView,
  type LockedInspection,
} from "./inspection-repository.ts";

/**
 * Vistorias (P1.4.4.3): criação de rascunho, consulta e listagem, sempre no
 * escopo da sessão (empresa; responsável para quem não é SUPER_ADMIN).
 * Cada operação é UMA `withTenantTransaction`: qualquer falha desfaz tudo
 * (número do contador, vistoria e evento).
 *
 * Edição e ciclo de vida (P1.4.4.4, etapa 2), também em UMA transação cada:
 * 1. `lockInspection` (SELECT ... FOR UPDATE no escopo da sessão): fora do escopo ou excluída → 404;
 * 2. versão diferente da esperada → 409 INSPECTION_VERSION_CONFLICT;
 * 3. estado incompatível → 409 (INSPECTION_INVALID_STATE / INSPECTION_REPORT_REQUIRED);
 * 4. escrita guardada (versão, estado, escopo) + evento na MESMA transação; falha no evento desfaz tudo.
 * Concorrência: a segunda operação espera o bloqueio, relê a versão nova e recebe 409.
 */

export interface InspectionPage {
  items: InspectionSummary[];
  page: { limit: number; offset: number; total: number };
}

export interface InspectionService {
  createDraft(scope: TenantScope, input: CreateInspectionInput): Promise<InspectionView>;
  getById(scope: TenantScope, id: string): Promise<InspectionView>;
  list(scope: TenantScope, filters: InspectionListFilters): Promise<InspectionPage>;
  /** Edição parcial de DRAFT. Sem mudança efetiva: devolve o estado atual, sem evento e sem nova versão. */
  update(scope: TenantScope, id: string, input: UpdateInspectionInput): Promise<InspectionView>;
  archive(scope: TenantScope, id: string, rowVersion: number): Promise<InspectionView>;
  unarchive(scope: TenantScope, id: string, rowVersion: number): Promise<InspectionView>;
  /** Exclusão lógica (somente SUPER_ADMIN). */
  /**
   * Exclusão lógica: N4 (P1.5.2.5.3). `recentMfa` é o direito verificado pelo plugin (`requireRecentMfa`);
   * ele é RECONFERIDO na transação, antes de travar a vistoria (FOR SHARE na sessão e depois na elevação).
   */
  remove(scope: TenantScope, id: string, rowVersion: number, recentMfa: RecentMfaGrant): Promise<void>;
}

/** Tipo informado que não é um tipo ATIVO da empresa da sessão (inexistente, de outra empresa ou inativo). */
export const inspectionTypeUnavailable = () =>
  new HttpError(422, "INSPECTION_TYPE_UNAVAILABLE", "Tipo de vistoria indisponível para esta empresa.");

/** Inexistente, de outra empresa, de outro responsável (INSPECTOR) ou excluída: a mesma resposta. */
export const inspectionNotFound = () => new HttpError(404, "INSPECTION_NOT_FOUND", "Vistoria não encontrada.");

/** Versão esperada diferente da atual (outra operação alterou a vistoria). */
export const inspectionVersionConflict = () =>
  new HttpError(409, "INSPECTION_VERSION_CONFLICT", "A vistoria foi alterada por outra operação. Recarregue e tente novamente.");

/** Operação incompatível com o estado atual (ex.: editar arquivada, desarquivar rascunho, excluir concluída). */
export const inspectionInvalidState = () =>
  new HttpError(409, "INSPECTION_INVALID_STATE", "Operação não permitida no estado atual da vistoria.");

/**
 * Arquivar COMPLETED exige o laudo oficial emitido (P1.6.10). Concluídas sem laudo (anteriores ao modelo de laudo)
 * continuam sem arquivamento por esta API.
 */
export const inspectionReportRequired = () =>
  new HttpError(409, "INSPECTION_REPORT_REQUIRED", "Arquivar uma vistoria concluída exige o laudo oficial emitido.");

const forbidden = () => new HttpError(403, "FORBIDDEN", "Acesso negado.");

/** Os 20 campos de conteúdo da vistoria, no formato da entrada. */
function contentOf(view: InspectionView): CreateInspectionInput {
  return {
    inspectionTypeId: view.inspectionTypeId,
    inspectionDate: view.inspectionDate,
    inspectionTime: view.inspectionTime,
    location: view.location,
    clientName: view.clientName,
    clientDocument: view.clientDocument,
    clientPhone: view.clientPhone,
    clientEmail: view.clientEmail,
    plate: view.plate,
    chassis: view.chassis,
    renavam: view.renavam,
    brand: view.brand,
    model: view.model,
    version: view.version,
    color: view.color,
    fuel: view.fuel,
    manufactureYear: view.manufactureYear,
    modelYear: view.modelYear,
    mileage: view.mileage,
    situation: view.situation as CreateInspectionInput["situation"],
  };
}

/** Forma comparável: o banco devolve uuid em minúsculas e hora com segundos (HH:MM:SS). */
function comparable(field: CreateField, value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (field === "inspectionTypeId") return String(value).toLowerCase();
  if (field === "inspectionTime") {
    const text = String(value);
    return text.length === 5 ? `${text}:00` : text;
  }
  return value;
}

/** Campos do pedido cujo valor difere do atual (ausente no pedido = inalterado). */
function changedFields(current: CreateInspectionInput, changes: Partial<CreateInspectionInput>): CreateField[] {
  return CREATE_FIELDS.filter((field) => Object.hasOwn(changes, field) && comparable(field, changes[field]) !== comparable(field, current[field]));
}

/** Passos 1 e 2, comuns a todas as escritas: bloqueio no escopo e versão esperada. */
function assertLockedAndCurrent(locked: LockedInspection | null, rowVersion: number): LockedInspection {
  if (!locked) throw inspectionNotFound();
  if (locked.view.rowVersion !== rowVersion) throw inspectionVersionConflict();
  return locked;
}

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

    update(scope, id, input) {
      return withTenantTransaction(options.db, scope, async (tx) => {
        const locked = assertLockedAndCurrent(await lockInspection(tx, id), input.rowVersion);
        if (locked.view.status !== "DRAFT") throw inspectionInvalidState();

        const current = contentOf(locked.view);
        const changed = changedFields(current, input.changes);
        if (changed.length === 0) return locked.view; // nada muda: sem evento, sem nova versão

        // Troca de tipo para um valor não nulo: precisa ser um tipo ATIVO da empresa (manter o atual é permitido).
        if (changed.includes("inspectionTypeId") && input.changes.inspectionTypeId != null) {
          if (!(await activeInspectionTypeExists(tx, input.changes.inspectionTypeId))) throw inspectionTypeUnavailable();
        }

        const merged: CreateInspectionInput = { ...current };
        for (const field of changed) (merged as Record<CreateField, unknown>)[field] = input.changes[field] ?? null;
        const updated = await updateDraftContent(tx, id, input.rowVersion, merged);
        if (!updated) throw inspectionVersionConflict(); // defensivo: a linha está bloqueada

        await insertInspectionEvent(tx, {
          inspectionId: id,
          event: "updated",
          fromStatus: "DRAFT",
          toStatus: "DRAFT",
          changedFields: changed.map((field) => CREATE_FIELD_COLUMNS[field]).sort(),
          rowVersion: updated.rowVersion,
        });
        return updated;
      });
    },

    archive(scope, id, rowVersion) {
      return withTenantTransaction(options.db, scope, async (tx) => {
        const locked = assertLockedAndCurrent(await lockInspection(tx, id), rowVersion);
        // P1.6.10: concluída só arquiva com o laudo oficial emitido (concluídas sem laudo seguem recusadas).
        const completed = locked.view.status === "COMPLETED";
        if (completed && !(await findLaudo(tx, id))) throw inspectionReportRequired();
        if (!completed && locked.view.status !== "DRAFT") throw inspectionInvalidState();

        const archived = completed ? await archiveCompleted(tx, id, rowVersion) : await archiveDraft(tx, id, rowVersion);
        if (!archived) throw inspectionVersionConflict(); // defensivo: a linha está bloqueada
        await insertInspectionEvent(tx, {
          inspectionId: id,
          event: "archived",
          fromStatus: completed ? "COMPLETED" : "DRAFT",
          toStatus: "ARCHIVED",
          changedFields: [],
          rowVersion: archived.rowVersion,
        });
        return archived;
      });
    },

    unarchive(scope, id, rowVersion) {
      return withTenantTransaction(options.db, scope, async (tx) => {
        const locked = assertLockedAndCurrent(await lockInspection(tx, id), rowVersion);
        if (locked.view.status !== "ARCHIVED" || locked.statusBeforeArchive === null) throw inspectionInvalidState();

        const restored = await unarchiveInspection(tx, id, rowVersion);
        if (!restored) throw inspectionVersionConflict(); // defensivo: a linha está bloqueada
        await insertInspectionEvent(tx, {
          inspectionId: id,
          event: "unarchived",
          fromStatus: "ARCHIVED",
          toStatus: restored.status, // o status guardado no arquivamento, aplicado pelo banco
          changedFields: [],
          rowVersion: restored.rowVersion,
        });
        return restored;
      });
    },

    async remove(scope, id, rowVersion, recentMfa) {
      // A rota já exige SUPER_ADMIN; esta verificação é a segunda barreira.
      if (scope.role !== "SUPER_ADMIN") throw forbidden();
      // O direito N4 precisa ser da MESMA conta do escopo (sessão desta requisição).
      if (recentMfa?.accountId !== scope.accountId) throw forbidden();
      await withTenantTransaction(options.db, scope, async (tx) => {
        // N4 dentro da transação (anti-TOCTOU): sessão e elevação travadas FOR SHARE (nesta ordem) até o COMMIT; revogação
        // concorrente espera ou já venceu (403 e rollback). Antes de qualquer trava/escrita da vistoria.
        await confirmRecentMfa(tx, recentMfa);
        const locked = assertLockedAndCurrent(await lockInspection(tx, id), rowVersion);
        const deletable =
          locked.view.status === "DRAFT" || (locked.view.status === "ARCHIVED" && locked.statusBeforeArchive === "DRAFT");
        if (!deletable) throw inspectionInvalidState();

        const deleted = await softDeleteInspection(tx, id, rowVersion);
        if (!deleted) throw inspectionVersionConflict(); // defensivo: a linha está bloqueada
        await insertInspectionEvent(tx, {
          inspectionId: id,
          event: "deleted",
          fromStatus: deleted.status,
          toStatus: deleted.status, // exclusão lógica não muda o status
          changedFields: [],
          rowVersion: deleted.rowVersion,
        });
      });
    },
  };
}
