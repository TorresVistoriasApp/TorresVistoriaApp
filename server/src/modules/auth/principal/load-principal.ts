import type { RuntimeEnv } from "../../../config/env.ts";
import type { Database } from "../../../infra/database/postgres.ts";
import { isPrincipalAllowedForProduct } from "../products.ts";
import type { SessionPrincipal } from "../session/session-service.ts";

/**
 * Identidade de negócio comprovada pelo banco (P1.3.4D).
 *
 * `SessionPrincipal` prova apenas que existe uma sessão válida. Esta camada
 * consulta, A CADA resolução, as tabelas autoritativas (iam.accounts,
 * iam.platform_admins, iam.memberships, tenancy.tenants) e só então produz um
 * `AuthenticatedPrincipal`. Nada é guardado em cache nem gravado na sessão:
 * revogar um vínculo, suspender uma empresa ou desativar uma conta vale na
 * próxima requisição.
 *
 * Consistência: tudo vem de UMA instrução SQL (um único snapshot do
 * PostgreSQL), então não há transação. O `principal_type` e o
 * `active_tenant_id` são relidos da linha da sessão nessa mesma instrução e
 * precisam coincidir com o que o serviço de sessão entregou.
 *
 * Tipos ainda sem fonte autoritativa no banco independente (CUSTOMER,
 * PENDING_INSPECTOR) são recusados.
 *
 * MFA de PLATFORM_ADMIN (P1.4.1, decisão D2): em NODE_ENV=production uma
 * sessão PLATFORM_ADMIN só vale como identidade com `mfa_verified_at`
 * preenchido (relido do banco nesta mesma instrução). Vale para QUALQUER
 * sessão, inclusive uma inserida fora do login. A política vem do ambiente
 * (`createPrincipalLoader`), sem variável que a desligue.
 *
 * MFA de SUPER_ADMIN (P1.4.3.0.1, decisão B2): em NODE_ENV=production um
 * vínculo com papel SUPER_ADMIN (papel do VÍNCULO com a empresa ativa, de
 * `iam.memberships.role`) só vale como identidade para uma sessão com
 * `mfa_verified_at` preenchido, relido do banco nesta mesma instrução. A
 * verificação roda a cada requisição: promover um INSPECTOR a SUPER_ADMIN no
 * meio da sessão vale na requisição seguinte. INSPECTOR não muda.
 */

/**
 * Tipos de principal com fonte autoritativa no banco independente: os ÚNICOS
 * que `loadPrincipal` pode produzir e que uma allowlist de rota pode aceitar.
 */
export const AUTHORITATIVE_PRINCIPAL_TYPES = ["PLATFORM_ADMIN", "TENANT_MEMBER"] as const;
export type AuthoritativePrincipalType = (typeof AUTHORITATIVE_PRINCIPAL_TYPES)[number];

/** Papéis aceitos (mesmos valores do CHECK `memberships_role_check`). */
export const TENANT_ROLES = ["SUPER_ADMIN", "INSPECTOR"] as const;
export type TenantRole = (typeof TENANT_ROLES)[number];

/** Status de empresa que permitem acesso operacional. Qualquer outro (inclusive desconhecido) é recusado. */
export const OPERATIONAL_TENANT_STATUSES: ReadonlySet<string> = new Set(["trial", "active"]);

export type AuthenticatedPrincipal =
  | {
      type: "PLATFORM_ADMIN";
      accountId: string;
      sessionId: string;
    }
  | {
      type: "TENANT_MEMBER";
      accountId: string;
      sessionId: string;
      tenantId: string;
      membershipId: string;
      /** Sempre de `iam.memberships.role`. SUPER_ADMIN = administrador DA EMPRESA. */
      role: TenantRole;
    };

// Os tipos da união e a lista de tipos autoritativos precisam coincidir.
type _SameTypes = [AuthenticatedPrincipal["type"]] extends [AuthoritativePrincipalType]
  ? [AuthoritativePrincipalType] extends [AuthenticatedPrincipal["type"]]
    ? true
    : never
  : never;
const _sameTypes: _SameTypes = true;
void _sameTypes;

