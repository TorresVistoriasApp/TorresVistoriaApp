import { useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { SessionCleanupBlockedScreen } from "@/core/auth/components/session-cleanup-blocked-screen";
import { supabaseSessionGate } from "@/core/auth/finalize-session";
import { SessionContext } from "@/core/auth/session-context";
import { connectSupabaseSession } from "@/core/auth/supabase/supabase-session-sync";
import { db } from "@/infra/supabase/client";

/**
 * Sessão do Supabase Auth (JWT) publicada no contexto neutro. Quem decide o que
 * publicar, e quando, é a porta da sessão (supabase-session-gate.ts).
 */
export function SupabaseSessionProvider({ children }: { children: ReactNode }) {
  const state = useSyncExternalStore(supabaseSessionGate.subscribe, supabaseSessionGate.getState, supabaseSessionGate.getState);
  /** Só para a carga inicial: o encerramento nunca é dado como concluído por tempo. */
  const [initialTimeout, setInitialTimeout] = useState(false);

  useEffect(() => {
    const timer = window.setTimeout(() => setInitialTimeout(true), 8_000);
    const disconnect = connectSupabaseSession(db.auth, supabaseSessionGate);
    return () => {
      window.clearTimeout(timer);
      disconnect();
    };
  }, []);

  const session = state.status === "ready" ? state.session : null;
  const loading = state.status === "ending" || (state.status === "loading" && !initialTimeout);
  const value = useMemo(() => ({ session, user: session?.user ?? null, loading }), [session, loading]);

  // Sem a limpeza (ou sem conseguir conferi-la), nada da sessão encerrada nem um novo login podem aparecer.
  if (state.status === "cleanup_failed" || state.status === "unverified") {
    return <SessionCleanupBlockedScreen reason={state.status} onRetry={() => supabaseSessionGate.retry()} />;
  }
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}
