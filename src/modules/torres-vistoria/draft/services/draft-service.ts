import { db } from "@/infra/supabase/client";
import { captureSession } from "@/infra/supabase/session-bound-fetch";
import { mutations } from "@/modules/torres-vistoria/repositories/vistoria-mutations";
import { queries } from "@/infra/supabase/queries";
import { buildChecklistSeedRows } from "@/modules/torres-vistoria/domain/checklist/checklist-catalog";
import { computeInspectionCompletionPercent } from "@/modules/torres-vistoria/draft/lib/completion-percent";
import { buildEmptyDraftInput } from "@/modules/torres-vistoria/draft/lib/draft-defaults";
import type { DraftPhotos } from "@/modules/torres-vistoria/draft/lib/draft-deletion";
import { syncLogger } from "@/modules/torres-vistoria/draft/lib/sync-logger";
import { activeDraftServiceKey, activeDraftStorageKey } from "@/modules/torres-vistoria/draft/lib/constants";
import type { ActiveDraftSummary } from "@/modules/torres-vistoria/draft/types";
import { assertSender } from "@/modules/torres-vistoria/draft/lib/operation-session";
import { assertNoPendingPhotos, inspectionsWithLocalPhotos, pendingPhotosByInspection, reconcilePhotos } from "@/modules/torres-vistoria/draft/lib/photo-outbox";
import { currentStorageContext, type StorageContext } from "@/shared/lib/session-storage";
import { AppError, getErrorMessage, throwIfError } from "@/core/errors/app-error";
import { InspectionStatus } from "@/modules/torres-vistoria/domain/enums";
import type { VistoriaInput, VistoriaUpdateInput } from "@/modules/torres-vistoria/schemas/vistoria";
import { inspectionService, type Inspection } from "@/modules/torres-vistoria/services/inspection-service";
import { photoService } from "@/modules/torres-vistoria/services/photo-service";

function draftSelectFields() {
  return `
    id, inspection_number, client_name, plate, completion_percent,
    created_at, updated_at, draft_expires_at, last_auto_saved_at, status
  `;
}

function isDraftExpired(draft: { draft_expires_at: string | null }): boolean {
  if (!draft.draft_expires_at) return false;
  return new Date(draft.draft_expires_at).getTime() <= Date.now();
}

/**
 * Ponteiros do rascunho ativo, no espaço do contexto que INICIOU a operação
 * (capture-o antes do primeiro `await`). Com a sessão já trocada, nada é gravado.
 */
export function rememberActiveDraftId(context: StorageContext, id: string | null) {
  if (!context.isCurrent()) return;
  if (id) {
    localStorage.setItem(activeDraftStorageKey(context), id);
  } else {
    localStorage.removeItem(activeDraftStorageKey(context));
  }
}

export function getRememberedActiveDraftId(context: StorageContext): string | null {
  return localStorage.getItem(activeDraftStorageKey(context));
}

/** Persiste o platform_service_id escolhido junto ao draft ativo. */
export function rememberActiveDraftServiceId(context: StorageContext, serviceId: string | null) {
  if (!context.isCurrent()) return;
  if (serviceId) {
    localStorage.setItem(activeDraftServiceKey(context), serviceId);
  } else {
    localStorage.removeItem(activeDraftServiceKey(context));
  }
}

export function getRememberedActiveDraftServiceId(context: StorageContext): string | null {
  return localStorage.getItem(activeDraftServiceKey(context));
}

