import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useShallow } from "zustand/react/shallow";
import { StaleOperationError } from "@/shared/lib/session-storage";
import { useSyncStore } from "@/modules/torres-vistoria/draft/stores/sync-store";
import { useNetworkStatus } from "@/modules/torres-vistoria/draft/hooks/use-network-status";
import { flushOfflineQueue, flushPendingPhotos, getPendingSyncCount } from "@/modules/torres-vistoria/draft/lib/sync-queue";
import { onPhotoChange, pendingPhotosByInspection } from "@/modules/torres-vistoria/draft/lib/photo-outbox";
import { applyPhotoChange } from "@/modules/torres-vistoria/hooks/use-photos";
import { useStorageContext } from "@/modules/torres-vistoria/draft/lib/operation-session";
import { syncLogger } from "@/modules/torres-vistoria/draft/lib/sync-logger";

/** De quanto em quanto tempo o motor procura fotos cuja espera entre tentativas venceu. */
const PHOTO_RETRY_TICK_MS = 30_000;

export function useOfflineSyncEngine() {
  const qc = useQueryClient();
  const context = useStorageContext();
  const online = useNetworkStatus();
  const markOffline = useSyncStore((s) => s.markOffline);
  const markPending = useSyncStore((s) => s.markPending);
  const markSynced = useSyncStore((s) => s.markSynced);
  const markSaving = useSyncStore((s) => s.markSaving);
  const setUnsentPhotos = useSyncStore((s) => s.setUnsentPhotos);

  // Cada mudança na caixa de saída atualiza as fotos na tela e o indicador do cabeçalho.
  useEffect(() => {
    let cancelled = false;
    async function refreshPhotoCount(changed: boolean) {
      const counts = await pendingPhotosByInspection(context);
      if (cancelled) return;
      setUnsentPhotos([...counts.values()].reduce((sum, count) => sum + count, 0));
      if (!changed) return;
      const pending = await getPendingSyncCount(context);
      if (cancelled) return;
      if (pending > 0) markPending(pending);
      else markSynced();
    }
    refreshPhotoCount(false).catch(reportUnlessStale);
    const stop = onPhotoChange((change) => {
      applyPhotoChange(qc, change).catch(reportUnlessStale);
      refreshPhotoCount(true).catch(reportUnlessStale);
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, [context, qc, setUnsentPhotos, markPending, markSynced]);

  // `online` não garante rede, e uma falha com ele ligado não gera evento nenhum: repetir por tempo.
  useEffect(() => {
    const retry = () => {
      if (navigator.onLine) flushPendingPhotos(context).catch(reportUnlessStale);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") retry();
    };
    const timer = window.setInterval(retry, PHOTO_RETRY_TICK_MS);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [context]);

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
