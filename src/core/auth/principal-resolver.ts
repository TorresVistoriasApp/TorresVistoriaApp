import { authService } from "@/core/auth/auth-service";
import { consumerProfileService } from "@/core/auth/consumer-profile-service";
import { inspectorRegistrationService } from "@/core/auth/inspector-registration-service";
import { platformAdminService } from "@/core/auth/platform-admin-service";
import type { PrincipalResolution } from "@/core/auth/principal";
import { InspectorRegistrationStatus } from "@/core/auth/types";
import { PrincipalType } from "@/core/rbac/roles";

export {
  getPrincipalType,
  isPrincipalType,
  resolvePrincipalFromSession,
  type PrincipalResolution,
} from "@/core/auth/principal";

/**
 * Resolve a identidade de negócio de um usuário autenticado.
 *
 * Ordem deliberada (mutuamente exclusiva na prática):
 * 1. PLATFORM_ADMIN — operador SaaS, sem tenant
 * 2. TENANT_MEMBER — membro de empresa (Torres Vistoria)
 * 3. CUSTOMER — consumidor B2C (Torres Consulta)
 * 4. PENDING_INSPECTOR — cadastro público aguardando aprovação
 *
 * A autorização real permanece no banco (RLS); este resolver espelha o estado
 * para navegação e guards no frontend.
 */
export async function resolvePrincipal(userId: string): Promise<PrincipalResolution> {
  const platformAdmin = await platformAdminService.getSelf(userId);
  if (platformAdmin) {
    return {
      status: "resolved",
      principalType: PrincipalType.PLATFORM_ADMIN,
      platformAdmin,
    };
  }

  const profile = await authService.getProfile(userId);
  if (profile) {
    return {
      status: "resolved",
      principalType: PrincipalType.TENANT_MEMBER,
      profile,
    };
  }

  const consumerProfile = await consumerProfileService.getSelf(userId);
  if (consumerProfile) {
    return {
      status: "resolved",
      principalType: PrincipalType.CUSTOMER,
      consumerProfile,
    };
  }

  const inspectorRegistration = await inspectorRegistrationService.getSelf(userId);
  if (inspectorRegistration?.status === InspectorRegistrationStatus.PENDING_APPROVAL) {
    return {
      status: "resolved",
      principalType: PrincipalType.PENDING_INSPECTOR,
      inspectorRegistration,
    };
  }

  return { status: "unknown" };
}
