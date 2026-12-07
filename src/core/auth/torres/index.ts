/**
 * Núcleo da autenticação Torres (P1.4.3.4b): controlador puro e porta injetável.
 * Sem React, Supabase ou `src/infra`. Ainda não usado pela aplicação.
 */
export {
  createTorresAuthController,
  TorresAuthBusyError,
  TorresAuthNotAuthenticatedError,
  type TorresAuthBoundaryReason,
  type TorresAuthController,
  type TorresAuthControllerOptions,
  type TorresAuthErrorKind,
  type TorresAuthListener,
  type TorresAuthState,
} from "@/core/auth/torres/torres-auth-controller";
export {
  TORRES_ERROR_KINDS,
  torresErrorKind,
  type TorresAuthPort,
  type TorresErrorKind,
  type TorresRequestOptions,
  type TorresSessionResponse,
  type TorresSessionView,
  type TorresTenantSwitchResult,
} from "@/core/auth/torres/torres-auth-port";