export type PrincipalFailureReason =
  /** Sessão não encontrada para esta conta (removida entre a validação e esta consulta). */
  | "session_not_found"
  /** Sessão revogada entre a validação e esta consulta. */
  | "session_revoked"
  /** principal_type/active_tenant_id relidos diferem do que o serviço de sessão entregou. */
  | "session_mismatch"
  /** Conta com status diferente de `active` (locked, disabled ou desconhecido). */
  | "account_inactive"
  /** CUSTOMER, PENDING_INSPECTOR ou tipo desconhecido: sem fonte autoritativa nesta etapa. */
  | "unsupported_principal_type"
  /** Tipo de principal não pertence ao produto da sessão. */
  | "wrong_product"
  /** Conta é administradora ativa da plataforma E tem vínculo ativo: nenhuma precedência é escolhida. */
  | "identity_conflict"
  /** Sessão declara um tipo, mas a identidade autoritativa da conta é outra. */
  | "principal_type_mismatch"
  /** Sessão PLATFORM_ADMIN sem registro ativo em iam.platform_admins. */
  | "not_platform_admin"
  /** Sessão PLATFORM_ADMIN (D2) ou vínculo ativo SUPER_ADMIN (B2) sem MFA verificado, em production. */
  | "mfa_required"
  /** Sessão TENANT_MEMBER sem empresa ativa escolhida. */
  | "tenant_not_selected"
  | "membership_not_found"
  | "membership_inactive"
  | "tenant_not_found"
  /** Empresa suspended, canceled ou com status desconhecido. */
  | "tenant_inactive"
  /** Papel fora de TENANT_ROLES (defesa além do CHECK do banco). */
  | "unknown_role";

export type PrincipalResolution =
  | { ok: true; principal: AuthenticatedPrincipal }
  | { ok: false; reason: PrincipalFailureReason };

export type PrincipalDb = Pick<Database, "query">;

export interface PrincipalLoader {
  loadPrincipal(session: SessionPrincipal): Promise<PrincipalResolution>;
}

/** Regras do ambiente aplicadas à decisão. */
export interface PrincipalPolicy {
  /** `true` em production: PLATFORM_ADMIN exige `mfa_verified_at`. */
  platformAdminRequiresMfa: boolean;
  /** `true` em production: vínculo SUPER_ADMIN só é utilizável com `mfa_verified_at` (B2). */
  superAdminRequiresMfa: boolean;
}

/** Política de cada ambiente. Não existe outra forma de obtê-la (nenhuma variável de ambiente a altera). */
export function principalPolicyFor(environment: RuntimeEnv): PrincipalPolicy {
  const production = environment === "production";
  return Object.freeze({ platformAdminRequiresMfa: production, superAdminRequiresMfa: production });
}

/** Sem política informada: a mais restritiva (falha fechada). */
const STRICT_POLICY: PrincipalPolicy = Object.freeze({ platformAdminRequiresMfa: true, superAdminRequiresMfa: true });

/** MFA verificado = data VÁLIDA vinda do banco (nunca `Invalid Date`, texto ou valor do cliente). */
export function isVerifiedMfaTimestamp(value: unknown): value is Date {
  return value instanceof Date && !Number.isNaN(value.getTime());
}

/** O papel exige MFA nesta política? (única definição, usada também por login e troca de empresa). */
export function roleRequiresMfa(role: string, policy: Pick<PrincipalPolicy, "superAdminRequiresMfa">): boolean {
  return policy.superAdminRequiresMfa && role === "SUPER_ADMIN";
}

/**
 * Fatos autoritativos da conta, num único snapshot. A empresa considerada é a
 * `active_tenant_id` RELIDA da sessão (nunca um valor da requisição).
 * `has_active_membership` olha TODOS os vínculos da conta (detecção de conflito).
 */
export const LOAD_PRINCIPAL_SQL = `SELECT s.principal_type,
       s.active_tenant_id,
       s.mfa_verified_at,
       s.revoked_at IS NULL AS session_active,
       a.status AS account_status,
       pa.status AS platform_admin_status,
       EXISTS (
         SELECT 1 FROM iam.memberships am
          WHERE am.account_id = s.account_id AND am.status = 'active'
       ) AS has_active_membership,
       m.id AS membership_id,
       m.role AS membership_role,
       m.status AS membership_status,
       t.id AS tenant_id,
       t.status AS tenant_status
  FROM iam.sessions s
  JOIN iam.accounts a ON a.id = s.account_id
  LEFT JOIN iam.platform_admins pa ON pa.account_id = s.account_id
  LEFT JOIN iam.memberships m ON m.account_id = s.account_id AND m.tenant_id = s.active_tenant_id
  LEFT JOIN tenancy.tenants t ON t.id = m.tenant_id
 WHERE s.id = $1 AND s.account_id = $2`;

export interface PrincipalFactsRow {
  [column: string]: unknown;
  principal_type: string;
  active_tenant_id: string | null;
  /** Relido da sessão. Ausente (fatos de versões anteriores/testes) = não verificado. */
  mfa_verified_at?: Date | null;
  session_active: boolean;
  account_status: string;
  platform_admin_status: string | null;
  has_active_membership: boolean;
  membership_id: string | null;
  membership_role: string | null;
  membership_status: string | null;
  tenant_id: string | null;
  tenant_status: string | null;
}

