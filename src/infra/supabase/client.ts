import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import type { Database } from "@/infra/supabase/database.types";
import { getAuthProvider } from "@/config/auth-mode";
import { bindQueriesToSession, sessionBoundFetch } from "@/infra/supabase/session-bound-fetch";
import { authStorageKey } from "@/infra/supabase/session-identity";
import { getApiAnonKey, getApiUrl, getDevBackendFallback, isBackendConfigured } from "@/config/env";

function createDbClient(): SupabaseClient<Database> {
  // Regra B1: duas autenticações nunca convivem. O grafo de imports do modo
  // Torres já não chega aqui; se um dia chegar, falha antes de criar o cliente.
  if (getAuthProvider() === "torres") {
    throw new Error("O cliente Supabase não pode ser inicializado no modo Torres.");
  }
  const apiUrl = getApiUrl();
  const apiAnonKey = getApiAnonKey();

  if (!apiUrl || !apiAnonKey) {
    if (!import.meta.env.PROD) {
      console.warn(
        "Backend não configurado. Copie .env.example para .env.local e preencha as variáveis.",
      );
      const fallback = getDevBackendFallback();
      return createClient<Database>(fallback.url, fallback.key, {
        global: { fetch: sessionBoundFetch },
        auth: {
          storageKey: authStorageKey(),
          persistSession: true,
          autoRefreshToken: true,
          detectSessionInUrl: true,
        },
      });
    }

    const fallback = getDevBackendFallback();
    return createClient<Database>(fallback.url, fallback.key, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
  }

  return createClient<Database>(apiUrl, apiAnonKey, {
    global: { fetch: sessionBoundFetch },
    auth: {
      storageKey: authStorageKey(),
      persistSession: true,
      autoRefreshToken: true,
      detectSessionInUrl: true,
    },
  });
}

export { isBackendConfigured };
export const db = createDbClient();
bindQueriesToSession(db["rest"]);
