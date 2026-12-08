/**
 * Composição do modo de autenticação Torres: fábrica do runtime (P1.4.3.4c.1),
 * provider React e contexto (P1.4.3.4c.3), guards e destinos (P1.4.3.4c.4). Usada só pela entrada isolada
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
  createTorresLocationStore,
  resolveTorresAccess,
  resolveTorresNavigation,
  TORRES_ROUTE_PATHS,
  torresAreaKey,
  type TorresAccess,
  type TorresLocationStore,
  type TorresLocationWindow,
  type TorresNavigation,
  type TorresRoute,
  type TorresScreenError,
} from "@/app/torres/torres-routes";