export const draftService = {
  async findActiveDraft(
    tenantId: string,
    inspectorId: string,
  ): Promise<ActiveDraftSummary | null> {
    try {
      const { data, error } = await db
        .from("inspections")
        .select(draftSelectFields())
        .eq("tenant_id", tenantId)
        .eq("inspector_id", inspectorId)
        .eq("status", InspectionStatus.DRAFT)
        .is("deleted_at", null)
        .gt("draft_expires_at", new Date().toISOString())
        .order("updated_at", { ascending: false })
        .limit(1)
        .maybeSingle();

      if (error) throw error;
      if (!data) return null;

      const draft = data as unknown as ActiveDraftSummary;
      if (isDraftExpired(draft)) return null;

      return draft;
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  async createEmptyDraft(meta: {
    tenantId: string;
    inspectorId: string;
    /** UUID do serviço da plataforma selecionado. Opcional para compatibilidade legada. */
    platformServiceId?: string;
    /**
     * UUID único gerado pelo frontend antes da requisição.
     * Garante idempotência: retries não criam pedidos duplicados.
     */
    idempotencyKey?: string;
  }): Promise<Inspection> {
    const context = currentStorageContext();
    try {
      const input = buildEmptyDraftInput();

      // Inclui platform_service_id quando informado (novo fluxo)
      const createPayload = meta.platformServiceId
        ? { ...input, platform_service_id: meta.platformServiceId }
        : input;

      await assertSender(context);
      const inspection = throwIfError(
        await mutations.inspections.create(createPayload as VistoriaInput, meta.inspectorId, meta.tenantId),
        "Erro ao criar rascunho",
      );

      const checklistRows = buildChecklistSeedRows(meta.tenantId, inspection.id);
      await assertSender(context);
      const { error: checklistError } = await db.from("inspection_checklists").insert(checklistRows);
      if (checklistError) throw checklistError;

      // Cria inspection_order se o serviço foi informado.
      // O trigger do banco busca o preço oficial e sobrescreve qualquer amount enviado.
      if (meta.platformServiceId && meta.idempotencyKey) {
        await assertSender(context);
        const { error: orderError } = await db.from("inspection_orders").insert({
          inspection_id: inspection.id,
          tenant_id: meta.tenantId,
          platform_service_id: meta.platformServiceId,
          created_by: meta.inspectorId,
          // amount é preenchido pelo trigger — enviamos 0 como placeholder
          amount: 0,
          idempotency_key: meta.idempotencyKey,
        });

        if (orderError) {
          // Se for violação de unique (idempotência), não é erro: pedido já existe
          if (orderError.code !== "23505") {
            syncLogger.warn("Erro ao criar inspection_order", { error: orderError.message });
          }
        }
      }

      rememberActiveDraftId(context, inspection.id);
      if (meta.platformServiceId) {
        rememberActiveDraftServiceId(context, meta.platformServiceId);
      }
      syncLogger.info("Rascunho criado", {
        inspectionId: inspection.id,
        platformServiceId: meta.platformServiceId ?? "legado",
      });

      return inspection as Inspection;
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  async autoSave(
    id: string,
    input: Partial<VistoriaUpdateInput>,
    completionPercent?: number,
    options: { assertSession?: () => Promise<void> } = {},
  ): Promise<Inspection> {
    try {
      const payload: Partial<VistoriaInput> & {
        completion_percent?: number;
        last_auto_saved_at?: string;
      } = {
        ...input,
        last_auto_saved_at: new Date().toISOString(),
      };

      if (completionPercent != null) {
        payload.completion_percent = completionPercent;
      }

      if (payload.inspection_type_id === "") {
        delete payload.inspection_type_id;
      }

      const updated = await inspectionService.update(id, payload, options);

      syncLogger.info("Auto-save concluído", { inspectionId: id });
      return updated;
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  async updateCompletionPercent(id: string): Promise<number> {
    const sameSession = captureSession();
    try {
      const inspection = throwIfError(
        await queries.inspections.byId(id),
        "Vistoria não encontrada",
      ) as Inspection;

      sameSession();
      const [{ data: photos }, { data: checklist }] = await Promise.all([
        queries.photos.byInspection(id),
        queries.checklist.byInspection(id),
      ]);

      const percent = computeInspectionCompletionPercent({
        inspection,
        photos: (photos ?? []) as never[],
        checklist: (checklist ?? []).map((item, index) => ({
          id: String((item as { id?: string }).id ?? index),
          status: (item as { status: string }).status,
        })) as never[],
      });

      sameSession();
      await mutations.inspections.update(id, {
        completion_percent: percent,
        last_auto_saved_at: new Date().toISOString(),
      });

      return percent;
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  /**
   * O que a exclusão deste rascunho atinge. `sentIds` são exatamente as fotos cujos arquivos ela
   * apaga; `pending`, as que só existem neste aparelho e a impedem. Lança se não der para saber.
   */
  async inspectDraftPhotos(id: string): Promise<DraftPhotos> {
    const context = currentStorageContext();
    try {
      await reconcilePhotos(context, { reconcile: photoService.reconcile }, id);
      const { data, error } = await queries.photos.byInspection(id);
      if (error) throw error;
      const pending = (await pendingPhotosByInspection(context)).get(id) ?? 0;
      return { sentIds: (data ?? []).map((photo: { id: string }) => photo.id), pending };
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  /** `confirmedPhotoIds`: as fotos que o usuário viu e confirmou excluir. Sem elas, só exclui rascunho sem fotos. */
  async deleteDraft(id: string, confirmedPhotoIds: readonly string[] = []): Promise<void> {
    const context = currentStorageContext();
    try {
      await reconcilePhotos(context, { reconcile: photoService.reconcile }, id);
      await assertNoPendingPhotos(context, id);
      await assertSender(context);
      await photoService.purgeInspectionPhotoObjects(id, confirmedPhotoIds);
      await assertSender(context);

      const { error } = await mutations.inspections.softDelete(id);
      if (error) throw error;

      if (context.isCurrent() && getRememberedActiveDraftId(context) === id) {
        rememberActiveDraftId(context, null);
        rememberActiveDraftServiceId(context, null);
      }

      syncLogger.info("Rascunho excluído", { inspectionId: id });
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  /**
   * Remove rascunhos vencidos SEM nenhuma foto. Com foto, o prazo não apaga nada: nem a foto
   * pendente, nem a já enviada (confirmar o envio não autoriza excluir a vistoria).
   *
   * Não chama `cleanup_expired_inspection_drafts`: ela remove todos os vencidos de uma vez, sem
   * exceção possível. Na dúvida (sem resposta, disco ilegível), o rascunho fica.
   */
  async cleanupExpiredDrafts(): Promise<number> {
    const context = currentStorageContext();
    try {
      const { data: expired, error } = await db
        .from("inspections")
        .select("id")
        .eq("status", InspectionStatus.DRAFT)
        .not("draft_expires_at", "is", null)
        .lt("draft_expires_at", new Date().toISOString())
        .is("deleted_at", null);
      if (error) throw error;
      if (!expired || expired.length === 0) return 0;

      const kept = await inspectionsWithLocalPhotos(context);
      const { data: photos, error: photosError } = await db
        .from("inspection_photos")
        .select("inspection_id")
        .in("inspection_id", expired.map(({ id }) => id))
        .is("deleted_at", null);
      if (photosError || !photos) throw photosError ?? new Error("Não foi possível consultar as fotos.");
      for (const photo of photos) kept.add(photo.inspection_id);

      let removed = 0;
      for (const { id } of expired) {
        if (kept.has(id)) continue;
        await assertSender(context);
        // A consulta acima pode vir truncada, e uma foto pode ter chegado desde então: confere cada um.
        const own = await queries.photos.byInspection(id);
        if (own.error || !own.data || own.data.length > 0 || (await inspectionsWithLocalPhotos(context)).has(id)) continue;
        await assertSender(context);
        const { error: removeError } = await mutations.inspections.softDelete(id);
        if (removeError) throw removeError;
        removed += 1;
      }
      if (removed > 0) syncLogger.info("Rascunhos vencidos sem fotos removidos", { removed });
      return removed;
    } catch (error) {
      syncLogger.warn("Limpeza de rascunhos vencidos interrompida", { error: getErrorMessage(error) });
      return 0;
    }
  },

  isExpired(draft: { draft_expires_at: string | null }): boolean {
    return isDraftExpired(draft);
  },

  getRemainingMs(draft: { draft_expires_at: string | null }): number {
    if (!draft.draft_expires_at) return 0;
    return Math.max(0, new Date(draft.draft_expires_at).getTime() - Date.now());
  },
};
