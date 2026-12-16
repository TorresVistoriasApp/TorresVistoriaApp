import { Outlet } from "react-router-dom";
import { AppShell } from "@/layouts/components/app-shell";
import { HeaderActions } from "@/layouts/components/header-actions";
import { DraftSystemProvider } from "@/modules/torres-vistoria/draft/components/draft-system-provider";

export function ClientLayout() {
  return (
    <DraftSystemProvider>
      <AppShell headerActions={<HeaderActions />}>
        <Outlet />
      </AppShell>
    </DraftSystemProvider>
  );
}
