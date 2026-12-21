import { db } from "@/infra/supabase/client";
import { captureSession } from "@/infra/supabase/session-bound-fetch";
import { buildChecklistSeedRows } from "@/modules/torres-vistoria/domain/checklist/checklist-catalog";
import { queries } from "@/infra/supabase/queries";
import { mutations } from "@/modules/torres-vistoria/repositories/vistoria-mutations";
import { AppError, getErrorMessage, throwIfError } from "@/core/errors/app-error";
import type { ChecklistItemInput } from "@/modules/torres-vistoria/schemas/checklist";

export type ChecklistItem = {
  id: string;
  inspection_id: string;
  tenant_id: string;
  category: string;
  item_name: string;
  status: string;
  notes: string | null;
};

/** Última gravação de cada item: a próxima espera por ela. */
const lastWrite = new Map<string, Promise<unknown>>();

export const checklistService = {
  async listByInspection(inspectionId: string): Promise<ChecklistItem[]> {
    try {
      const { data, error } = await queries.checklist.byInspection(inspectionId);
      if (error) throw error;
      return (data ?? []) as ChecklistItem[];
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  /** Insere itens do catálogo atual que ainda não existem na vistoria. */
  async syncWithCatalog(inspectionId: string, tenantId: string): Promise<ChecklistItem[]> {
    try {
      const sameSession = captureSession();
      const existing = await this.listByInspection(inspectionId);
      const existingKeys = new Set(existing.map((i) => `${i.category}::${i.item_name}`));
      const missing = buildChecklistSeedRows(tenantId, inspectionId).filter(
        (row) => !existingKeys.has(`${row.category}::${row.item_name}`),
      );

      if (missing.length > 0) {
        sameSession();
        const { error } = await db.from("inspection_checklists").insert(missing);
        if (error) throw error;
      }

      sameSession();
      return this.listByInspection(inspectionId);
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  async upsertItems(
    inspectionId: string,
    tenantId: string,
    items: ChecklistItemInput[],
  ): Promise<void> {
    try {
      const rows = items.map(({ photo_ids: _photoIds, ...item }) => ({
        ...item,
        inspection_id: inspectionId,
        tenant_id: tenantId,
      }));
      const { error } = await db
        .from("inspection_checklists")
        .upsert(rows, { onConflict: "inspection_id,category,item_name" });
      if (error) throw error;
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  /**
   * Grava um item. Edições do MESMO item saem uma de cada vez, na ordem dos toques:
   * em paralelo, "Apontamento" (sem opção) podia chegar ao banco depois de
   * "Repintado" e apagá-lo.
   */
  async updateItem(
    id: string,
    patch: Partial<Pick<ChecklistItemInput, "status" | "notes">>,
  ): Promise<ChecklistItem> {
    const sameSession = captureSession();
    const previous = lastWrite.get(id);
    const write = (async () => {
      // A falha da anterior já foi tratada por quem a pediu.
      await previous?.catch(() => undefined);
      sameSession();
      return throwIfError(
        await mutations.checklist.updateItem(id, patch),
        "Erro ao atualizar item do checklist",
      ) as ChecklistItem;
    })();
    lastWrite.set(id, write);

    try {
      return await write;
    } catch (error) {
      const message = getErrorMessage(error);
      throw new AppError(
        /abort/i.test(message)
          ? "O servidor demorou demais para responder e a alteração não foi confirmada. Tente de novo."
          : message,
      );
    } finally {
      if (lastWrite.get(id) === write) lastWrite.delete(id);
    }
  },
};
