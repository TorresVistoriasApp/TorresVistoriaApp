import type { Database } from "../../../infra/database/postgres.ts";
import type { PrincipalType } from "../products.ts";

/**
 * Acesso a `iam.sessions` (e ao estado da conta em `iam.accounts`).
 *
 * Regras:
 * - Só SQL parametrizado; nenhum dado externo é concatenado.
 * - Todas as datas vêm do `now()` do PostgreSQL (nunca do relógio do Node).
 * - Cada operação é UMA instrução. Onde há mais de uma escrita (rotação),
 *   elas ficam numa CTE que modifica dados, atômica pela semântica do
 *   PostgreSQL: ou tudo é aplicado, ou nada (inferido; a confirmação contra
 *   PostgreSQL real está em sessions.integration.test.ts).
 * - Durações chegam em milissegundos e viram `interval` no banco.
 * - Apresentar um token já rotacionado NÃO revoga nada (P1.3.3B.2): o cookie
 *   vai em toda requisição, e requisições paralelas legítimas podem carregar o
 *   token anterior. Não há escrita nem auditoria por essa apresentação.
 */

export type SessionDb = Pick<Database, "query">;

/** Os MESMOS motivos do CHECK `sessions_revoked_reason_check` (um teste compara com a migration vigente). */
export const SESSION_REVOKED_REASONS = [
  "logout",
  "logout_all",
  "password_changed",
  "password_reset",
  "account_disabled",
  "account_deleted",
  "role_changed",
  "tenant_changed",
  "mfa_elevated",
  "rotated",
  "admin",
  /**
   * Permitido pelo CHECK (migration add-session-family), mas sem gravação
   * automática desde a P1.3.3B.2. Reservado a uma revogação manual/administrativa
   * de família (`revokeSessionFamily`) decidida fora do fluxo de requisição.
   */
  "token_reuse",
  /** MFA da conta alterado (ativado ou desativado): revoga as OUTRAS sessões (D13, P1.5.2.3; CHECK de create-iam-mfa). */
  "mfa_changed",
  /** A própria conta revogou esta sessão a partir de outra (P1.5.2.5.3; CHECK de allow-session-management-events). */
  "user_revoked",
] as const;

export type SessionRevokedReason = (typeof SESSION_REVOKED_REASONS)[number];

export interface SessionRecord {
  id: string;
  accountId: string;
  familyId: string;
  principalType: PrincipalType;
  /** Gravado na sessão. A FK garante vínculo da mesma conta; status do vínculo e da empresa são validados por loadPrincipal. */
  activeTenantId: string | null;
  mfaVerifiedAt: Date | null;
  createdAt: Date;
  lastSeenAt: Date;
  idleExpiresAt: Date;
  absoluteExpiresAt: Date;
  revokedAt: Date | null;
  revokedReason: SessionRevokedReason | null;
}

/** Sessão encontrada pelo hash (inclusive revogada/expirada) e seu estado avaliado no banco. */
export interface SessionLookup extends SessionRecord {
  accountStatus: string;
  idleExpired: boolean;
  absoluteExpired: boolean;
  /** `last_seen_at` mais antigo que o intervalo mínimo de atualização. */
  touchDue: boolean;
}

/** Linha de `iam.sessions` com as colunas de `SESSION_COLUMNS` (reutilizada pela troca de empresa). */
export interface SessionRow {
  id: string;
  account_id: string;
  family_id: string;
  principal_type: PrincipalType;
  active_tenant_id: string | null;
  mfa_verified_at: Date | null;
  created_at: Date;
  last_seen_at: Date;
  idle_expires_at: Date;
  absolute_expires_at: Date;
  revoked_at: Date | null;
  revoked_reason: SessionRevokedReason | null;
  [column: string]: unknown;
}

interface SessionLookupRow extends SessionRow {
  account_status: string;
  idle_expired: boolean;
  absolute_expired: boolean;
  touch_due: boolean;
}

/** Converte milissegundos (parâmetro) em interval no SQL. */
export const MS = (param: string) => `(${param}::double precision * interval '1 millisecond')`;

