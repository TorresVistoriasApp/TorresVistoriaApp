import type { TenantRole } from "../principal/load-principal.ts";
import { LOCKED_SESSION_ACCOUNT_SQL, MS, SESSION_COLUMNS, toRecord, type SessionDb, type SessionRecord, type SessionRow } from "./session-repository.ts";

/**
 * Seleção e troca da empresa ativa (P1.3.6.1). Só repositório: sem rotas.
 *
 * Módulo separado de session-repository.ts de propósito: lá vale o invariante
 * de que nenhuma instrução de sessão grava auditoria (P1.3.3B.2); aqui a troca
 * DEVE gravar `tenant_switched` junto com a mudança. Colunas, mapeamento e
 * conversão de milissegundos são reaproveitados de session-repository.ts.
 *
 * Elegibilidade (as MESMAS regras nas duas instruções, e as mesmas que
 * `loadPrincipal` aplica a cada requisição):
 * - conta `active`;
 * - vínculo `active` da própria conta com a empresa;
 * - empresa `trial` ou `active`;
 * - conta SEM administração ativa da plataforma (conflito de identidade:
 *   `loadPrincipal` recusaria a sessão de qualquer forma).
 * A troca exige ainda sessão `TENANT_MEMBER`, não revogada e dentro dos dois
 * prazos.
 */

/** Empresa que a conta pode selecionar: só o necessário para a escolha. */
export interface SelectableTenant {
  tenantId: string;
  /** Papel do vínculo nessa empresa (de `iam.memberships.role`). */
  role: TenantRole;
  /**
   * Nome de exibição (`tenancy.tenants.display_name`, P1.4.3.1). `null` quando a
   * empresa ainda não tem nome (coluna nulável, decisão C7): o servidor não
   * inventa um nome; quem exibe decide o texto alternativo.
   */
  displayName: string | null;
}

/**
 * Vínculos ativos da conta em empresas operacionais, UTILIZÁVEIS pela sessão
 * informada; nada sobre empresas sem vínculo ativo.
 *
 * A sessão entra pelo `id` E pela conta (`$1`/`$2`): a regra de MFA (B2,
 * P1.4.3.0.1) depende do `mfa_verified_at` DESSA sessão, relido do banco.
 * Com `$3` verdadeiro (production), vínculo SUPER_ADMIN sem MFA verificado na
 * sessão não aparece: a lista não revela que ele existe.
 */
export const LIST_SELECTABLE_TENANTS_SQL = `SELECT m.tenant_id, m.role, t.display_name
  FROM iam.sessions s
  JOIN iam.accounts a ON a.id = s.account_id
  JOIN iam.memberships m ON m.account_id = s.account_id
  JOIN tenancy.tenants t ON t.id = m.tenant_id
 WHERE s.id = $1
   AND s.account_id = $2
   AND m.status = 'active'
   AND t.status IN ('trial', 'active')
   AND a.status = 'active'
   AND NOT EXISTS (
         SELECT 1 FROM iam.platform_admins p
          WHERE p.account_id = m.account_id AND p.status = 'active'
       )
   AND (m.role <> 'SUPER_ADMIN' OR NOT $3::boolean OR s.mfa_verified_at IS NOT NULL)
 ORDER BY m.created_at, m.tenant_id`;

export interface ListSelectableTenantsInput {
  sessionId: string;
  accountId: string;
  /** Política do ambiente (B2): vínculo SUPER_ADMIN exige MFA verificado na sessão. Sem padrão. */
  superAdminRequiresMfa: boolean;
}

export async function listSelectableTenants(db: SessionDb, input: ListSelectableTenantsInput): Promise<SelectableTenant[]> {
  if (typeof input.superAdminRequiresMfa !== "boolean") throw new TypeError("superAdminRequiresMfa é obrigatório.");
  const result = await db.query<{ tenant_id: string; role: TenantRole; display_name: unknown }>(LIST_SELECTABLE_TENANTS_SQL, [
    input.sessionId,
    input.accountId,
    input.superAdminRequiresMfa,
  ]);
  return result.rows.map((row) => ({
    tenantId: row.tenant_id,
    role: row.role,
    // Só texto vira nome; qualquer outra coisa (inclusive ausência) é `null` explícito.
    displayName: typeof row.display_name === "string" ? row.display_name : null,
  }));
}

