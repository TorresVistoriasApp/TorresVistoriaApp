/**
 * Composição do modo de autenticação Torres: fábrica do runtime (P1.4.3.4c.1),
 * provider React e contexto (P1.4.3.4c.3) e o aplicativo completo (P1.5.3.3). Usada só pela entrada isolada
 * `src/main-torres.tsx` (P1.4.3.4c.2).
 */
export {
  clearTorresQueryCache,
  createTorresAuthRuntime,
  createTorresQueryClient,
  type TorresAuthRuntime,
  type TorresAuthRuntimeOptions,
} from "@/app/torres/torres-auth-runtime";
export { TorresAuthProvider, type TorresAuthProviderProps } from "@/app/torres/torres-auth-provider";
export { useTorresAuth, type TorresAuthContextValue } from "@/app/torres/torres-auth-context";
export { TorresAuthDevStatus } from "@/app/torres/torres-auth-dev-status";
export type { TorresAuthActions, TorresAuthSnapshot } from "@/app/torres/torres-auth-session";
export { TorresApp } from "@/app/torres/torres-app";
export {
  resolveTorresAccess,
  TORRES_FIRST_ACCESS_PATH,
  TORRES_TENANT_SELECTION_PATH,
  torresAreaKey,
  type TorresAccess,
  type TorresScreenError,
} from "@/app/torres/torres-routes";
