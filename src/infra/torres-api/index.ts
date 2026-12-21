/**
 * API própria Torres (P1.4.2): cliente HTTP central, autenticação e dados de
 * negócio do Vistoria (P1.4.4.2). Usado só pelas telas do modo Torres (servidor
 * de desenvolvimento); o fluxo Supabase não usa este cliente.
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
export { currentTorresSession, EXPECTED_SESSION_HEADER, onTorresSessionMismatch, type TorresRequestSession } from "@/infra/torres-api/session-binding";
export { isMfaElevationRequired, isTorresApiError, TorresApiError, type TorresApiErrorKind } from "@/infra/torres-api/errors";
export {
  createTorresAuthApi,
  torresIdentitySchema,
  torresSessionSchema,
  torresTenantListSchema,
  VISTORIA_LOGIN_PATH,
  VISTORIA_LOGOUT_PATH,
  VISTORIA_MFA_ELEVATION_PATH,
  VISTORIA_MFA_VERIFY_PATH,
  VISTORIA_SESSION_ACTIVE_TENANT_PATH,
  VISTORIA_SESSION_IDENTITY_PATH,
  VISTORIA_SESSION_PATH,
  VISTORIA_SESSION_TENANTS_PATH,
  type TorresActiveTenantSwitch,
  type TorresAuthApi,
  type TorresAuthenticatedSession,
  type TorresIdentity,
  type TorresLoginInput,
  type TorresMfaElevation,
  type TorresMfaProof,
  type TorresMfaRequired,
  type TorresSelectableTenant,
  type TorresSession,
  type TorresTenantList,
  type TorresTenantRole,
} from "@/infra/torres-api/auth-api";
export {
  createTorresVistoriaApi,
  INSPECTION_CLIENT_FILTER_MAX,
  INSPECTION_MAX_LIMIT,
  INSPECTION_MAX_OFFSET,
  INSPECTION_PLATE_FILTER_MAX,
  INSPECTION_TYPE_MAX_LIMIT,
  INSPECTION_TYPE_MAX_OFFSET,
  INSPECTION_TYPE_SORTS,
  TORRES_INSPECTION_STATUSES,
  torresInspectionPageSchema,
  torresInspectionTypePageSchema,
  VISTORIA_INSPECTION_TYPES_PATH,
  VISTORIA_INSPECTIONS_PATH,
  type ListInspectionsOptions,
  type ListInspectionTypesOptions,
  type TorresInspectionPage,
  type TorresInspectionStatus,
  type TorresInspectionSummary,
  type TorresInspectionType,
  type TorresInspectionTypePage,
  type TorresInspectionTypeSort,
  type TorresVistoriaApi,
} from "@/infra/torres-api/vistoria-api";
