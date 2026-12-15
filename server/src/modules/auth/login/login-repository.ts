import type { Database } from "../../../infra/database/postgres.ts";
import type { PrincipalType } from "../products.ts";
import { MS, SESSION_COLUMNS, toRecord, type SessionRecord, type SessionRow } from "../session/session-repository.ts";

/**
 * Acesso ao banco do login e do logout (P1.4.1).
 *
 * Mesmas regras de session-repository.ts: SQL parametrizado, datas do
 * `now()` do PostgreSQL e uma instrução por operação. Onde há mais de uma
 * escrita (sessão + revogação da anterior + auditoria), elas ficam numa CTE
 * que modifica dados, atômica: ou tudo é aplicado, ou nada.
 *
 * Nenhuma instrução recebe e-mail digitado fora da busca da conta, nem senha,
 * token em claro ou IP em claro: só hashes (SHA-256 do token, HMAC do e-mail
 * e do IP).
 */

export type LoginDb = Pick<Database, "query">;

/** Status de empresa elegíveis (mesmos de OPERATIONAL_TENANT_STATUSES). */
const ELIGIBLE_TENANT_STATUSES_SQL = `('trial', 'active')`;

// ---------------------------------------------------------------------------
// Contadores de tentativas (iam.auth_attempts)
// ---------------------------------------------------------------------------

/**
 * Conta UMA tentativa por e-mail e por IP na janela fixa atual, numa só
 * instrução. O upsert é atômico por linha: tentativas simultâneas serializam
 * no conflito da chave primária e cada uma recebe uma contagem distinta
 * (nenhum incremento se perde). A janela é `date_bin` (alinhada a uma origem
 * fixa), igual para todas as instâncias.
 */
export const COUNT_LOGIN_ATTEMPTS_SQL = `INSERT INTO iam.auth_attempts AS aa (scope, key_hash, window_start, expires_at)
  SELECT v.scope, v.key_hash, w.window_start, w.window_start + ${MS("$3")}
    FROM (VALUES ('login_email'::text, $1::bytea), ('login_ip'::text, $2::bytea)) AS v (scope, key_hash)
   CROSS JOIN (SELECT date_bin(${MS("$3")}, now(), timestamptz '2000-01-01 00:00:00+00') AS window_start) AS w
  ON CONFLICT (scope, key_hash, window_start)
  DO UPDATE SET attempt_count = aa.attempt_count + 1, last_attempt_at = now()
  RETURNING aa.scope, aa.attempt_count,
            GREATEST(0, CEIL(EXTRACT(EPOCH FROM (aa.expires_at - now())) * 1000))::bigint AS retry_after_ms`;

export interface AttemptCount {
  scope: "login_email" | "login_ip";
  attemptCount: number;
  retryAfterMs: number;
}

export async function countLoginAttempts(
  db: LoginDb,
  input: { emailKey: Buffer; ipKey: Buffer; windowMs: number },
): Promise<AttemptCount[]> {
  const result = await db.query<{ scope: string; attempt_count: number; retry_after_ms: string | number; [column: string]: unknown }>(
    COUNT_LOGIN_ATTEMPTS_SQL,
    [input.emailKey, input.ipKey, input.windowMs],
  );
  if (result.rows.length !== 2) throw new Error("countLoginAttempts: esperadas duas contagens (e-mail e IP).");
  return result.rows.map((row) => {
    if (row.scope !== "login_email" && row.scope !== "login_ip") throw new Error("countLoginAttempts: escopo inesperado.");
    return { scope: row.scope, attemptCount: Number(row.attempt_count), retryAfterMs: Number(row.retry_after_ms) };
  });
}

// ---------------------------------------------------------------------------
// Fatos da conta para o login
// ---------------------------------------------------------------------------

/**
 * Conta pelo e-mail normalizado e, no mesmo snapshot, os fatos que decidem a
 * identidade: administração da plataforma, existência de QUALQUER vínculo
 * ativo (detecção de conflito, como em loadPrincipal) e os vínculos ELEGÍVEIS
 * (vínculo ativo em empresa trial/active), ordenados de forma estável.
 */
