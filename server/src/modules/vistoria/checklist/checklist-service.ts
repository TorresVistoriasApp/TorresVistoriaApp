import type { Database } from "../../../infra/database/postgres.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import type { TenantScope } from "../../auth/tenant-scope.ts";
import { withTenantTransaction } from "../../auth/tenant-transaction.ts";
import { findInspectionById, lockInspection } from "../inspections/inspection-repository.ts";
import { inspectionInvalidState, inspectionNotFound } from "../inspections/inspection-service.ts";
import { CHECKLIST_CATALOG } from "./checklist-catalog.ts";
import { summarizeChecklist, type ChecklistStatus, type ChecklistSummary, type SaveChecklistItemInput } from "./checklist-input.ts";
import { insertChecklistItem, listChecklistItems, updateChecklistItem, type StoredChecklistItem } from "./checklist-repository.ts";

/**
 * Checklist da vistoria (P1.6.5), sempre no escopo da sessão (empresa; responsável para quem não é SUPER_ADMIN).
 *
 * Leitura: o catálogo fixo com a resposta de cada item (sem resposta gravada = PENDENTE, versão 0) e o resumo.
 * Gravação de UM item, numa transação:
 * 1. a vistoria é bloqueada no escopo (`lockInspection`, FOR UPDATE): fora do escopo ou excluída → 404. O bloqueio
 *    também serializa as gravações do checklist da mesma vistoria;
 * 2. só rascunho → senão 409 INSPECTION_INVALID_STATE (o banco confere de novo, por gatilho);
 * 3. versão do ITEM diferente da esperada → 409 CHECKLIST_ITEM_VERSION_CONFLICT (nada é sobrescrito);
 * 4. sem mudança efetiva → devolve o estado atual, sem nova versão;
 * 5. grava (primeira resposta ou nova versão). A versão da VISTORIA não muda.
 */

export interface ChecklistItemView {
  name: string;
  criteria: string;
  status: ChecklistStatus;
  notes: string | null;
  /** 0 = ainda sem resposta gravada. */
  rowVersion: number;
  updatedAt: string | null;
}

export interface ChecklistCategoryView {
  key: string;
  label: string;
  description: string;
  items: ChecklistItemView[];
}

export interface ChecklistView {
  inspectionId: string;
  /** Só rascunho recebe respostas. */
  editable: boolean;
  categories: ChecklistCategoryView[];
  summary: ChecklistSummary;
}

export interface SavedChecklistItem {
  category: string;
  item: ChecklistItemView;
  summary: ChecklistSummary;
}

export interface ChecklistService {
  get(scope: TenantScope, inspectionId: string): Promise<ChecklistView>;
  saveItem(scope: TenantScope, inspectionId: string, input: SaveChecklistItemInput): Promise<SavedChecklistItem>;
}

/** Outra operação gravou o item depois da versão que a tela mostrava. */
export const checklistItemVersionConflict = () =>
  new HttpError(409, "CHECKLIST_ITEM_VERSION_CONFLICT", "O item do checklist foi alterado por outra operação. Recarregue e tente novamente.");

const keyOf = (category: string, itemName: string) => `${category}\u0000${itemName}`;

/** Catálogo + respostas gravadas, na ordem do catálogo (também usado pelo relatório em PDF, P1.6.9). */
export function buildCategories(stored: readonly StoredChecklistItem[]): ChecklistCategoryView[] {
  const byKey = new Map(stored.map((item) => [keyOf(item.category, item.itemName), item]));
  return CHECKLIST_CATALOG.map((category) => ({
    key: category.key,
    label: category.label,
    description: category.description,
    items: category.items.map((entry) => {
      const answer = byKey.get(keyOf(category.key, entry.name));
      return {
        name: entry.name,
        criteria: entry.criteria,
        status: answer?.status ?? "PENDENTE",
        notes: answer?.notes ?? null,
        rowVersion: answer?.rowVersion ?? 0,
        updatedAt: answer?.updatedAt ?? null,
      };
    }),
  }));
}

export const summaryOf = (categories: readonly ChecklistCategoryView[]) => summarizeChecklist(categories.flatMap((category) => category.items));

export function createChecklistService(options: { db: Pick<Database, "transaction"> }): ChecklistService {
  return {
    get(scope, inspectionId) {
      return withTenantTransaction(options.db, scope, async (tx) => {
        const inspection = await findInspectionById(tx, inspectionId);
        if (!inspection) throw inspectionNotFound();
        const categories = buildCategories(await listChecklistItems(tx, inspectionId));
        return { inspectionId: inspection.id, editable: inspection.status === "DRAFT", categories, summary: summaryOf(categories) };
      });
    },

    saveItem(scope, inspectionId, input) {
      return withTenantTransaction(options.db, scope, async (tx) => {
        const locked = await lockInspection(tx, inspectionId);
        if (!locked) throw inspectionNotFound();
        if (locked.view.status !== "DRAFT") throw inspectionInvalidState();

        const stored = await listChecklistItems(tx, inspectionId);
        const current = stored.find((item) => item.category === input.category && item.itemName === input.itemName) ?? null;
        if ((current?.rowVersion ?? 0) !== input.rowVersion) throw checklistItemVersionConflict();

        const unchanged = (current?.status ?? "PENDENTE") === input.status && (current?.notes ?? null) === input.notes;
        let saved = current;
        if (!unchanged) {
          saved = current ? await updateChecklistItem(tx, inspectionId, input) : await insertChecklistItem(tx, inspectionId, input);
          if (!saved) throw checklistItemVersionConflict(); // defensivo: a vistoria está bloqueada
        }

        const others = stored.filter((item) => item !== current);
        const categories = buildCategories(saved ? [...others, saved] : others);
        const category = categories.find((entry) => entry.key === input.category)!;
        const item = category.items.find((entry) => entry.name === input.itemName)!;
        return { category: input.category, item, summary: summaryOf(categories) };
      });
    },
  };
}
