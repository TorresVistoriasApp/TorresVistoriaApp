import type { Database } from "../../../infra/database/postgres.ts";
import type { PrincipalFailureReason, PrincipalLoader, TenantRole } from "../principal/load-principal.ts";
import type { SessionPrincipal } from "./session-service.ts";

/**
 * Identidade da conta autenticada (P1.5.3.1): o que a interface precisa exibir
 * (conta, e-mail e empresa ativa) e que `GET /vistoria/session` não devolve.
 *
 * - `session.id` é o id público da sessão do cookie (`iam.sessions.id`, o mesmo de
 *   `GET /session/sessions`): novo a cada login e a cada troca de empresa, estável na
 *   renovação por inatividade. Não é segredo nem autentica: serve para o cliente
 *   separar dados por sessão e declarar a sessão esperada (expected-session.ts).
 * - Conta e empresa vêm SÓ da sessão: nenhum identificador do cliente.
 * - A autorização continua em `loadPrincipal` (conta, vínculo, empresa, papel e
 *   MFA relidos do banco). Sessão sem identidade de negócio não recebe dado
 *   nenhum, nem o e-mail; a única exceção é `tenant_not_selected`, o estado
 *   normal de quem ainda vai escolher a empresa (conta sim, empresa não).
 * - `name` é sempre `null`: `iam.accounts` não tem coluna de nome. O contrato já
 *   traz o campo para a interface não inventar um nome a partir do e-mail.
 */

export interface SessionIdentity {
  session: { id: string };
  account: { id: string; email: string; name: string | null };
  /** `null` sem empresa ativa (seleção pendente) ou para PLATFORM_ADMIN. */
  tenant: { id: string; displayName: string | null; role: TenantRole } | null;
}

export type SessionIdentityResult =
  | { ok: true; identity: SessionIdentity }
  /** `identity_changed`: a sessão mudou entre a autorização e esta leitura. */
  | { ok: false; reason: PrincipalFailureReason | "identity_changed" };

export interface SessionIdentityService {
  load(session: SessionPrincipal): Promise<SessionIdentityResult>;
}

/**
 * A sessão entra pelo id E pela conta. O nome da empresa só aparece com vínculo
 * ativo da própria conta na empresa ativa DESTA sessão.
 */
export const LOAD_SESSION_IDENTITY_SQL = `SELECT a.id AS account_id,
       a.email,
       t.id AS tenant_id,
       t.display_name AS tenant_display_name
  FROM iam.sessions s
  JOIN iam.accounts a ON a.id = s.account_id
  LEFT JOIN iam.memberships m
    ON m.account_id = s.account_id AND m.tenant_id = s.active_tenant_id AND m.status = 'active'
  LEFT JOIN tenancy.tenants t ON t.id = m.tenant_id
 WHERE s.id = $1
   AND s.account_id = $2
   AND s.revoked_at IS NULL
   AND a.status = 'active'`;

interface IdentityRow {
  [column: string]: unknown;
  account_id: string;
  email: string;
  tenant_id: string | null;
  tenant_display_name: string | null;
}

export function createSessionIdentityService(options: {
  db: Pick<Database, "query">;
  principals: PrincipalLoader;
}): SessionIdentityService {
  return {
    async load(session) {
      const resolved = await options.principals.loadPrincipal(session);
      if (!resolved.ok && resolved.reason !== "tenant_not_selected") return resolved;

      const result = await options.db.query<IdentityRow>(LOAD_SESSION_IDENTITY_SQL, [session.sessionId, session.accountId]);
      const row = result.rows[0];
      if (!row) return { ok: false, reason: "identity_changed" };

      const own = { id: session.sessionId };
      const account = { id: row.account_id, email: row.email, name: null };
      const principal = resolved.ok ? resolved.principal : null;
      if (principal?.type !== "TENANT_MEMBER") return { ok: true, identity: { session: own, account, tenant: null } };
      // Papel (autorização) e nome (leitura) precisam ser da MESMA empresa.
      if (row.tenant_id !== principal.tenantId) return { ok: false, reason: "identity_changed" };
      return {
        ok: true,
        identity: { session: own, account, tenant: { id: principal.tenantId, displayName: row.tenant_display_name ?? null, role: principal.role } },
      };
    },
  };
}