const loginAccountSql = (where: string) => `SELECT a.id,
       a.password_hash,
       a.password_algo,
       a.status AS account_status,
       (a.locked_until IS NOT NULL AND a.locked_until > now()) AS locked,
       pa.status AS platform_admin_status,
       EXISTS (
         SELECT 1 FROM iam.memberships am
          WHERE am.account_id = a.id AND am.status = 'active'
       ) AS has_active_membership,
       COALESCE((
         -- usable (B2, P1.4.3.0.1): com $2 verdadeiro (production), vínculo SUPER_ADMIN não é
         -- utilizável numa sessão sem MFA verificado.
         SELECT json_agg(json_build_object('tenantId', m.tenant_id, 'role', m.role,
                                           'usable', (m.role <> 'SUPER_ADMIN' OR NOT $2::boolean))
                         ORDER BY m.tenant_id)
           FROM iam.memberships m
           JOIN tenancy.tenants t ON t.id = m.tenant_id
          WHERE m.account_id = a.id AND m.status = 'active' AND t.status IN ${ELIGIBLE_TENANT_STATUSES_SQL}
       ), '[]'::json) AS eligible_tenants,
       -- P1.5.2.4: MFA ativo → o login exige o segundo fator antes de qualquer sessão (D1, D3).
       EXISTS (
         SELECT 1 FROM iam.mfa_totp_factors f
          WHERE f.account_id = a.id AND f.status = 'active'
       ) AS mfa_active
  FROM iam.accounts a
  LEFT JOIN iam.platform_admins pa ON pa.account_id = a.id
 WHERE ${where}`;

export const FIND_LOGIN_ACCOUNT_SQL = loginAccountSql("a.email = $1");

/** Os mesmos fatos pela conta (P1.5.2.4): identidade refeita no banco depois do MFA, nunca vinda do cliente. */
export const FIND_LOGIN_ACCOUNT_BY_ID_SQL = loginAccountSql("a.id = $1");

export interface LoginAccountFacts {
  accountId: string;
  passwordHash: string | null;
  passwordAlgorithm: string | null;
  accountStatus: string;
  locked: boolean;
  platformAdminStatus: string | null;
  hasActiveMembership: boolean;
  eligibleTenants: EligibleLoginTenant[];
  /** Fator TOTP ativo: o login passa pelo desafio de MFA (P1.5.2.4). */
  mfaActive: boolean;
}

/** Vínculo ativo em empresa trial/active. `usable`: utilizável pela política de MFA do ambiente (B2). */
export interface EligibleLoginTenant {
  tenantId: string;
  role: string;
  usable: boolean;
}

interface LoginAccountRow {
  [column: string]: unknown;
  id: string;
  password_hash: string | null;
  password_algo: string | null;
  account_status: string;
  locked: boolean;
  platform_admin_status: string | null;
  has_active_membership: boolean;
  eligible_tenants: unknown;
  mfa_active?: boolean;
}

function eligibleTenantsOf(value: unknown): EligibleLoginTenant[] {
  if (!Array.isArray(value)) throw new Error("findLoginAccount: lista de empresas inválida.");
  return value.map((item: unknown) => {
    const entry = item as { tenantId?: unknown; role?: unknown; usable?: unknown } | null;
    if (typeof entry?.tenantId !== "string" || typeof entry.role !== "string" || typeof entry.usable !== "boolean") {
      throw new Error("findLoginAccount: empresa elegível inválida.");
    }
    return { tenantId: entry.tenantId, role: entry.role, usable: entry.usable };
  });
}

export async function findLoginAccount(
  db: LoginDb,
  normalizedEmail: string,
  policy: { superAdminRequiresMfa: boolean },
): Promise<LoginAccountFacts | null> {
  if (typeof policy?.superAdminRequiresMfa !== "boolean") throw new TypeError("superAdminRequiresMfa é obrigatório.");
  const result = await db.query<LoginAccountRow>(FIND_LOGIN_ACCOUNT_SQL, [normalizedEmail, policy.superAdminRequiresMfa]);
  if (result.rows.length > 1) throw new Error("findLoginAccount: mais de uma conta para o mesmo e-mail.");
  return result.rows[0] ? toLoginFacts(result.rows[0]) : null;
}

/** P1.5.2.4: fatos pela conta (identidade refeita depois do MFA). */
export async function findLoginAccountById(
  db: LoginDb,
  accountId: string,
  policy: { superAdminRequiresMfa: boolean },
): Promise<LoginAccountFacts | null> {
  if (typeof policy?.superAdminRequiresMfa !== "boolean") throw new TypeError("superAdminRequiresMfa é obrigatório.");
  const result = await db.query<LoginAccountRow>(FIND_LOGIN_ACCOUNT_BY_ID_SQL, [accountId, policy.superAdminRequiresMfa]);
  if (result.rows.length > 1) throw new Error("findLoginAccountById: mais de uma linha para a mesma conta.");
  return result.rows[0] ? toLoginFacts(result.rows[0]) : null;
}