export const SESSION_COLUMNS = `s.id, s.account_id, s.family_id, s.principal_type, s.active_tenant_id, s.mfa_verified_at,
  s.created_at, s.last_seen_at, s.idle_expires_at, s.absolute_expires_at, s.revoked_at, s.revoked_reason`;

export function toRecord(row: SessionRow): SessionRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    familyId: row.family_id,
    principalType: row.principal_type,
    activeTenantId: row.active_tenant_id,
    mfaVerifiedAt: row.mfa_verified_at,
    createdAt: row.created_at,
    lastSeenAt: row.last_seen_at,
    idleExpiresAt: row.idle_expires_at,
    absoluteExpiresAt: row.absolute_expires_at,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
  };
}

// ---------------------------------------------------------------------------
// Criação
// ---------------------------------------------------------------------------

export const CREATE_SESSION_SQL = `INSERT INTO iam.sessions AS s
    (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at)
  SELECT a.id, $2, $3,
         now() + LEAST(${MS("$4")}, ${MS("$5")}),
         now() + ${MS("$5")}
    FROM iam.accounts a
   WHERE a.id = $1 AND a.status = 'active'
  RETURNING ${SESSION_COLUMNS}`;

export interface CreateSessionInput {
  accountId: string;
  tokenHash: Buffer;
  principalType: PrincipalType;
  idleTimeoutMs: number;
  absoluteTimeoutMs: number;
}

/**
 * Cria a sessão somente se a conta existir e estiver `active` (na mesma
 * instrução). Família nova (DEFAULT), sem empresa ativa e sem MFA.
 * `null` se a conta não existe ou não está ativa.
 */
