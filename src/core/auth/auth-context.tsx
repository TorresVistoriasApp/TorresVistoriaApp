import { createContext, useContext } from "react";
import type { AuthSession, AuthUser } from "@/core/auth/session-types";
import type { PlatformAdmin, Profile } from "@/core/auth/types";

export interface AuthContextValue {
  session: AuthSession | null;
  user: AuthUser | null;
  /** `null` quando o provedor não tem cadastro de perfil (modo Torres). */
  profile: Profile | null;
  /** Cadastro do operador da plataforma, quando o provedor o fornece. Para autorizar, use `isPlatformAdmin`. */
  platformAdmin: PlatformAdmin | null;
  isPlatformAdmin: boolean;
  /** Sessão + identidade (perfil / platform admin) resolvidos. */
  loading: boolean;
  /** Senha ok, mas AAL2 ainda pendente. */
  mfaPending: boolean;
  /** SUPER_ADMIN / platform admin: AAL ou fatores não puderam ser lidos. */
  mfaAssuranceUnknown: boolean;
  /** SUPER_ADMIN / platform admin sem TOTP verificado. */
  mfaEnrollmentRequired: boolean;
  signIn: (email: string, password: string, captchaToken?: string) => Promise<void>;
  completeMfa: (code: string) => Promise<void>;
  completeMfaEnrollment: () => Promise<void>;
  retryMfaCheck: () => void;
  signOut: () => Promise<void>;
  resetPassword: (email: string, captchaToken?: string) => Promise<void>;
  refreshProfile: () => Promise<void>;
}

/** Preenchido pelo provedor de autenticação da composição (Supabase ou Torres). */
export const AuthContext = createContext<AuthContextValue | undefined>(undefined);

export function useAuthContext() {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error("useAuth deve ser usado dentro de AuthProvider");
  }
  return context;
}

export const useAuth = useAuthContext;