function toLoginFacts(row: LoginAccountRow): LoginAccountFacts {
  return {
    accountId: row.id,
    passwordHash: row.password_hash,
    passwordAlgorithm: row.password_algo,
    accountStatus: row.account_status,
    locked: row.locked === true,
    platformAdminStatus: row.platform_admin_status,
    hasActiveMembership: row.has_active_membership === true,
    eligibleTenants: eligibleTenantsOf(row.eligible_tenants),
    mfaActive: row.mfa_active === true,
  };
}

// ---------------------------------------------------------------------------
// Criação da sessão de login (+ revogação da anterior + auditoria)
// ---------------------------------------------------------------------------

/**
 * Uma instrução:
 * 1. `eligible`: RECONFERE no banco, no instante da escrita, a decisão tomada
 *    pelo serviço (conta ativa e não bloqueada; PLATFORM_ADMIN ativo e sem
 *    vínculo ativo; ou TENANT_MEMBER sem administração ativa, com a empresa
 *    pedida elegível, ou sem empresa e com 2+ empresas elegíveis). Se algo
 *    mudou entre a leitura e a escrita, nada é criado.
 * 2. `created`: sessão nova (família nova), já com a empresa ativa quando houver.
 * 3. `previous`: revoga a sessão do cookie recebido SOMENTE se ela for da MESMA
 *    conta e ainda estiver ativa, e só se a nova sessão foi criada. Motivo
 *    `rotated` (substituída): o token antigo é só recusado, sem apagar o
 *    cookie, como na rotação (P1.3.3B.2) — uma requisição paralela com o
 *    token antigo não pode apagar o cookie novo.
 * 4. `audit`: `login_succeeded` com conta, sessão criada e `ip_hash`.
 *    (`auth_events_tenant_switch_check` proíbe empresa em eventos de login.)
 *
 * MFA (P1.4.3.0.1): a sessão criada aqui nunca tem `mfa_verified_at`. Por
 * isso, com `$9` verdadeiro (production, B2), vínculo SUPER_ADMIN não conta
 * como empresa pedida nem na contagem de 2+ empresas; com `$10` verdadeiro
 * (production, D2), PLATFORM_ADMIN não é criado. Uma chamada direta a este
 * repositório não contorna a política do serviço.
 */
export const CREATE_LOGIN_SESSION_SQL = `WITH eligible AS (
    SELECT a.id
      FROM iam.accounts a
     WHERE a.id = $1
       AND a.status = 'active'
       AND (a.locked_until IS NULL OR a.locked_until <= now())
       AND (
         (
           $3::text = 'PLATFORM_ADMIN' AND $4::uuid IS NULL
           AND NOT $10::boolean
           AND EXISTS (SELECT 1 FROM iam.platform_admins pa WHERE pa.account_id = a.id AND pa.status = 'active')
           AND NOT EXISTS (SELECT 1 FROM iam.memberships am WHERE am.account_id = a.id AND am.status = 'active')
         )
         OR (
           $3::text = 'TENANT_MEMBER'
           AND NOT EXISTS (SELECT 1 FROM iam.platform_admins pa WHERE pa.account_id = a.id AND pa.status = 'active')
           AND (
             (
               $4::uuid IS NOT NULL
               AND EXISTS (
                 SELECT 1 FROM iam.memberships m
                   JOIN tenancy.tenants t ON t.id = m.tenant_id
                  WHERE m.account_id = a.id AND m.tenant_id = $4::uuid
                    AND m.status = 'active' AND t.status IN ${ELIGIBLE_TENANT_STATUSES_SQL}
                    AND (m.role <> 'SUPER_ADMIN' OR NOT $9::boolean)
               )
             )
             OR (
               $4::uuid IS NULL
               AND (
                 SELECT count(*) FROM iam.memberships m
                   JOIN tenancy.tenants t ON t.id = m.tenant_id
                  WHERE m.account_id = a.id AND m.status = 'active' AND t.status IN ${ELIGIBLE_TENANT_STATUSES_SQL}
                    AND (m.role <> 'SUPER_ADMIN' OR NOT $9::boolean)
               ) >= 2
             )
           )
         )
       )
  ),
  created AS (
    INSERT INTO iam.sessions AS s
      (account_id, token_hash, principal_type, active_tenant_id, idle_expires_at, absolute_expires_at, mfa_verified_at,
       mfa_challenge_id, mfa_factor_id, mfa_totp_step, mfa_recovery_code_id)
    SELECT e.id, $2, $3::text, $4::uuid,
           now() + LEAST(${MS("$5")}, ${MS("$6")}),
           now() + ${MS("$6")},
           -- P1.5.2.4/P1.5.2.5.2: mfa_verified_at só junto com a prova do segundo fator (o desafio). O gatilho
           -- sessions_mfa_proof confere a prova e CONSOME o desafio nesta mesma instrução.
           CASE WHEN $11::uuid IS NOT NULL THEN now() END,
           $11::uuid, $12::uuid, $13::bigint, $14::uuid
      FROM eligible e
    RETURNING ${SESSION_COLUMNS}
  ),
  previous AS (
    UPDATE iam.sessions AS p
       SET revoked_at = now(), revoked_reason = 'rotated'
     WHERE $7::bytea IS NOT NULL
       AND p.token_hash = $7::bytea
       AND p.account_id = $1
       AND p.revoked_at IS NULL
       AND EXISTS (SELECT 1 FROM created)
    RETURNING p.id
  ),
  audit AS (
    INSERT INTO iam.auth_events (account_id, event, ip_hash, session_id)
    SELECT c.account_id, 'login_succeeded', $8::bytea, c.id FROM created c
    RETURNING id
  )
  SELECT c.*,
         (SELECT count(*) FROM previous)::int AS previous_revoked,
         (SELECT count(*) FROM audit)::int AS audit_count
    FROM created c`;

