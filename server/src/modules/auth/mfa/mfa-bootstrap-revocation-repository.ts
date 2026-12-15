import type { MfaQuery } from "./mfa-repository.ts";

/**
 * Revogação N5 de autorização de bootstrap (P1.5.2.5.6) — acesso ao banco com o papel de EXECUÇÃO.
 *
 * O esquema é a autoridade (create-mfa-operation-proofs e require-proof-for-bootstrap-revocation): a prova só vale
 * com o passo TOTP consumido NESTA transação, a revogação só com a prova e o evento `mfa_bootstrap_revoked` é
 * gravado pelo gatilho. A revogação em si é `REVOKE_BOOTSTRAP_SQL` (mfa-bootstrap.ts); aqui ficam a listagem, as
 * travas, as conferências prévias (que dão o motivo claro) e a gravação da prova.
 *
 * Só SQL parametrizado, datas do banco e nenhuma coluna sensível (nem `token_hash`). O papel de execução não lê
 * emissor, origem nem autor da revogação, então a listagem também não os mostra.
 */

/** Máximo de autorizações na listagem. Há no máximo uma aberta por conta, com prazo de até 24 h. */
export const OPEN_BOOTSTRAP_LIST_LIMIT = 100;

export interface OpenBootstrapAuthorization {
  id: string;
  /** E-mail da conta alvo: é o que identifica de quem é a autorização. */
  accountEmail: string;
  createdAt: Date;
  expiresAt: Date;
}

/** Abertas: nem consumidas, nem revogadas, nem expiradas (relógio do banco). A que vence antes vem primeiro. */
export const LIST_OPEN_BOOTSTRAP_SQL = `SELECT b.id, a.email, b.created_at, b.expires_at
  FROM iam.mfa_bootstrap_authorizations b
  JOIN iam.accounts a ON a.id = b.account_id
 WHERE b.consumed_at IS NULL
   AND b.revoked_at IS NULL
   AND b.expires_at > clock_timestamp()
 ORDER BY b.expires_at, b.id
 LIMIT $1::integer`;

export async function listOpenBootstrapAuthorizations(q: MfaQuery): Promise<{ authorizations: OpenBootstrapAuthorization[]; hasMore: boolean }> {
  const result = await q.query<{ id: string; email: string; created_at: Date; expires_at: Date }>(LIST_OPEN_BOOTSTRAP_SQL, [OPEN_BOOTSTRAP_LIST_LIMIT + 1]);
  return {
    authorizations: result.rows
      .slice(0, OPEN_BOOTSTRAP_LIST_LIMIT)
      .map((row) => ({ id: row.id, accountEmail: row.email, createdAt: row.created_at, expiresAt: row.expires_at })),
    hasMore: result.rows.length > OPEN_BOOTSTRAP_LIST_LIMIT,
  };
}

/** Conta alvo, sem trava: `account_id` é imutável. Serve só para travar as contas antes do resto. */
export const FIND_BOOTSTRAP_TARGET_SQL = `SELECT b.account_id
  FROM iam.mfa_bootstrap_authorizations b
 WHERE b.id = $1::uuid`;

export async function findBootstrapTarget(tx: MfaQuery, authorizationId: string): Promise<string | null> {
  return (await tx.query<{ account_id: string }>(FIND_BOOTSTRAP_TARGET_SQL, [authorizationId])).rows[0]?.account_id ?? null;
}

/**
 * Contas da revogação (alvo e autor), ANTES de qualquer outra trava (B1 da revisão da P1.5.2.5.5).
 *
 * Excluir uma conta trava a conta e depois, em cascata, as linhas dela (autorização, fator, sessão). A revogação
 * fazia o inverso: travava a autorização e só depois, pela FK do evento, a conta alvo (deadlock, 40P01). Com a conta
 * primeiro, quem chega depois espera sem segurar nada do outro.
 *
 * `FOR KEY SHARE` é a mesma trava que as FKs já pedem, só que antes: não conflita com login, cadastro de MFA nem
 * outra revogação, apenas com a exclusão da conta. Em ordem de id, para ser determinística.
 */
export const LOCK_REVOCATION_ACCOUNTS_SQL = `SELECT a.id
  FROM iam.accounts a
 WHERE a.id = ANY ($1::uuid[])
 ORDER BY a.id
   FOR KEY SHARE OF a`;

export async function lockRevocationAccounts(tx: MfaQuery, accountIds: readonly (string | null)[]): Promise<void> {
  await tx.query(LOCK_REVOCATION_ACCOUNTS_SQL, [accountIds.filter((id) => id !== null)]);
}

/**
 * Sessão nascida do login com MFA: a única que sustenta uma prova N5 (a mesma regra de mfa_operation_proofs_guard).
 * Sucessora de rotação ou sessão anterior ao cadastro do MFA não tem o desafio. Só depois de travar a sessão.
 */
export const SESSION_BORN_WITH_MFA_SQL = `SELECT (s.mfa_verified_at IS NOT NULL AND s.mfa_challenge_id IS NOT NULL) AS born_with_mfa
  FROM iam.sessions s
 WHERE s.id = $1::uuid AND s.account_id = $2::uuid`;

export async function sessionBornWithMfa(tx: MfaQuery, input: { sessionId: string; accountId: string }): Promise<boolean> {
  const result = await tx.query<{ born_with_mfa: boolean }>(SESSION_BORN_WITH_MFA_SQL, [input.sessionId, input.accountId]);
  return result.rows[0]?.born_with_mfa === true;
}

export type BootstrapAuthorizationState = "open" | "consumed" | "revoked" | "expired";

/** Trava a autorização e lê o estado já na versão confirmada (quem esperou vê o resultado do outro). */
export const LOCK_BOOTSTRAP_AUTHORIZATION_SQL = `SELECT b.account_id,
       CASE
         WHEN b.consumed_at IS NOT NULL THEN 'consumed'
         WHEN b.revoked_at IS NOT NULL THEN 'revoked'
         WHEN b.expires_at <= clock_timestamp() THEN 'expired'
         ELSE 'open'
       END AS state
  FROM iam.mfa_bootstrap_authorizations b
 WHERE b.id = $1::uuid
   FOR NO KEY UPDATE OF b`;

export async function lockBootstrapAuthorization(
  tx: MfaQuery,
  authorizationId: string,
): Promise<{ accountId: string; state: BootstrapAuthorizationState } | null> {
  const row = (await tx.query<{ account_id: string; state: BootstrapAuthorizationState }>(LOCK_BOOTSTRAP_AUTHORIZATION_SQL, [authorizationId])).rows[0];
  return row ? { accountId: row.account_id, state: row.state } : null;
}

/** `transaction_id` e `created_at` são do banco: a API nem tem o privilégio de informá-los. */
export const INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL = `INSERT INTO iam.mfa_operation_proofs
    (account_id, session_id, factor_id, totp_step, operation, target_id)
  VALUES ($1::uuid, $2::uuid, $3::uuid, $4::bigint, 'mfa_bootstrap_revoke', $5::uuid)
  RETURNING id`;

export async function insertBootstrapRevocationProof(
  tx: MfaQuery,
  input: { accountId: string; sessionId: string; factorId: string; totpStep: number; authorizationId: string },
): Promise<void> {
  const result = await tx.query(INSERT_BOOTSTRAP_REVOCATION_PROOF_SQL, [input.accountId, input.sessionId, input.factorId, input.totpStep, input.authorizationId]);
  if (result.rows.length !== 1) throw new Error("insertBootstrapRevocationProof: prova não gravada.");
}
