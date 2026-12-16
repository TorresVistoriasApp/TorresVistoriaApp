import { registerPendingWork, registerSessionCleanup } from "@/core/auth/session-cleanup";
import { clearLocalDrafts } from "@/modules/torres-vistoria/draft/lib/local-drafts";
import { offlineStoreFor } from "@/modules/torres-vistoria/draft/lib/offline-store";
import { useSyncStore } from "@/modules/torres-vistoria/draft/stores/sync-store";
import type { StorageContext } from "@/shared/lib/session-storage";

async function clearDrafts(context: StorageContext): Promise<void> {
  await clearLocalDrafts(context);
  useSyncStore.setState({ status: "synced", pendingCount: 0, lastSyncedAt: null });
}

/** Filas no aparelho, mais um salvamento automático em andamento ou que falhou (só existe neste aparelho). */
async function countUnsent(context: StorageContext): Promise<number> {
  const queued = typeof indexedDB === "undefined" ? 0 : await offlineStoreFor(context).countPending();
  const { status } = useSyncStore.getState();
  return queued > 0 ? queued : status === "pending" || status === "saving" ? 1 : 0;
}

/** Chamado na inicialização do aplicativo, fora do React (ver `registerSessionCleanup`). */
export function registerDraftSessionData(): void {
  registerSessionCleanup(clearDrafts);
  registerPendingWork(countUnsent);
}
