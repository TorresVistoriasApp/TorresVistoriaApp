import { Outlet } from "react-router-dom";
import { TorresAuthDevStatus } from "@/app/torres/torres-auth-dev-status";
import { TorresLocalWorkNotice } from "@/app/torres/torres-local-work-notice";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { describeAuthStateError } from "@/app/torres/torres-forms";
import { LgpdConsentBanner } from "@/core/compliance/components/lgpd-consent-banner";
import { ErrorBoundary } from "@/core/errors/error-boundary";
import { ToastViewport } from "@/shared/components/toast-viewport";

/** Raiz das rotas no modo Torres: avisos da sessão e o que é comum a todas as telas. */
export function TorresRoot() {
  return (
    <ErrorBoundary>
      <TorresSessionNotice />
      <TorresLocalWorkNotice />
      <Outlet />
      <ToastViewport />
      <LgpdConsentBanner />
      <TorresAuthDevStatus />
    </ErrorBoundary>
  );
}

/** Última verificação da sessão falhou sem encerrá-la: avisar, nunca deslogar. */
export function TorresSessionNotice() {
  const { state, revalidate } = useTorresAuth();
  const failure = state.status === "authenticated" ? state.stale : state.status === "unauthenticated" ? state.lastError : null;
  if (!failure) return null;
  return (
    <div role="status" className="relative z-40 flex flex-wrap items-center justify-center gap-3 border-b border-warning-border bg-warning-subtle px-4 py-2 text-sm text-foreground">
      <span>
        {state.status === "authenticated" ? "Sessão possivelmente desatualizada: " : ""}
        {describeAuthStateError(failure)}
      </span>
      <button type="button" className="font-semibold underline" onClick={() => void revalidate()}>
        Verificar novamente
      </button>
    </div>
  );
}