export async function createSession(db: SessionDb, input: CreateSessionInput): Promise<SessionRecord | null> {
  const result = await db.query<SessionRow>(CREATE_SESSION_SQL, [
    input.accountId,
    input.tokenHash,
    input.principalType,
    input.idleTimeoutMs,
    input.absoluteTimeoutMs,
  ]);
  return result.rows[0] ? toRecord(result.rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Busca
// ---------------------------------------------------------------------------

export const FIND_SESSION_BY_HASH_SQL = `SELECT ${SESSION_COLUMNS},
       a.status AS account_status,
       (s.idle_expires_at <= now()) AS idle_expired,
       (s.absolute_expires_at <= now()) AS absolute_expired,
       (s.last_seen_at <= now() - ${MS("$2")}) AS touch_due
  FROM iam.sessions s
  JOIN iam.accounts a ON a.id = s.account_id
 WHERE s.token_hash = $1`;

/**
 * Busca pelo hash, inclusive sessão revogada ou expirada (somente leitura).
 * Permite ao serviço distinguir o motivo da recusa nos logs, sem efeito no banco.
 */
export async function findSessionByTokenHash(
  db: SessionDb,
  tokenHash: Buffer,
  touchIntervalMs: number,
): Promise<SessionLookup | null> {
  const result = await db.query<SessionLookupRow>(FIND_SESSION_BY_HASH_SQL, [tokenHash, touchIntervalMs]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    ...toRecord(row),
    accountStatus: row.account_status,
    idleExpired: row.idle_expired,
    absoluteExpired: row.absolute_expired,
    touchDue: row.touch_due,
  };
}

export const FIND_ACTIVE_SESSION_SQL = `SELECT ${SESSION_COLUMNS}
  FROM iam.sessions s
  JOIN iam.accounts a ON a.id = s.account_id
 WHERE s.token_hash = $1
   AND s.revoked_at IS NULL
   AND s.idle_expires_at > now()
   AND s.absolute_expires_at > now()
   AND a.status = 'active'`;

/** Somente sessão válida: não revogada, dentro dos dois prazos e com conta `active`. */
export async function findActiveSessionByTokenHash(db: SessionDb, tokenHash: Buffer): Promise<SessionRecord | null> {
  const result = await db.query<SessionRow>(FIND_ACTIVE_SESSION_SQL, [tokenHash]);
  return result.rows[0] ? toRecord(result.rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Atividade e renovação deslizante
// ---------------------------------------------------------------------------

export const TOUCH_SESSION_SQL = `UPDATE iam.sessions AS s
   SET last_seen_at = now(),
       idle_expires_at = LEAST(GREATEST(s.idle_expires_at, now() + ${MS("$2")}), s.absolute_expires_at)
 WHERE s.id = $1
   AND s.revoked_at IS NULL
   AND s.idle_expires_at > now()
   AND s.absolute_expires_at > now()
   AND s.last_seen_at <= now() - ${MS("$3")}
  RETURNING s.last_seen_at, s.idle_expires_at`;

/**
 * Registra atividade e renova a expiração por inatividade numa só instrução
 * (separar as duas abriria espaço para corrida).
 *
 * - Só grava se `last_seen_at` for mais antigo que `touchIntervalMs`.
 * - `LEAST(…, absolute_expires_at)`: nunca ultrapassa a expiração absoluta
 *   (e respeita o CHECK `idle_expires_at <= absolute_expires_at`).
 * - `GREATEST(…)`: o prazo só avança. Duas atualizações concorrentes
 *   serializam no lock da linha; a segunda reavalia o WHERE e não grava.
 *
 * `null` quando nada foi atualizado (fora do intervalo, revogada ou expirada).
 */
export async function touchSession(
  db: SessionDb,
  sessionId: string,
  idleTimeoutMs: number,
  touchIntervalMs: number,
): Promise<{ lastSeenAt: Date; idleExpiresAt: Date } | null> {
  const result = await db.query<{ last_seen_at: Date; idle_expires_at: Date }>(TOUCH_SESSION_SQL, [
    sessionId,
    idleTimeoutMs,
    touchIntervalMs,
  ]);
  const row = result.rows[0];
  return row ? { lastSeenAt: row.last_seen_at, idleExpiresAt: row.idle_expires_at } : null;
}

// ---------------------------------------------------------------------------
// Rotação
// ---------------------------------------------------------------------------

/**
 * Conta da sessão `$1`, ativa e travada FOR SHARE, para a cláusula FROM do UPDATE que substitui a sessão
 * (rotação e troca de empresa; A1 da P1.5.2.5.3).
 *
 * Por que: a FK da sucessora só toma KEY SHARE na conta, que NÃO conflita com a trava do gerenciamento de
 * sessões (FOR NO KEY UPDATE). Sem esta trava, a sucessora criada durante uma revogação escaparia dela.
 * A linha da sessão só chega ao UPDATE pelo join com a conta já travada, então a ordem é conta → sessão:
 * - substituição primeiro: a revogação espera a conta; as instruções seguintes dela já veem a sucessora;
 * - revogação primeiro: a substituição espera a conta e, ao atualizar a sessão, relê `revoked_at` e não
 *   encontra nada (nenhuma sucessora é criada).
 */
export const LOCKED_SESSION_ACCOUNT_SQL = `(
             SELECT acc.id, acc.status
               FROM iam.accounts acc
              WHERE acc.id = (SELECT own.account_id FROM iam.sessions own WHERE own.id = $1)
                AND acc.status = 'active'
                FOR SHARE OF acc
           ) AS a`;

export const ROTATE_SESSION_SQL = `WITH previous AS (
    UPDATE iam.sessions AS s
       SET revoked_at = now(), revoked_reason = 'rotated'
      FROM ${LOCKED_SESSION_ACCOUNT_SQL}
     WHERE s.id = $1
       AND a.id = s.account_id
       AND a.status = 'active'
       AND s.revoked_at IS NULL
       AND s.idle_expires_at > now()
       AND s.absolute_expires_at > now()
    RETURNING s.account_id, s.family_id, s.principal_type, s.active_tenant_id, s.mfa_verified_at,
              s.absolute_expires_at, s.user_agent_hash, s.ip_hash, s.client_label
  )
  INSERT INTO iam.sessions AS s
    (account_id, family_id, token_hash, principal_type, active_tenant_id, mfa_verified_at,
     idle_expires_at, absolute_expires_at, user_agent_hash, ip_hash, client_label)
  SELECT account_id, family_id, $2, principal_type, active_tenant_id, mfa_verified_at,
         LEAST(now() + ${MS("$3")}, absolute_expires_at), absolute_expires_at, user_agent_hash, ip_hash, client_label
    FROM previous
  RETURNING ${SESSION_COLUMNS}`;

/**
 * Revoga a sessão atual (`rotated`) e cria a sucessora com novo token, numa
 * única instrução. A sucessora herda família, principal, empresa, MFA, o rótulo
 * do dispositivo (`client_label`, copiado da sessão anterior no banco, nunca do
 * cliente) e a expiração ABSOLUTA (rotacionar não prolonga a vida da sessão).
 *
 * P1.5.2.5.3: a sucessora NÃO copia a prova do login com MFA (`mfa_challenge_id`,
 * `mfa_factor_id`, `mfa_totp_step`, `mfa_recovery_code_id`: o CHECK do banco aceita
 * os quatro nulos com `mfa_verified_at` preenchido) nem elevações: revogar a anterior
 * revoga as elevações dela (gatilho sessions_revoke_mfa_elevations).
 *
 * Concorrência: duas rotações da mesma sessão disputam o lock da linha; a
 * segunda reavalia `revoked_at IS NULL`, não encontra nada e não insere.
 * Resultado: no máximo uma sucessora. `null` para quem perdeu (ou se a sessão
 * já estava revogada/expirada ou a conta não está ativa).
 */
export async function rotateSession(
  db: SessionDb,
  sessionId: string,
  newTokenHash: Buffer,
  idleTimeoutMs: number,
): Promise<SessionRecord | null> {
  const result = await db.query<SessionRow>(ROTATE_SESSION_SQL, [sessionId, newTokenHash, idleTimeoutMs]);
  return result.rows[0] ? toRecord(result.rows[0]) : null;
}

// ---------------------------------------------------------------------------
// Revogação
// ---------------------------------------------------------------------------

export const REVOKE_SESSION_SQL = `UPDATE iam.sessions AS s
   SET revoked_at = now(), revoked_reason = $2
 WHERE s.id = $1 AND s.revoked_at IS NULL
  RETURNING s.id`;

/** `true` se revogou; `false` se já estava revogada ou não existe. */
export async function revokeSession(db: SessionDb, sessionId: string, reason: SessionRevokedReason): Promise<boolean> {
  const result = await db.query(REVOKE_SESSION_SQL, [sessionId, reason]);
  return result.rows.length === 1;
}

export const REVOKE_ACCOUNT_SESSIONS_SQL = `UPDATE iam.sessions AS s
   SET revoked_at = now(), revoked_reason = $2
 WHERE s.account_id = $1
   AND s.revoked_at IS NULL
   AND ($3::uuid IS NULL OR s.id <> $3::uuid)
  RETURNING s.id`;

/** Revoga todas as sessões ativas da conta (opcionalmente preservando uma). Retorna a quantidade. */
export async function revokeAccountSessions(
  db: SessionDb,
  accountId: string,
  reason: SessionRevokedReason,
  exceptSessionId: string | null = null,
): Promise<number> {
  const result = await db.query(REVOKE_ACCOUNT_SESSIONS_SQL, [accountId, reason, exceptSessionId]);
  return result.rows.length;
}

export const REVOKE_FAMILY_SQL = `UPDATE iam.sessions AS s
   SET revoked_at = now(), revoked_reason = $3
 WHERE s.family_id = $1
   AND s.account_id = $2
   AND s.revoked_at IS NULL
  RETURNING s.id`;

/**
 * Revoga as sessões ativas de UMA família (restrita à conta dona). Retorna a quantidade.
 *
 * Sem consumidor no fluxo de requisição: NÃO é chamada ao apresentar um token
 * rotacionado (P1.3.3B.2). Mantida para respostas manuais/administrativas por
 * linhagem de sessão (ex.: incidente confirmado), que gravam o próprio motivo.
 */
export async function revokeSessionFamily(
  db: SessionDb,
  familyId: string,
  accountId: string,
  reason: SessionRevokedReason,
): Promise<number> {
  const result = await db.query(REVOKE_FAMILY_SQL, [familyId, accountId, reason]);
  return result.rows.length;
}
