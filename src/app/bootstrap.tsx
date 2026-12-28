import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { registerSW } from "virtual:pwa-register";
import { App } from "@/app/app";
import { renderConfigError } from "@/app/config-error-screen";
import { getMissingProductionEnvVars, validateEnv } from "@/config/env";
import { registerDraftSessionData } from "@/modules/torres-vistoria/draft/register-session-data";
import { bootstrapIntegrations } from "@/infra/integrations/bootstrap";
import { clearChunkReloadFlag, installChunkRecovery } from "@/shared/lib/chunk-load-recovery";
import "@/styles/globals.css";

export function bootstrap() {
  if (typeof window !== "undefined") {
    installChunkRecovery();
  }

  const missingEnv = import.meta.env.PROD ? getMissingProductionEnvVars() : [];
  if (missingEnv.length > 0) {
    renderConfigError(missingEnv);
    return;
  }

  validateEnv();
  bootstrapIntegrations();
  registerDraftSessionData();
  clearChunkReloadFlag();

  if (import.meta.env.PROD) {
    registerSW({
      immediate: true,
      onOfflineReady() {
        // PWA pronto para uso offline.
      },
    });
  }

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <App />
    </StrictMode>,
  );
}
