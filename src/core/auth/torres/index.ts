/**
 * Núcleo da autenticação Torres (P1.4.3.4b; login na P1.4.3.4b.1): controlador puro e porta injetável.
 * Sem React, Supabase ou `src/infra`. Ainda não usado pela aplicação.
 */
export {
  createTorresAuthController,
  TorresAuthBusyError,
  TorresAuthNotAuthenticatedError,
  TorresAuthSessionNotConfirmedError,
  TORRES_MFA_LOGIN_MAX_ATTEMPTS,
  TorresMfaChallengeEndedError,
  type TorresAuthBoundaryReason,
  type TorresAuthController,
  type TorresAuthControllerOptions,
  type TorresAuthErrorKind,
  type TorresAuthListener,
  type TorresAuthOperation,
  type TorresAuthState,
  type TorresMfaChallenge,
} from "@/core/auth/torres/torres-auth-controller";
export {
  TORRES_ERROR_KINDS,
  torresErrorKind,
  type TorresAuthPort,
  type TorresErrorKind,
  type TorresLoginInput,
  type TorresMfaProof,
  type TorresMfaRequired,
  type TorresRequestOptions,
  type TorresSessionResponse,
  type TorresSessionView,
  type TorresTenantSwitchResult,
} from "@/core/auth/torres/torres-auth-port";
