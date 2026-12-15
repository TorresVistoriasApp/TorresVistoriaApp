import type { PrincipalType } from "../products.ts";
import { accountHasActiveFactor } from "./session-elevation-repository.ts";
import type { SessionDb } from "./session-repository.ts";

/**
 * Gerenciamento das sessões da PRÓPRIA conta (P1.5.2.5.3, bloco D): listagem, revogação de uma sessão e das
 * demais.
 *
 * Isolamento por conta: TODA instrução filtra `account_id = <conta da sessão validada>` no SQL (e o tipo de
 * principal do produto da rota). Sessão de outra conta é indistinguível de sessão inexistente. Nada de token,
 * hash, IP, User-Agent, família ou prova MFA sai daqui: só id, datas, rótulo e se houve MFA no login.
 *
 * Revogação: motivo `user_revoked`; auditoria na MESMA instrução (CTE): `session_revoked` (uma) ou
 * `logout_all` (lote, só quando algo foi revogado). Revogar a sessão revoga as elevações dela (gatilho
 * sessions_revoke_mfa_elevations). A sessão atual nunca é alvo (`id <> $atual` no SQL).
 *
 * Sucessoras (A1): as revogações abaixo exigem `lockManagingAccount` ANTES, na mesma transação. A troca de
 * empresa e a rotação travam a mesma conta (LOCKED_SESSION_ACCOUNT_SQL), então nenhuma sucessora surge entre a
 * trava e o COMMIT, e as já criadas são vistas pelo snapshot destas instruções.
 */

/** Teto da listagem (sessões ativas por conta raramente passam de algumas dezenas). */
export const SESSION_LIST_LIMIT = 100;

export interface ManagedSession {
  id: string;
  current: boolean;
  createdAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  clientLabel: string | null;
  /** A sessão nasceu de login com MFA (nível N3). */
  mfaVerified: boolean;
}

export const LIST_ACCOUNT_SESSIONS_SQL = `SELECT s.id, (s.id = $2::uuid) AS current, s.created_at, s.last_seen_at,
       s.idle_expires_at, s.absolute_expires_at, s.client_label, (s.mfa_verified_at IS NOT NULL) AS mfa_verified
  FROM iam.sessions s
 WHERE s.account_id = $1::uuid
   AND s.principal_type = ANY ($3::text[])
   AND s.revoked_at IS NULL
   AND s.idle_expires_at > now()
   AND s.absolute_expires_at > now()
 ORDER BY (s.id = $2::uuid) DESC, s.last_seen_at DESC, s.id
 LIMIT $4`;

export async function listAccountSessions(
  db: SessionDb,
  input: { accountId: string; currentSessionId: string; principalTypes: readonly PrincipalType[] },
): Promise<ManagedSession[]> {
  const result = await db.query<{
    id: string;
    current: boolean;
    created_at: Date;
    last_seen_at: Date;
    idle_expires_at: Date;
    absolute_expires_at: Date;
    client_label: string | null;
    mfa_verified: boolean;
  }>(LIST_ACCOUNT_SESSIONS_SQL, [input.accountId, input.currentSessionId, [...input.principalTypes], SESSION_LIST_LIMIT]);
  return result.rows.map((row) => ({
    id: row.id,
    current: row.current === true,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    idleExpiresAt: row.idle_expires_at,
    absoluteExpiresAt: row.absolute_expires_at,
    clientLabel: typeof row.client_label === "string" ? row.client_label : null,
    mfaVerified: row.mfa_verified === true,
  }));
}

/**
 * Trava a CONTA (FOR NO KEY UPDATE) no início da transação de revogação: em série com outras revogações da
 * conta, com as mudanças de estrutura do MFA (o cadastro trava a conta primeiro) e com a troca de empresa e a
 * rotação (FOR SHARE). Ordem global: conta → fator → códigos → sessão → elevação. Não conflita com as FKs
 * (KEY SHARE): logins novos seguem, e uma sessão de login concorrente não é sucessora de nenhuma outra.
 */
export const LOCK_MANAGING_ACCOUNT_SQL = `SELECT a.id
  FROM iam.accounts a
 WHERE a.id = $1::uuid AND a.status = 'active'
   FOR NO KEY UPDATE OF a`;

/**
 * Duas instruções (M2): obtém a trava e SÓ DEPOIS lê o fator, com um snapshot novo. Um cadastro de MFA
 * confirmado durante a espera é visto. Decide N4 × senha. `null`: conta inexistente ou inativa.
 */
export async function lockManagingAccount(db: SessionDb, accountId: string): Promise<{ factorActive: boolean } | null> {
  const locked = await db.query<{ id: string }>(LOCK_MANAGING_ACCOUNT_SQL, [accountId]);
  if (locked.rows.length !== 1) return null;
  return { factorActive: await accountHasActiveFactor(db, accountId) };
}

