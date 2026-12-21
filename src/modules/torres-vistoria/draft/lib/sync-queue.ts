import { offlineStoreFor } from "@/modules/torres-vistoria/draft/lib/offline-store";
import { assertSender } from "@/modules/torres-vistoria/draft/lib/operation-session";
import type { StorageContext } from "@/shared/lib/session-storage";
import { syncLogger } from "@/modules/torres-vistoria/draft/lib/sync-logger";
import { flushPhotos, sendPhoto, type PhotoBackend } from "@/modules/torres-vistoria/draft/lib/photo-outbox";
import { photoService, type InspectionPhoto } from "@/modules/torres-vistoria/services/photo-service";
import { inspectionService } from "@/modules/torres-vistoria/services/inspection-service";
import type { VistoriaUpdateInput } from "@/modules/torres-vistoria/schemas/vistoria";

/** Envio das fotos pelo provedor atual. É o único ponto da caixa de saída que o conhece. */
export function photoBackendFor(context: StorageContext): PhotoBackend<InspectionPhoto> {
  return {
    send: (photo, signal) =>
      photoService.upload(new File([photo.blob], photo.fileName, { type: photo.mimeType }), {
        photoId: photo.photoId,
        tenantId: photo.tenantId,
        inspectionId: photo.inspectionId,
        category: photo.category,
        latitude: photo.latitude,
        longitude: photo.longitude,
        gpsAccuracy: photo.gpsAccuracy,
        uploadedBy: photo.uploadedBy,
        metadata: { sortOrder: photo.position ?? undefined, ...photo.metadata, capturedAt: photo.metadata?.capturedAt ?? photo.createdAt },
        assertSession: () => assertSender(context),
        signal,
      }),
    reconcile: async (photo) => {
      await assertSender(context);
      return photoService.reconcile(photo);
    },
    discard: async ({ photoId, tenantId, inspectionId, category }) => {
      await assertSender(context);
      if (photoId) await photoService.discardUpload({ photoId, tenantId, inspectionId, category });
    },
  };
}

export const sendStoredPhoto = (context: StorageContext, id: string, options?: { steal?: boolean }) =>
  sendPhoto(context, id, photoBackendFor(context), options);

/** Só as fotos cuja espera já venceu, ou todas (`force`). */
export const flushPendingPhotos = (context: StorageContext, options?: { force?: boolean }) => flushPhotos(context, photoBackendFor(context), options);

export async function queueInspectionUpdate(
  context: StorageContext,
  inspectionId: string,
  payload: Partial<VistoriaUpdateInput> & {
    completion_percent?: number;
    last_auto_saved_at?: string;
  },
): Promise<void> {
  await offlineStoreFor(context).saveInspectionUpdate({
    inspectionId,
    payload: payload as Record<string, unknown>,
    updatedAt: new Date().toISOString(),
  });
  syncLogger.info("Alteração de vistoria enfileirada offline", { inspectionId });
}

/**
 * Envia a fila da conta do contexto. Se a sessão mudar, para no item atual: o que
 * faltou continua na fila dessa conta, para o próximo acesso dela.
 */
export async function flushOfflineQueue(
  context: StorageContext,
  options: { onProgress?: (remaining: number) => void } = {},
): Promise<{ synced: number; failed: number }> {
  const offlineStore = offlineStoreFor(context);
  const assertSession = () => assertSender(context);
  let synced = 0;
  let failed = 0;

  const updates = await offlineStore.listInspectionUpdates();
  for (const update of updates) {
    if (!context.isCurrent()) return { synced, failed };
    try {
      await inspectionService.update(
        update.inspectionId,
        update.payload as Partial<VistoriaUpdateInput>,
        { assertSession },
      );
      await offlineStore.removeInspectionUpdate(update.inspectionId, { updatedAt: update.updatedAt });
      synced += 1;
      syncLogger.info("Vistoria sincronizada", { inspectionId: update.inspectionId });
    } catch (error) {
      failed += 1;
      syncLogger.error("Falha ao sincronizar vistoria", {
        inspectionId: update.inspectionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (!context.isCurrent()) return { synced, failed };
  const photos = await flushPendingPhotos(context, { force: true });
  synced += photos.synced;
  failed += photos.failed;

  if (!context.isCurrent()) return { synced, failed };
  const remaining = await offlineStore.countPending();
  options.onProgress?.(remaining);

  return { synced, failed };
}

export async function getPendingSyncCount(context: StorageContext): Promise<number> {
  return offlineStoreFor(context).countPending();
}
