import { MS } from "../session/session-repository.ts";
import { MFA_CHALLENGE_MAX_ATTEMPTS } from "./mfa-challenge-repository.ts";
import type { MfaQuery } from "./mfa-repository.ts";

/**
 * SQL do primeiro acesso com autorização de bootstrap: autorização (`iam.mfa_bootstrap_authorizations`) e desafio de
 * cadastro (`iam.mfa_challenges`, finalidade `enroll`), com o papel de EXECUÇÃO e só os privilégios que ele já tem.
 *
 * - Código e token do desafio: só o SHA-256 chega ao banco.
 * - A autorização vale só para a conta dela: toda instrução recebe a conta já autenticada pela senha.
 * - Ordem de travas: conta → desafio → autorização → fator → códigos → sessões. O início cria o desafio com a
 *   conta e a autorização já travadas. A emissão e a revogação da autorização nunca travam o desafio.
 * - Regras impostas pelo banco (gatilhos): um desafio válido por autorização, 5 min, 5 tentativas, uso único; consumo
 *   só com o desafio concluído e o alvo ainda elegível e sem MFA ativo.
 */

const AUTHORIZATION_STATE = `b.id, (b.account_id = $2::uuid) AS same_account, (b.consumed_at IS NOT NULL) AS consumed,
       (b.revoked_at IS NOT NULL) AS revoked, (clock_timestamp() >= b.expires_at) AS expired
  FROM iam.mfa_bootstrap_authorizations b
 WHERE b.token_hash = $1`;

/** Estado da autorização deste código para esta conta. `$2` nulo (conta não autenticada) nunca confere. */
export const FIND_BOOTSTRAP_AUTHORIZATION_SQL = `SELECT ${AUTHORIZATION_STATE}`;

/** O mesmo, travada (a conta já está travada). */
export const LOCK_BOOTSTRAP_AUTHORIZATION_SQL = `SELECT ${AUTHORIZATION_STATE} AND b.account_id = $2::uuid
   FOR NO KEY UPDATE`;

/** Quanto falta para vencer o desafio ainda válido desta autorização (o banco não aceita outro até lá). */
export const OPEN_ENROLL_CHALLENGE_SQL = `SELECT GREATEST(1, CEIL(EXTRACT(EPOCH FROM (c.expires_at - clock_timestamp())) * 1000))::bigint AS retry_after_ms
  FROM iam.mfa_challenges c
 WHERE c.bootstrap_id = $1 AND c.account_id = $2 AND c.consumed_at IS NULL AND c.closed_at IS NULL AND c.expires_at >= clock_timestamp()`;

/** Prazo: 5 min, ou o que restar da autorização. O gatilho encerra o desafio anterior já expirado. */
export const ISSUE_ENROLL_CHALLENGE_SQL = `INSERT INTO iam.mfa_challenges AS c (account_id, purpose, token_hash, bootstrap_id, expires_at, ip_hash, user_agent_hash)
SELECT b.account_id, 'enroll', $3::bytea, b.id, LEAST(now() + ${MS("$4")}, b.expires_at), $5::bytea, $6::bytea
  FROM iam.mfa_bootstrap_authorizations b
 WHERE b.id = $1 AND b.account_id = $2
RETURNING c.expires_at`;

const ENROLL_CHALLENGE = `c.id, c.account_id, c.bootstrap_id, c.attempt_count,
       (c.consumed_at IS NULL AND c.closed_at IS NULL AND clock_timestamp() <= c.expires_at AND c.attempt_count < ${MFA_CHALLENGE_MAX_ATTEMPTS}
        AND b.consumed_at IS NULL AND b.revoked_at IS NULL AND clock_timestamp() <= b.expires_at) AS usable
  FROM iam.mfa_challenges c
  JOIN iam.mfa_bootstrap_authorizations b ON b.account_id = c.account_id AND b.id = c.bootstrap_id
 WHERE c.token_hash = $1 AND c.purpose = 'enroll'`;

/** Resolve o token SEM travar (para achar a conta e conferir os limites antes da transação). */
export const FIND_ENROLL_CHALLENGE_SQL = `SELECT ${ENROLL_CHALLENGE}`;

/** Relê e trava o desafio (a conta já está travada). Uma tabela por cláusula: a autorização é travada em seguida. */
export const LOCK_ENROLL_CHALLENGE_SQL = `SELECT ${ENROLL_CHALLENGE}
   FOR NO KEY UPDATE OF c`;

/**
 * Trava a autorização do desafio, só se ainda aberta. Se outra transação a estiver revogando, espera e reavalia a
 * condição: a revogação pela API não trava a conta de forma exclusiva.
 */
export const LOCK_CHALLENGE_BOOTSTRAP_SQL = `SELECT b.id
  FROM iam.mfa_bootstrap_authorizations b
 WHERE b.id = $1 AND b.account_id = $2 AND b.consumed_at IS NULL AND b.revoked_at IS NULL AND clock_timestamp() <= b.expires_at
   FOR NO KEY UPDATE`;

/**
 * Consome a autorização. Quem grava `mfa_bootstrap_consumed` é o banco (gatilho de audit-mfa-bootstrap-consumption).
 * `audited` confere que o gatilho existe e está ligado: num banco sem aquela migration o consumo passaria sem
 * auditoria, e o chamador precisa desfazer a transação.
 */
