import { useEffect } from "react";
import { useShallow } from "zustand/react/shallow";
import { StaleOperationError } from "@/shared/lib/session-storage";
import { useSyncStore } from "@/modules/torres-vistoria/draft/stores/sync-store";
import { useNetworkStatus } from "@/modules/torres-vistoria/draft/hooks/use-network-status";
import { flushOfflineQueue, getPendingSyncCount } from "@/modules/torres-vistoria/draft/lib/sync-queue";
import { useStorageContext } from "@/modules/torres-vistoria/draft/lib/operation-session";
import { syncLogger } from "@/modules/torres-vistoria/draft/lib/sync-logger";

export function useOfflineSyncEngine() {
  const context = useStorageContext();
  const online = useNetworkStatus();
  const markOffline = useSyncStore((s) => s.markOffline);
  const markPending = useSyncStore((s) => s.markPending);
  const markSynced = useSyncStore((s) => s.markSynced);
  const markSaving = useSyncStore((s) => s.markSaving);

  useEffect(() => {
    let cancelled = false;

    async function refreshPendingCount() {
      const count = await getPendingSyncCount(context);
      if (cancelled) return;

      if (!online) {
        markOffline();
        if (count > 0) markPending(count);
        return;
      }

      if (count === 0) {
        markSynced();
        return;
      }

      markPending(count);
    }

    refreshPendingCount().catch(reportUnlessStale);
    return () => {
      cancelled = true;
    };
  }, [context, online, markOffline, markPending, markSynced]);

  useEffect(() => {
    if (!online) return;

    let cancelled = false;

    async function syncWhenOnline() {
      const pending = await getPendingSyncCount(context);
      if (cancelled || pending === 0) return;

      markSaving();
      syncLogger.info("Reconexão detectada — iniciando sincronização");

      const result = await flushOfflineQueue(context, {
        onProgress: (remaining) => {
          if (remaining > 0 && !cancelled) markPending(remaining);
        },
      });

      if (cancelled) return;

      if (result.failed > 0) {
        markPending(await getPendingSyncCount(context));
        return;
      }

      markSynced();
      syncLogger.info("Sincronização concluída", result);
    }

    syncWhenOnline().catch(reportUnlessStale);
    return () => {
      cancelled = true;
    };
  }, [context, online, markPending, markSaving, markSynced]);
}

/** A sessão mudou no meio: interrupção esperada, não falha. */
function reportUnlessStale(error: unknown) {
  if (error instanceof StaleOperationError) return;
  syncLogger.error("Falha ao verificar a fila offline", { error: error instanceof Error ? error.message : String(error) });
}

export function useSyncStatus() {
  return useSyncStore(
    useShallow((s) => ({
      status: s.status,
      pendingCount: s.pendingCount,
      lastSyncedAt: s.lastSyncedAt,
    })),
  );
}