/**
 * Revoga a sessão LÓGICA do alvo: a sessão ativa da mesma `family_id` (A1). O id listado pode já ter sido
 * substituído por troca de empresa ou rotação; a sucessora herda a família, e é ela que está em uso. Sempre
 * restrito à conta e ao produto. Audita `session_revoked` (session_id = sessão de fato revogada).
 * - `found = 0`: não existe, é de outra conta ou de outro produto (404 indistinguível);
 * - `is_current`: o alvo é da família da sessão atual (antecessora dela): nada é revogado;
 * - `revoked = 0`: a família já não tem sessão ativa (idempotente, sem nova auditoria).
 * Horários pelo `clock_timestamp()`: a transação pode ter esperado a conta, e o início dela seria anterior à
 * criação da sucessora.
 */
export const REVOKE_ACCOUNT_SESSION_SQL = `WITH target AS (
    SELECT t.family_id, (t.family_id = c.family_id) AS is_current
      FROM iam.sessions t
      JOIN iam.sessions c ON c.id = $3::uuid AND c.account_id = t.account_id
     WHERE t.id = $1::uuid AND t.account_id = $2::uuid AND t.principal_type = ANY ($4::text[])
  ),
  revoked AS (
    UPDATE iam.sessions AS s
       SET revoked_at = clock_timestamp(), revoked_reason = 'user_revoked'
      FROM target t
     WHERE s.family_id = t.family_id
       AND NOT t.is_current
       AND s.account_id = $2::uuid
       AND s.id <> $3::uuid
       AND s.principal_type = ANY ($4::text[])
       AND s.revoked_at IS NULL
       AND s.idle_expires_at > clock_timestamp()
       AND s.absolute_expires_at > clock_timestamp()
    RETURNING s.id, s.account_id
  ),
  audit AS (
    INSERT INTO iam.auth_events (account_id, event, ip_hash, session_id)
    SELECT r.account_id, 'session_revoked', $5::bytea, r.id FROM revoked r
    RETURNING id
  )
  SELECT (SELECT count(*) FROM target)::int AS found,
         COALESCE((SELECT bool_or(is_current) FROM target), false) AS is_current,
         (SELECT count(*) FROM revoked)::int AS revoked,
         (SELECT count(*) FROM audit)::int AS audit_count`;

export type RevokeAccountSessionOutcome = "revoked" | "already_inactive" | "not_found" | "current_family";

/** Exige `lockManagingAccount` e a sessão atual travada antes, na mesma transação. */
export async function revokeAccountSession(
  db: SessionDb,
  input: { targetSessionId: string; accountId: string; currentSessionId: string; principalTypes: readonly PrincipalType[]; ipHash: Buffer },
): Promise<RevokeAccountSessionOutcome> {
  if (input.targetSessionId === input.currentSessionId) throw new RangeError("revokeAccountSession: a sessão atual não é alvo.");
  const result = await db.query<{ found: number; is_current: boolean; revoked: number; audit_count: number }>(REVOKE_ACCOUNT_SESSION_SQL, [
    input.targetSessionId,
    input.accountId,
    input.currentSessionId,
    [...input.principalTypes],
    input.ipHash,
  ]);
  const row = result.rows[0];
  if (!row || row.revoked !== row.audit_count) throw new Error("revokeAccountSession: auditoria da revogação não gravada.");
  if (row.found === 0) return "not_found";
  if (row.is_current) return "current_family";
  return row.revoked > 0 ? "revoked" : "already_inactive";
}

/**
 * Revoga TODAS as demais sessões ativas da conta no produto, preservando a atual, e audita UM `logout_all`
 * (session_id = sessão atual, que ordenou) quando algo foi revogado. Repetir é inócuo (0, sem auditoria).
 * Exige `lockManagingAccount` antes, na mesma transação: assim o snapshot inclui toda sucessora já criada.
 */
export const REVOKE_OTHER_ACCOUNT_SESSIONS_SQL = `WITH revoked AS (
    UPDATE iam.sessions AS s
       SET revoked_at = clock_timestamp(), revoked_reason = 'user_revoked'
     WHERE s.account_id = $1::uuid
       AND s.id <> $2::uuid
       AND s.principal_type = ANY ($3::text[])
       AND s.revoked_at IS NULL
       AND s.idle_expires_at > clock_timestamp()
       AND s.absolute_expires_at > clock_timestamp()
    RETURNING s.id
  ),
  audit AS (
    INSERT INTO iam.auth_events (account_id, event, ip_hash, session_id)
    SELECT $1::uuid, 'logout_all', $4::bytea, $2::uuid
     WHERE EXISTS (SELECT 1 FROM revoked)
    RETURNING id
  )
  SELECT (SELECT count(*) FROM revoked)::int AS revoked, (SELECT count(*) FROM audit)::int AS audit_count`;

export async function revokeOtherAccountSessions(
  db: SessionDb,
  input: { accountId: string; currentSessionId: string; principalTypes: readonly PrincipalType[]; ipHash: Buffer },
): Promise<number> {
  const result = await db.query<{ revoked: number; audit_count: number }>(REVOKE_OTHER_ACCOUNT_SESSIONS_SQL, [
    input.accountId,
    input.currentSessionId,
    [...input.principalTypes],
    input.ipHash,
  ]);
  const row = result.rows[0];
  if (!row || row.audit_count !== (row.revoked > 0 ? 1 : 0)) throw new Error("revokeOtherAccountSessions: auditoria do lote não gravada.");
  return row.revoked;
}