export const CONSUME_BOOTSTRAP_SQL = `UPDATE iam.mfa_bootstrap_authorizations AS b
   SET consumed_at = now()
 WHERE b.id = $1 AND b.account_id = $2 AND b.consumed_at IS NULL AND b.revoked_at IS NULL
RETURNING EXISTS (
  SELECT 1 FROM pg_catalog.pg_trigger t
   WHERE t.tgrelid = 'iam.mfa_bootstrap_authorizations'::regclass
     AND t.tgname = 'mfa_bootstrap_authorizations_consumption_event' AND t.tgenabled = 'O'
) AS audited`;

export type BootstrapAuthorizationProblem =
  | "code_not_found"
  | "code_of_another_account"
  | "code_consumed"
  | "code_revoked"
  | "code_expired";

/** `problem` nulo: aberta e da própria conta. O motivo é só para o log; a resposta externa é uma só. */
export type BootstrapAuthorizationState = { id: string; problem: null } | { id: null; problem: BootstrapAuthorizationProblem };

export interface EnrollChallengeRecord {
  id: string;
  accountId: string;
  bootstrapId: string;
  attemptCount: number;
  usable: boolean;
}

async function authorizationState(q: MfaQuery, sql: string, tokenHash: Buffer, accountId: string | null): Promise<BootstrapAuthorizationState> {
  const result = await q.query<{ id: string; same_account: boolean | null; consumed: boolean; revoked: boolean; expired: boolean }>(sql, [tokenHash, accountId]);
  const row = result.rows[0];
  const refused = (problem: BootstrapAuthorizationProblem) => ({ id: null, problem });
  if (!row) return refused("code_not_found");
  if (row.same_account !== true) return refused("code_of_another_account");
  // Falha fechada: só o booleano `false` libera.
  if (row.consumed !== false) return refused("code_consumed");
  if (row.revoked !== false) return refused("code_revoked");
  if (row.expired !== false) return refused("code_expired");
  return { id: row.id, problem: null };
}

export const findBootstrapAuthorization = (q: MfaQuery, tokenHash: Buffer, accountId: string | null) =>
  authorizationState(q, FIND_BOOTSTRAP_AUTHORIZATION_SQL, tokenHash, accountId);

export const lockBootstrapAuthorization = (tx: MfaQuery, tokenHash: Buffer, accountId: string) =>
  authorizationState(tx, LOCK_BOOTSTRAP_AUTHORIZATION_SQL, tokenHash, accountId);

/** Milissegundos até o desafio em aberto vencer; `null` se não há nenhum. */
export async function openEnrollChallengeRetryMs(tx: MfaQuery, input: { bootstrapId: string; accountId: string }): Promise<number | null> {
  const result = await tx.query<{ retry_after_ms: string | number }>(OPEN_ENROLL_CHALLENGE_SQL, [input.bootstrapId, input.accountId]);
  return result.rows[0] ? Number(result.rows[0].retry_after_ms) : null;
}

export async function issueEnrollChallenge(
  tx: MfaQuery,
  input: { bootstrapId: string; accountId: string; tokenHash: Buffer; ttlMs: number; ipHash: Buffer; userAgentHash: Buffer | null },
): Promise<{ expiresAt: Date }> {
  const result = await tx.query<{ expires_at: Date }>(ISSUE_ENROLL_CHALLENGE_SQL, [
    input.bootstrapId,
    input.accountId,
    input.tokenHash,
    input.ttlMs,
    input.ipHash,
    input.userAgentHash,
  ]);
  if (result.rows.length !== 1) throw new Error("issueEnrollChallenge: desafio não gravado.");
  return { expiresAt: result.rows[0]!.expires_at };
}

async function enrollChallenge(q: MfaQuery, sql: string, tokenHash: Buffer): Promise<EnrollChallengeRecord | null> {
  const result = await q.query<{ id: string; account_id: string; bootstrap_id: string; attempt_count: number; usable: boolean }>(sql, [tokenHash]);
  const row = result.rows[0];
  if (!row) return null;
  return { id: row.id, accountId: row.account_id, bootstrapId: row.bootstrap_id, attemptCount: Number(row.attempt_count), usable: row.usable === true };
}

export const findEnrollChallenge = (q: MfaQuery, tokenHash: Buffer) => enrollChallenge(q, FIND_ENROLL_CHALLENGE_SQL, tokenHash);

/** Trava o desafio e depois a autorização dele. */
export async function lockEnrollChallenge(tx: MfaQuery, tokenHash: Buffer): Promise<EnrollChallengeRecord | null> {
  const challenge = await enrollChallenge(tx, LOCK_ENROLL_CHALLENGE_SQL, tokenHash);
  if (!challenge?.usable) return challenge;
  const authorization = await tx.query(LOCK_CHALLENGE_BOOTSTRAP_SQL, [challenge.bootstrapId, challenge.accountId]);
  return { ...challenge, usable: authorization.rows.length === 1 };
}

/** `false`: já consumida ou revogada. Sem o gatilho da auditoria, lança (a transação é desfeita). */
export async function consumeBootstrapAuthorization(tx: MfaQuery, input: { bootstrapId: string; accountId: string }): Promise<boolean> {
  const result = await tx.query<{ audited: boolean }>(CONSUME_BOOTSTRAP_SQL, [input.bootstrapId, input.accountId]);
  if (result.rows.length === 0) return false;
  if (result.rows[0]!.audited !== true) {
    throw new Error("consumeBootstrapAuthorization: consumo sem auditoria (migration audit-mfa-bootstrap-consumption ausente).");
  }
  return true;
}