/**
 * Troca atômica, numa ÚNICA instrução (três CTEs que alteram dados):
 *
 * 1. `previous`: revoga a sessão atual com `tenant_changed` somente se TODAS
 *    as condições de elegibilidade forem verdadeiras (compare-and-swap em
 *    `revoked_at IS NULL`). Inelegível → nada é revogado.
 * 2. `successor`: cria a sucessora a partir da linha revogada — novo token
 *    (só o hash), mesma família, mesmo MFA, mesma expiração ABSOLUTA, nova
 *    inatividade limitada pela absoluta, e a nova empresa ativa (a FK
 *    `sessions_active_membership_fkey` ainda confere o par conta/empresa).
 *    P1.5.2.5.3: copia `client_label` da sessão anterior (no banco, nunca do
 *    cliente); NÃO copia a prova do login com MFA nem herda elevação: a revogação
 *    da anterior (`tenant_changed`) revoga as elevações dela no mesmo instante
 *    (gatilho sessions_revoke_mfa_elevations) e a sucessora nasce sem nenhuma.
 * 3. `audit`: grava `tenant_switched` com sessão anterior/nova e empresa
 *    anterior/nova. Só identificadores; nada de token.
 *
 * Atomicidade: uma instrução é uma transação implícita; qualquer erro (inclusive
 * na auditoria) desfaz as três partes.
 *
 * Concorrência: duas trocas com a mesma sessão disputam o lock da linha; a
 * segunda reavalia `revoked_at IS NULL`, não encontra nada, não cria sucessora
 * nem auditoria. Resultado: no máximo uma sucessora.
 *
 * Com o gerenciamento de sessões (A1 da P1.5.2.5.3): a conta é travada FOR SHARE
 * ANTES da sessão (LOCKED_SESSION_ACCOUNT_SQL), em série com a revogação, que a
 * trava FOR NO KEY UPDATE. A sucessora não escapa de uma revogação concorrente.
 */
export const SWITCH_ACTIVE_TENANT_SQL = `WITH previous AS (
    UPDATE iam.sessions AS s
       SET revoked_at = now(), revoked_reason = 'tenant_changed'
      FROM ${LOCKED_SESSION_ACCOUNT_SQL}
     WHERE s.id = $1
       AND a.id = s.account_id
       AND a.status = 'active'
       AND s.principal_type = 'TENANT_MEMBER'
       AND s.revoked_at IS NULL
       AND s.idle_expires_at > now()
       AND s.absolute_expires_at > now()
       AND EXISTS (
             SELECT 1
               FROM iam.memberships m
               JOIN tenancy.tenants t ON t.id = m.tenant_id
              WHERE m.account_id = s.account_id
                AND m.tenant_id = $2::uuid
                AND m.status = 'active'
                AND t.status IN ('trial', 'active')
                -- B2 (P1.4.3.0.1): SUPER_ADMIN só com MFA verificado NESTA sessão (s, a linha atualizada).
                AND (m.role <> 'SUPER_ADMIN' OR NOT $5::boolean OR s.mfa_verified_at IS NOT NULL)
           )
       AND NOT EXISTS (
             SELECT 1 FROM iam.platform_admins p
              WHERE p.account_id = s.account_id AND p.status = 'active'
           )
    RETURNING s.id AS previous_session_id, s.account_id, s.family_id, s.principal_type,
              s.active_tenant_id AS previous_tenant_id, s.mfa_verified_at, s.absolute_expires_at,
              s.user_agent_hash, s.ip_hash, s.client_label
  ),
  successor AS (
    INSERT INTO iam.sessions AS s
      (account_id, family_id, token_hash, principal_type, active_tenant_id, mfa_verified_at,
       idle_expires_at, absolute_expires_at, user_agent_hash, ip_hash, client_label)
    SELECT account_id, family_id, $3, principal_type, $2::uuid, mfa_verified_at,
           LEAST(now() + ${MS("$4")}, absolute_expires_at), absolute_expires_at, user_agent_hash, ip_hash, client_label
      FROM previous
    RETURNING ${SESSION_COLUMNS}
  ),
  audit AS (
    INSERT INTO iam.auth_events (account_id, event, session_id, previous_session_id, tenant_id, previous_tenant_id)
    SELECT n.account_id, 'tenant_switched', n.id, p.previous_session_id, n.active_tenant_id, p.previous_tenant_id
      FROM successor n
     CROSS JOIN previous p
    RETURNING id
  )
  SELECT n.*, (SELECT count(*)::int FROM audit) AS audit_count
    FROM successor n`;

export interface SwitchActiveTenantInput {
  sessionId: string;
  /** Empresa pedida. Formato UUID já validado pelo chamador (senão o PostgreSQL recusaria o cast). */
  tenantId: string;
  /** Hash do novo token (o token puro nunca chega ao banco). */
  newTokenHash: Buffer;
  idleTimeoutMs: number;
  /** Política do ambiente (B2): troca para vínculo SUPER_ADMIN exige MFA verificado na sessão. Sem padrão. */
  superAdminRequiresMfa: boolean;
}

/**
 * Executa a troca. `null` quando nada mudou: sessão já substituída, revogada
 * ou expirada; conta inativa; tipo diferente de TENANT_MEMBER; vínculo ou
 * empresa inelegíveis; conflito com administração da plataforma — ou porque
 * outra troca/rotação concorrente venceu.
 */
export async function switchActiveTenant(db: SessionDb, input: SwitchActiveTenantInput): Promise<SessionRecord | null> {
  if (typeof input.superAdminRequiresMfa !== "boolean") throw new TypeError("superAdminRequiresMfa é obrigatório.");
  const result = await db.query<SessionRow & { audit_count: number }>(SWITCH_ACTIVE_TENANT_SQL, [
    input.sessionId,
    input.tenantId,
    input.newTokenHash,
    input.idleTimeoutMs,
    input.superAdminRequiresMfa,
  ]);
  const row = result.rows[0];
  if (!row) return null;
  // Defesa: a instrução sempre grava exatamente uma auditoria junto da sucessora.
  if (row.audit_count !== 1) throw new Error("Troca de empresa sem auditoria correspondente.");
  return toRecord(row);
}
