import type { Database } from "./postgres.ts";
import { APP_SCHEMAS, evaluateRuntimeRole, RLS_SCHEMAS, RUNTIME_ROLE_CHECK_SQL, type RuntimeRoleReason } from "./runtime-role-guard.ts";

/**
 * Verificação do papel da LIMPEZA da autenticação, antes de qualquer trabalho. Falha fechada. Exige tudo o que se exige
 * do papel da API (runtime-role-guard.ts), ser membro de `torres_auth_maintenance` e não ser membro dos grupos da API e
 * das fotos: a credencial do agendador não acumula privilégios de outro processo.
 */

export const AUTH_CLEANUP_GROUP = "torres_auth_maintenance";

export type AuthCleanupRoleReason = RuntimeRoleReason | "not_auth_maintenance_member" | "other_group_member";
export type AuthCleanupRoleVerdict = { ok: true } | { ok: false; reasons: AuthCleanupRoleReason[] };

export const AUTH_CLEANUP_MEMBERSHIP_SQL = `SELECT
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = '${AUTH_CLEANUP_GROUP}' AND pg_catalog.pg_has_role(current_user, r.oid, 'USAGE')) AS cleanup_member,
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname IN ('torres_runtime', 'torres_maintenance', 'torres_laudo_verifier') AND pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')) AS other_member`;

export function evaluateAuthCleanupRole(roleRow: unknown, membershipRow: unknown): AuthCleanupRoleVerdict {
  const base = evaluateRuntimeRole(roleRow);
  const reasons: AuthCleanupRoleReason[] = base.ok ? [] : [...base.reasons];
  const { cleanup_member: member, other_member: other } = (membershipRow ?? {}) as Record<string, unknown>;
  if (reasons.includes("verification_failed") || typeof member !== "boolean" || typeof other !== "boolean") return { ok: false, reasons: ["verification_failed"] };
  if (!member) reasons.push("not_auth_maintenance_member");
  if (other) reasons.push("other_group_member");
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** Nunca lança: qualquer erro vira `verification_failed`. */
export async function verifyAuthCleanupDatabaseRole(db: Pick<Database, "query">): Promise<AuthCleanupRoleVerdict> {
  try {
    const role = await db.query(RUNTIME_ROLE_CHECK_SQL, [[...APP_SCHEMAS], [...RLS_SCHEMAS]]);
    const membership = await db.query(AUTH_CLEANUP_MEMBERSHIP_SQL);
    if (role.rows.length !== 1 || membership.rows.length !== 1) return { ok: false, reasons: ["verification_failed"] };
    return evaluateAuthCleanupRole(role.rows[0], membership.rows[0]);
  } catch {
    return { ok: false, reasons: ["verification_failed"] };
  }
}