export interface CreateLoginSessionInput {
  accountId: string;
  tokenHash: Buffer;
  principalType: Extract<PrincipalType, "PLATFORM_ADMIN" | "TENANT_MEMBER">;
  /** Empresa ativa (TENANT_MEMBER com uma única empresa elegível) ou `null`. */
  activeTenantId: string | null;
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
  /** SHA-256 do token do cookie recebido (se houver): revogado só se for da mesma conta. */
  previousTokenHash: Buffer | null;
  ipHash: Buffer;
  /** Política do ambiente (B2): vínculo SUPER_ADMIN não utilizável por sessão sem MFA. Sem padrão. */
  superAdminRequiresMfa: boolean;
  /** Política do ambiente (D2): PLATFORM_ADMIN não utilizável por sessão sem MFA. Sem padrão. */
  platformAdminRequiresMfa: boolean;
  /**
   * P1.5.2.4/P1.5.2.5.2: prova do segundo fator conferida NESTE fluxo. Com ela, a sessão nasce com
   * `mfa_verified_at` e grava desafio, fator e passo TOTP ou código de recuperação; o gatilho do banco confere a
   * prova e CONSOME o desafio (o serviço não o consome antes). Sem ela, nunca há `mfa_verified_at`. Só o
   * serviço de login com MFA a passa, e então pode passar as políticas acima como `false` (MFA satisfeito).
   */
  mfaProof?: LoginMfaProof | null;
}

/** Prova do login com MFA gravada na sessão (exatamente um entre `totpStep` e `recoveryCodeId`). */
export interface LoginMfaProof {
  challengeId: string;
  factorId: string;
  totpStep: number | null;
  recoveryCodeId: string | null;
}

export interface CreatedLoginSession {
  record: SessionRecord;
  previousRevoked: boolean;
}

/** `null` se a reconferência no banco recusou (estado mudou entre a leitura e a escrita). */
export async function createLoginSession(db: LoginDb, input: CreateLoginSessionInput): Promise<CreatedLoginSession | null> {
  if (typeof input.superAdminRequiresMfa !== "boolean" || typeof input.platformAdminRequiresMfa !== "boolean") {
    throw new TypeError("createLoginSession exige a política de MFA (superAdminRequiresMfa e platformAdminRequiresMfa).");
  }
  const proof = input.mfaProof ?? null;
  if (proof !== null && (proof.totpStep === null) === (proof.recoveryCodeId === null)) {
    throw new TypeError("createLoginSession: a prova MFA exige exatamente um entre passo TOTP e código de recuperação.");
  }
  const result = await db.query<SessionRow & { previous_revoked: number; audit_count: number }>(CREATE_LOGIN_SESSION_SQL, [
    input.accountId,
    input.tokenHash,
    input.principalType,
    input.activeTenantId,
    input.idleTimeoutMs,
    input.absoluteTimeoutMs,
    input.previousTokenHash,
    input.ipHash,
    input.superAdminRequiresMfa,
    input.platformAdminRequiresMfa,
    proof?.challengeId ?? null,
    proof?.factorId ?? null,
    proof?.totpStep ?? null,
    proof?.recoveryCodeId ?? null,
  ]);
  const row = result.rows[0];
  if (!row) return null;
  if (result.rows.length !== 1 || row.audit_count !== 1) throw new Error("createLoginSession: auditoria do login não gravada.");
  return { record: toRecord(row), previousRevoked: row.previous_revoked === 1 };
}