const fail = (reason: PrincipalFailureReason): PrincipalResolution => ({ ok: false, reason });

const isTenantRole = (role: string | null): role is TenantRole =>
  role !== null && (TENANT_ROLES as readonly string[]).includes(role);

/** Decisão pura sobre os fatos do banco (testável sem banco). */
export function decidePrincipal(
  session: SessionPrincipal,
  facts: PrincipalFactsRow | undefined,
  policy: PrincipalPolicy = STRICT_POLICY,
): PrincipalResolution {
  if (!facts) return fail("session_not_found");
  if (facts.session_active !== true) return fail("session_revoked");
  // O que o serviço de sessão entregou precisa ser exatamente o que está no banco agora.
  if (facts.principal_type !== session.principalType || facts.active_tenant_id !== session.activeTenantId) {
    return fail("session_mismatch");
  }
  if (facts.account_status !== "active") return fail("account_inactive");

  const declared = facts.principal_type;
  if (declared !== "PLATFORM_ADMIN" && declared !== "TENANT_MEMBER") return fail("unsupported_principal_type");
  if (!isPrincipalAllowedForProduct(session.product, declared)) return fail("wrong_product");

  const isPlatformAdmin = facts.platform_admin_status === "active";
  const isTenantMember = facts.has_active_membership === true;
  // Categorias incompatíveis ao mesmo tempo: nenhuma precedência, falha fechada.
  if (isPlatformAdmin && isTenantMember) return fail("identity_conflict");

  const base = { accountId: session.accountId, sessionId: session.sessionId };

  if (declared === "PLATFORM_ADMIN") {
    if (isPlatformAdmin) {
      // D2: em production, sem MFA verificado não há identidade de administrador (sem exceção).
      if (policy.platformAdminRequiresMfa && !isVerifiedMfaTimestamp(facts.mfa_verified_at)) return fail("mfa_required");
      // Nenhum acesso a empresa é derivado daqui (sem tenantId, sem papel).
      return { ok: true, principal: { type: "PLATFORM_ADMIN", ...base } };
    }
    return fail(isTenantMember ? "principal_type_mismatch" : "not_platform_admin");
  }

  // TENANT_MEMBER
  if (isPlatformAdmin) return fail("principal_type_mismatch");
  if (facts.active_tenant_id === null) return fail("tenant_not_selected");
  if (facts.membership_id === null) return fail("membership_not_found");
  if (facts.membership_status !== "active") return fail("membership_inactive");
  if (facts.tenant_id === null || facts.tenant_status === null) return fail("tenant_not_found");
  if (facts.tenant_id !== facts.active_tenant_id) return fail("session_mismatch");
  if (!OPERATIONAL_TENANT_STATUSES.has(facts.tenant_status)) return fail("tenant_inactive");
  if (!isTenantRole(facts.membership_role)) return fail("unknown_role");
  // B2: papel efetivo do vínculo ativo; MFA relido do banco (nunca o objeto de sessão em memória).
  if (roleRequiresMfa(facts.membership_role, policy) && !isVerifiedMfaTimestamp(facts.mfa_verified_at)) {
    return fail("mfa_required");
  }

  return {
    ok: true,
    principal: {
      type: "TENANT_MEMBER",
      ...base,
      tenantId: facts.tenant_id,
      membershipId: facts.membership_id,
      role: facts.membership_role,
    },
  };
}

/**
 * Lê os fatos e decide. Erros do banco são propagados (já convertidos em
 * erros seguros pela camada de banco): sem banco, nenhuma identidade é concedida.
 */
export async function loadPrincipal(
  db: PrincipalDb,
  session: SessionPrincipal,
  policy: PrincipalPolicy = STRICT_POLICY,
): Promise<PrincipalResolution> {
  const result = await db.query<PrincipalFactsRow>(LOAD_PRINCIPAL_SQL, [session.sessionId, session.accountId]);
  if (result.rows.length > 1) throw new Error("loadPrincipal: mais de uma linha para a mesma sessão.");
  return decidePrincipal(session, result.rows[0], policy);
}

/** `environment` é obrigatório: a regra de MFA de PLATFORM_ADMIN depende dele (D2). */
export function createPrincipalLoader(options: { db: PrincipalDb; environment: RuntimeEnv }): PrincipalLoader {
  const policy = principalPolicyFor(options.environment);
  return { loadPrincipal: (session) => loadPrincipal(options.db, session, policy) };
}
