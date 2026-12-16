/**
 * Sessão e usuário como a interface os enxerga (P1.5.3.2), independentes do
 * provedor de autenticação. Nenhum token faz parte do contrato.
 */
export interface AuthUser {
  id: string;
  email?: string;
  /** Claims do JWT (só no provedor Supabase). */
  app_metadata?: Record<string, unknown>;
}

export interface AuthSession {
  user: AuthUser;
}
