import { MS } from "../session/session-repository.ts";
import type { MfaQuery } from "./mfa-repository.ts";

/**
 * Desafio de MFA do LOGIN (P1.5.2.4): SQL de `iam.mfa_challenges` (finalidade `login`) e do contador de
 * tokens que não resolvem (`mfa_ip` em `iam.auth_attempts`). Falhas por conta e bloqueio: mfa-attempts.ts.
 *
 * - O token do desafio é opaco (256 bits); o banco guarda só o SHA-256 (`token_hash`).
 * - Tudo pela conta resolvida no BANCO a partir do hash do token; nada de conta vinda do cliente.
 * - Ordem de travas do login com MFA: desafio → fator → códigos → sessão (a mesma ordem relativa dos
 *   fluxos do MFA: ninguém trava o desafio depois do fator).
 * - Limpeza dos desafios expirados: ADMINISTRATIVA (papel de migrations); o papel de execução não tem
 *   DELETE. Gatilho add-mfa-challenge-retention-guard: só desafio que não vale mais pode sair.
 */

/** Máximo de tentativas por desafio (CHECK `attempt_count BETWEEN 0 AND 5`). */
export const MFA_CHALLENGE_MAX_ATTEMPTS = 5;

/** Emite o desafio e grava `mfa_challenge_issued`, numa instrução (atômico). Prazo ≤ 5 min (CHECK). */
export const ISSUE_LOGIN_CHALLENGE_SQL = `WITH challenge AS (
    INSERT INTO iam.mfa_challenges AS c (account_id, purpose, token_hash, expires_at, ip_hash, user_agent_hash)
    VALUES ($1, 'login', $2, now() + ${MS("$3")}, $4, $5)
    RETURNING c.id, c.account_id, c.expires_at
  ),
  audit AS (
    INSERT INTO iam.auth_events (account_id, event, ip_hash)
    SELECT ch.account_id, 'mfa_challenge_issued', $4::bytea FROM challenge ch
    RETURNING id
  )
  SELECT ch.expires_at, (SELECT count(*) FROM audit)::int AS audit_count FROM challenge ch`;

const CHALLENGE_COLUMNS = `c.id, c.account_id, c.attempt_count,
       (c.consumed_at IS NULL AND c.closed_at IS NULL AND clock_timestamp() <= c.expires_at
        AND c.attempt_count < ${MFA_CHALLENGE_MAX_ATTEMPTS}) AS usable`;

/** Resolve o token SEM travar (para decidir os limites antes da transação). */
export const FIND_LOGIN_CHALLENGE_SQL = `SELECT ${CHALLENGE_COLUMNS}
  FROM iam.mfa_challenges c
 WHERE c.token_hash = $1 AND c.purpose = 'login'`;

/** Trava o desafio (primeira trava da verificação). */
export const LOCK_LOGIN_CHALLENGE_SQL = `SELECT ${CHALLENGE_COLUMNS}
  FROM iam.mfa_challenges c
 WHERE c.token_hash = $1 AND c.purpose = 'login'
   FOR NO KEY UPDATE`;

/** Tentativa errada: +1 sobre o valor ATUAL (o gatilho por coluna recusa qualquer outra coisa). */
export const INCREMENT_CHALLENGE_ATTEMPT_SQL = `UPDATE iam.mfa_challenges AS c
   SET attempt_count = c.attempt_count + 1
 WHERE c.id = $1 AND c.account_id = $2
RETURNING c.attempt_count`;

/** Consumo único (o gatilho recusa consumido, expirado, encerrado ou sem tentativas). */
export const CONSUME_LOGIN_CHALLENGE_SQL = `UPDATE iam.mfa_challenges AS c
   SET consumed_at = now()
 WHERE c.id = $1 AND c.account_id = $2 AND c.consumed_at IS NULL
RETURNING c.id`;

/** Uma tentativa num escopo (upsert atômico na janela fixa, como no login). */
export const COUNT_MFA_ATTEMPT_SQL = `INSERT INTO iam.auth_attempts AS aa (scope, key_hash, window_start, expires_at)
  SELECT $1::text, $2::bytea, w.window_start, w.window_start + ${MS("$3")}
    FROM (SELECT date_bin(${MS("$3")}, now(), timestamptz '2000-01-01 00:00:00+00') AS window_start) AS w
  ON CONFLICT (scope, key_hash, window_start)
  DO UPDATE SET attempt_count = aa.attempt_count + 1, last_attempt_at = now()
  RETURNING aa.attempt_count, GREATEST(0, CEIL(EXTRACT(EPOCH FROM (aa.expires_at - now())) * 1000))::bigint AS retry_after_ms`;

