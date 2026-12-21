import { NotificationBell } from "@/layouts/components/notification-bell";
import { LocalPhotosPanel } from "@/modules/torres-vistoria/draft/components/local-photos-panel";
import { SyncStatusIndicator } from "@/modules/torres-vistoria/draft/components/sync-status-indicator";
import { useSyncStatus } from "@/modules/torres-vistoria/draft/hooks/use-offline-sync";

/** Sincronização offline e notificações no cabeçalho (provedor Supabase). */
export function HeaderActions() {
  const { status, pendingCount } = useSyncStatus();
  return (
    <>
      <SyncStatusIndicator status={status} pendingCount={pendingCount} className="hidden sm:inline-flex" />
      <SyncStatusIndicator status={status} pendingCount={pendingCount} compact className="sm:hidden" />
      <LocalPhotosPanel />
      <NotificationBell />
    </>
  );
}
