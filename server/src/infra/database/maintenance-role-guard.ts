import type { Database } from "./postgres.ts";
import { APP_SCHEMAS, evaluateRuntimeRole, RLS_SCHEMAS, RUNTIME_ROLE_CHECK_SQL, type RuntimeRoleReason } from "./runtime-role-guard.ts";

/**
 * Verificação do papel da rotina de MANUTENÇÃO das fotos (P1.6.8), antes de qualquer trabalho. Falha fechada.
 *
 * Exige tudo o que se exige do papel da API (runtime-role-guard.ts: sem troca de papel, sem atributos ou
 * pertencimentos administrativos, sem ser dono de nada, sem CREATE/TRUNCATE/TRIGGER/REFERENCES, RLS ENABLE +
 * FORCE em vistoria) e mais:
 * - ser membro de `torres_maintenance` (o grupo que recebe só os privilégios da limpeza);
 * - NÃO ser membro de `torres_runtime`: a rotina não herda os privilégios da API (contas, sessões, vistorias).
 *
 * A consulta só lê o catálogo e devolve booleanos; os logs registram só as categorias.
 */

export const MAINTENANCE_GROUP = "torres_maintenance";
export const RUNTIME_GROUP = "torres_runtime";

export type MaintenanceRoleReason = RuntimeRoleReason | "not_maintenance_member" | "runtime_member";
export type MaintenanceRoleVerdict = { ok: true } | { ok: false; reasons: MaintenanceRoleReason[] };

/** Pertencimentos, sem erro quando o papel não existe (pg_has_role por oid, só para papéis encontrados). */
export const MAINTENANCE_MEMBERSHIP_SQL = `SELECT
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = '${MAINTENANCE_GROUP}' AND pg_catalog.pg_has_role(current_user, r.oid, 'USAGE')) AS maintenance_member,
  EXISTS (SELECT 1 FROM pg_catalog.pg_roles r WHERE r.rolname = '${RUNTIME_GROUP}' AND pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')) AS runtime_member`;

/** Avalia as duas linhas (papel e pertencimentos). Formato inesperado → `verification_failed`. */
export function evaluateMaintenanceRole(roleRow: unknown, membershipRow: unknown): MaintenanceRoleVerdict {
  const base = evaluateRuntimeRole(roleRow);
  const reasons: MaintenanceRoleReason[] = base.ok ? [] : [...base.reasons];
  if (reasons.includes("verification_failed")) return { ok: false, reasons: ["verification_failed"] };
  if (membershipRow === null || typeof membershipRow !== "object" || Array.isArray(membershipRow)) return { ok: false, reasons: ["verification_failed"] };
  const values = membershipRow as Record<string, unknown>;
  if (typeof values.maintenance_member !== "boolean" || typeof values.runtime_member !== "boolean") return { ok: false, reasons: ["verification_failed"] };
  if (!values.maintenance_member) reasons.push("not_maintenance_member");
  if (values.runtime_member) reasons.push("runtime_member");
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/** Nunca lança: qualquer erro vira `verification_failed`. */
export async function verifyMaintenanceDatabaseRole(db: Pick<Database, "query">): Promise<MaintenanceRoleVerdict> {
  try {
    const role = await db.query(RUNTIME_ROLE_CHECK_SQL, [[...APP_SCHEMAS], [...RLS_SCHEMAS]]);
    const membership = await db.query(MAINTENANCE_MEMBERSHIP_SQL);
    if (role.rows.length !== 1 || membership.rows.length !== 1) return { ok: false, reasons: ["verification_failed"] };
    return evaluateMaintenanceRole(role.rows[0], membership.rows[0]);
  } catch {
    return { ok: false, reasons: ["verification_failed"] };
  }
}

/** A rotina recusou executar. A mensagem traz só as categorias. */
export class MaintenanceRoleRejectedError extends Error {
  readonly code = "MAINTENANCE_DATABASE_ROLE_REJECTED";
  readonly reasons: readonly MaintenanceRoleReason[];

  constructor(reasons: readonly MaintenanceRoleReason[]) {
    super(
      `A manutenção de fotos recusou executar: o papel de banco não atende aos requisitos (${reasons.join(", ")}). ` +
        "Use um login membro de torres_maintenance (ver docs/backend-database-roles.md).",
    );
    this.name = "MaintenanceRoleRejectedError";
    this.reasons = [...reasons];
  }
}