/**
 * ADMINISTRATIVA (retenção): exclui desafios expirados há mais que a retenção. Todo desafio expira em até
 * 5 min, então isso só alcança desafios que não valem mais; o gatilho de retenção confere de novo.
 * P1.5.2.5.2: desafio que é prova de uma sessão (iam.sessions.mfa_challenge_id) ou de uma elevação de login
 * fica: as FKs da prova são verificadas no COMMIT, e excluí-lo derrubaria o lote inteiro (23503).
 */
export const DELETE_EXPIRED_CHALLENGES_SQL = `DELETE FROM iam.mfa_challenges AS c
 WHERE c.id IN (
         SELECT x.id FROM iam.mfa_challenges x
          WHERE x.expires_at < clock_timestamp() - ${MS("$1")}
            AND NOT EXISTS (SELECT 1 FROM iam.sessions s WHERE s.mfa_challenge_id = x.id)
            AND NOT EXISTS (SELECT 1 FROM iam.session_mfa_elevations e WHERE e.login_challenge_id = x.id)
          ORDER BY x.expires_at
          LIMIT $2
            FOR UPDATE SKIP LOCKED
       )
   AND c.expires_at < clock_timestamp() - ${MS("$1")}
RETURNING c.id`;

export interface LoginChallengeRecord {
  id: string;
  accountId: string;
  attemptCount: number;
  usable: boolean;
}

interface ChallengeRow {
  [column: string]: unknown;
  id: string;
  account_id: string;
  attempt_count: number;
  usable: boolean;
}

const toChallenge = (row: ChallengeRow): LoginChallengeRecord => ({
  id: row.id,
  accountId: row.account_id,
  attemptCount: Number(row.attempt_count),
  usable: row.usable === true,
});

export async function issueLoginChallenge(
  q: MfaQuery,
  input: { accountId: string; tokenHash: Buffer; ttlMs: number; ipHash: Buffer; userAgentHash: Buffer | null },
): Promise<{ expiresAt: Date }> {
  const result = await q.query<{ expires_at: Date; audit_count: number }>(ISSUE_LOGIN_CHALLENGE_SQL, [
    input.accountId,
    input.tokenHash,
    input.ttlMs,
    input.ipHash,
    input.userAgentHash,
  ]);
  const row = result.rows[0];
  if (!row || result.rows.length !== 1 || row.audit_count !== 1) throw new Error("issueLoginChallenge: desafio ou auditoria não gravados.");
  return { expiresAt: row.expires_at };
}

export async function findLoginChallenge(q: MfaQuery, tokenHash: Buffer): Promise<LoginChallengeRecord | null> {
  const result = await q.query<ChallengeRow>(FIND_LOGIN_CHALLENGE_SQL, [tokenHash]);
  return result.rows[0] ? toChallenge(result.rows[0]) : null;
}

export async function lockLoginChallenge(tx: MfaQuery, tokenHash: Buffer): Promise<LoginChallengeRecord | null> {
  const result = await tx.query<ChallengeRow>(LOCK_LOGIN_CHALLENGE_SQL, [tokenHash]);
  return result.rows[0] ? toChallenge(result.rows[0]) : null;
}

export async function incrementChallengeAttempt(tx: MfaQuery, challenge: LoginChallengeRecord): Promise<number> {
  const result = await tx.query<{ attempt_count: number }>(INCREMENT_CHALLENGE_ATTEMPT_SQL, [challenge.id, challenge.accountId]);
  if (!result.rows[0]) throw new Error("incrementChallengeAttempt: desafio não atualizado.");
  return Number(result.rows[0].attempt_count);
}

export async function consumeLoginChallenge(tx: MfaQuery, challenge: LoginChallengeRecord): Promise<boolean> {
  const result = await tx.query(CONSUME_LOGIN_CHALLENGE_SQL, [challenge.id, challenge.accountId]);
  return result.rows.length === 1;
}

export async function countMfaAttempt(
  q: MfaQuery,
  input: { scope: "mfa_account" | "mfa_ip"; keyHash: Buffer; windowMs: number },
): Promise<{ attemptCount: number; retryAfterMs: number }> {
  if (input.scope !== "mfa_account" && input.scope !== "mfa_ip") throw new RangeError("Escopo de tentativa inválido.");
  const result = await q.query<{ attempt_count: number; retry_after_ms: string | number }>(COUNT_MFA_ATTEMPT_SQL, [
    input.scope,
    input.keyHash,
    input.windowMs,
  ]);
  const row = result.rows[0];
  if (!row) throw new Error("countMfaAttempt: contagem não gravada.");
  return { attemptCount: Number(row.attempt_count), retryAfterMs: Number(row.retry_after_ms) };
}

export async function deleteExpiredChallenges(tx: MfaQuery, input: { retentionMs: number; limit: number }): Promise<number> {
  const result = await tx.query(DELETE_EXPIRED_CHALLENGES_SQL, [input.retentionMs, input.limit]);
  return result.rows.length;
}
