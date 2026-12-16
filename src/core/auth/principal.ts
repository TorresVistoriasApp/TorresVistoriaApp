import type { ConsumerProfile, InspectorRegistration, PlatformAdmin, Profile } from "@/core/auth/types";
import type { PrincipalType, PrincipalType as PrincipalTypeValue } from "@/core/rbac/roles";

/** Identidade de negócio da sessão (P1.5.3.2): tipos e funções puras, sem provedor. */
export type PrincipalResolution =
  | {
      status: "resolved";
      principalType: typeof PrincipalType.PLATFORM_ADMIN;
      /** `null` quando o provedor não tem esse cadastro (modo Torres). */
      platformAdmin: PlatformAdmin | null;
    }
  | {
      status: "resolved";
      principalType: typeof PrincipalType.TENANT_MEMBER;
      /** `null` quando o provedor não tem esse cadastro (modo Torres). */
      profile: Profile | null;
    }
  | {
      status: "resolved";
      principalType: typeof PrincipalType.CUSTOMER;
      consumerProfile: ConsumerProfile;
    }
  | {
      status: "resolved";
      principalType: typeof PrincipalType.PENDING_INSPECTOR;
      inspectorRegistration: InspectorRegistration;
    }
  | { status: "anonymous" }
  | { status: "unknown" };

export function resolvePrincipalFromSession(
  hasSession: boolean,
  userId: string | undefined,
): PrincipalResolution {
  if (!hasSession || !userId) {
    return { status: "anonymous" };
  }
  return { status: "unknown" };
}

export function getPrincipalType(resolution: PrincipalResolution): PrincipalTypeValue | null {
  if (resolution.status !== "resolved") return null;
  return resolution.principalType;
}

export function isPrincipalType(
  resolution: PrincipalResolution,
  type: PrincipalTypeValue,
): boolean {
  return resolution.status === "resolved" && resolution.principalType === type;
}