// ---------------------------------------------------------------------------
// Falha de login (auditoria)
// ---------------------------------------------------------------------------

/** `login_failed`: conta só quando existe; sem motivo (fica no log), sem e-mail digitado. */
export const RECORD_LOGIN_FAILED_SQL = `INSERT INTO iam.auth_events (account_id, event, ip_hash)
  VALUES ($1::uuid, 'login_failed', $2::bytea)`;

export async function recordLoginFailed(db: LoginDb, input: { accountId: string | null; ipHash: Buffer }): Promise<void> {
  await db.query(RECORD_LOGIN_FAILED_SQL, [input.accountId, input.ipHash]);
}

// ---------------------------------------------------------------------------
// Logout
// ---------------------------------------------------------------------------

/**
 * Revoga a sessão do token (`logout`) e grava o evento `logout`, numa
 * instrução. Só sessão ativa (não revogada, dentro dos prazos) de um tipo de
 * principal do produto; qualquer outra situação não grava nada (logout
 * repetido é inócuo). Nenhuma outra sessão da conta é tocada.
 */
export const LOGOUT_SESSION_SQL = `WITH revoked AS (
    UPDATE iam.sessions AS s
       SET revoked_at = now(), revoked_reason = 'logout'
     WHERE s.token_hash = $1
       AND s.revoked_at IS NULL
       AND s.idle_expires_at > now()
       AND s.absolute_expires_at > now()
       AND s.principal_type = ANY ($2::text[])
    RETURNING s.id, s.account_id
  ),
  audit AS (
    INSERT INTO iam.auth_events (account_id, event, session_id)
    SELECT r.account_id, 'logout', r.id FROM revoked r
    RETURNING id
  )
  SELECT (SELECT count(*) FROM revoked)::int AS revoked, (SELECT count(*) FROM audit)::int AS audit_count`;

/** `true` se uma sessão foi revogada (e auditada). */
export async function logoutSession(
  db: LoginDb,
  input: { tokenHash: Buffer; principalTypes: readonly PrincipalType[] },
): Promise<boolean> {
  const result = await db.query<{ revoked: number; audit_count: number }>(LOGOUT_SESSION_SQL, [
    input.tokenHash,
    [...input.principalTypes],
  ]);
  const row = result.rows[0];
  if (!row || row.revoked !== row.audit_count) throw new Error("logoutSession: auditoria do logout não gravada.");
  return row.revoked === 1;
}

// ---------------------------------------------------------------------------
// Reautenticação por senha (P1.5.2.5.3)
// ---------------------------------------------------------------------------

/**
 * Fatos da conta da SESSÃO para conferir a senha atual (conta sem MFA que gerencia as próprias sessões).
 * A conta vem da sessão validada, nunca do cliente. O e-mail só serve para a chave HMAC do limite
 * `login_email` (o mesmo orçamento de tentativas do login: a reautenticação não abre outro caminho de
 * adivinhação de senha).
 */
export const FIND_REAUTH_ACCOUNT_SQL = `SELECT a.email, a.password_hash, a.password_algo, a.status AS account_status,
       (a.locked_until IS NOT NULL AND a.locked_until > now()) AS locked
  FROM iam.accounts a
 WHERE a.id = $1`;

export interface ReauthAccountFacts {
  email: string;
  passwordHash: string | null;
  passwordAlgorithm: string | null;
  accountStatus: string;
  locked: boolean;
}

export async function findReauthAccount(db: LoginDb, accountId: string): Promise<ReauthAccountFacts | null> {
  const result = await db.query<{
    email: string;
    password_hash: string | null;
    password_algo: string | null;
    account_status: string;
    locked: boolean;
    [column: string]: unknown;
  }>(FIND_REAUTH_ACCOUNT_SQL, [accountId]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    email: row.email,
    passwordHash: row.password_hash,
    passwordAlgorithm: row.password_algo,
    accountStatus: row.account_status,
    locked: row.locked === true,
  };
}
