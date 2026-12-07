/**
 * API própria Torres (P1.4.2): cliente HTTP central e serviço de autenticação.
 * Ainda não usado pelas telas (o login atual continua no Supabase até a P1.4.3).
 */
export {
  createTorresApiClient,
  CSRF_HEADER,
  CSRF_HEADER_VALUE,
  type FetchLike,
  type ResponseParser,
  type TorresApiClient,
  type TorresApiClientOptions,
  type TorresApiMethod,
  type TorresApiRequestOptions,
} from "@/infra/torres-api/http-client";
export { isTorresApiError, TorresApiError, type TorresApiErrorKind } from "@/infra/torres-api/errors";
export {
  createTorresAuthApi,
  torresSessionSchema,
  torresTenantListSchema,
  VISTORIA_LOGIN_PATH,
  VISTORIA_LOGOUT_PATH,
  VISTORIA_SESSION_ACTIVE_TENANT_PATH,
  VISTORIA_SESSION_PATH,
  VISTORIA_SESSION_TENANTS_PATH,
  type TorresActiveTenantSwitch,
  type TorresAuthApi,
  type TorresAuthenticatedSession,
  type TorresLoginInput,
  type TorresSelectableTenant,
  type TorresSession,
  type TorresTenantList,
  type TorresTenantRole,
} from "@/infra/torres-api/auth-api";
