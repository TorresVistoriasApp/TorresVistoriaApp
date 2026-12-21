import { registerPendingWork, registerSessionCleanup } from "@/core/auth/session-cleanup";
import { clearLocalDrafts } from "@/modules/torres-vistoria/draft/lib/local-drafts";
import { offlineStoreFor } from "@/modules/torres-vistoria/draft/lib/offline-store";
import { countPhotosInMemory, reconcilePhotos } from "@/modules/torres-vistoria/draft/lib/photo-outbox";
import { photoBackendFor } from "@/modules/torres-vistoria/draft/lib/sync-queue";
import { withDeadline } from "@/shared/lib/with-deadline";
import { useSyncStore } from "@/modules/torres-vistoria/draft/stores/sync-store";
import type { StorageContext } from "@/shared/lib/session-storage";

/** Menor que o prazo de quem pergunta antes de sair (5 s): a conferência não pode virar "não deu para verificar". */
const RECONCILE_TIMEOUT_MS = 2_500;

async function clearDrafts(context: StorageContext): Promise<void> {
  await clearLocalDrafts(context);
  useSyncStore.setState({ status: "synced", pendingCount: 0, unsentPhotos: 0, lastSyncedAt: null });
}

/** Filas no aparelho, mais um salvamento automático em andamento ou que falhou (só existe neste aparelho). */
async function countUnsent(context: StorageContext): Promise<number> {
  const count = async () => (typeof indexedDB === "undefined" ? 0 : offlineStoreFor(context).countPending());
  let stored = await count();
  if (stored > 0) {
    // Foto que o servidor já tem, com a resposta perdida, não é trabalho por enviar. Sem resposta a tempo, conta.
    await withDeadline(RECONCILE_TIMEOUT_MS, () => reconcilePhotos(context, photoBackendFor(context))).catch(() => undefined);
    stored = await count();
  }
  const queued = stored + countPhotosInMemory(context);
  const { status } = useSyncStore.getState();
  return queued > 0 ? queued : status === "pending" || status === "saving" ? 1 : 0;
}

/** Chamado na inicialização do aplicativo, fora do React (ver `registerSessionCleanup`). */
export function registerDraftSessionData(): void {
  registerSessionCleanup(clearDrafts);
  registerPendingWork(countUnsent);
}
