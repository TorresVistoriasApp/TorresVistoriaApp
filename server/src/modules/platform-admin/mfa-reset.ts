import type { Secret } from "../../config/secret.ts";
import type { Database, DatabaseTransaction } from "../../infra/database/postgres.ts";
import { issueMfaBootstrapAuthorization, revokeMfaBootstrapAuthorization } from "../auth/mfa/mfa-bootstrap.ts";
import { revokeAccountSessions } from "../auth/session/session-repository.ts";
import type { RandomSource } from "../auth/session/session-token.ts";
import { AdminRefusedError } from "./admin-errors.ts";

/**
 * Recuperação administrativa do MFA (docs/backend-mfa.md, "Recuperação administrativa do MFA"). Só o papel dono, pelos
 * comandos remotos: a API não tem rota nem privilégio para isso.
 *
 * Ordem de travas, compatível com a do login, do primeiro acesso e da revogação N5: contas (por id) → desafios do alvo →
 * fator do emissor (prova) → autorização do alvo → fator do alvo → códigos → sessões. Na emergência, a tabela de fatores é
 * travada depois dos desafios: nenhum administrador ativa o MFA entre a conferência e o COMMIT.
 */

const ADMINISTRATOR = `a.status = 'active' AND (
         EXISTS (SELECT 1 FROM iam.platform_admins pa WHERE pa.account_id = a.id AND pa.status = 'active')
         OR EXISTS (
           SELECT 1 FROM iam.memberships m JOIN tenancy.tenants t ON t.id = m.tenant_id
            WHERE m.account_id = a.id AND m.status = 'active' AND m.role = 'SUPER_ADMIN' AND t.status IN ('trial', 'active')
         )
       )`;

/** $1 e-mail. Administrador ativo com MFA ativo: os únicos que podem ser recuperados. */
export const RESET_TARGET_SQL = `SELECT a.id::text AS id, (${ADMINISTRATOR}) AS administrator,
       EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active') AS has_mfa
  FROM iam.accounts a
 WHERE a.email = $1`;

/** $1 conta alvo. Outro administrador da plataforma com MFA ativo: a emergência não se aplica. */
export const OTHER_ADMIN_WITH_MFA_SQL = `SELECT EXISTS (
         SELECT 1 FROM iam.platform_admins pa
           JOIN iam.accounts a ON a.id = pa.account_id
           JOIN iam.mfa_totp_factors f ON f.account_id = pa.account_id
          WHERE pa.account_id <> $1::uuid AND pa.status = 'active' AND a.status = 'active' AND f.status = 'active'
       ) AS exists`;

export const LOCK_OPERATION_ACCOUNTS_SQL = `SELECT a.id
  FROM iam.accounts a
 WHERE a.id = ANY ($1::uuid[])
 ORDER BY a.id
   FOR NO KEY UPDATE`;

export const LOCK_OPEN_CHALLENGES_SQL = `SELECT c.id
  FROM iam.mfa_challenges c
 WHERE c.account_id = $1 AND c.consumed_at IS NULL AND c.closed_at IS NULL
 ORDER BY c.id
   FOR NO KEY UPDATE`;

/** Inclusive os ainda válidos: o gatilho só aceita com a recuperação registrada nesta transação. */
export const CLOSE_OPEN_CHALLENGES_SQL = `UPDATE iam.mfa_challenges AS c
   SET closed_at = clock_timestamp()
 WHERE c.account_id = $1 AND c.consumed_at IS NULL AND c.closed_at IS NULL
RETURNING c.id`;

/** Ativo e pendente. O banco grava mfa_disabled para o ativo. */
export const DISABLE_ACCOUNT_FACTORS_SQL = `UPDATE iam.mfa_totp_factors AS f
   SET status = 'disabled'
 WHERE f.account_id = $1 AND f.status IN ('active', 'pending')
RETURNING (f.confirmed_at IS NOT NULL) AS was_active`;

export const REVOKE_RECOVERY_CODES_SQL = `UPDATE iam.mfa_recovery_codes AS c
   SET revoked_at = now()
 WHERE c.account_id = $1 AND c.used_at IS NULL AND c.revoked_at IS NULL
RETURNING c.id`;

export interface MfaResetResult {
  readonly token: Secret<string>;
  readonly expiresAt: Date;
  readonly codesRevoked: number;
  readonly sessionsRevoked: number;
}

/** Efeitos da recuperação, dentro da transação do chamador, depois da prova do emissor e do registro na trilha. */
export async function resetAccountMfa(
  tx: DatabaseTransaction,
  input: { accountId: string; issuedByAccountId: string | null; ttlMs: number; random?: RandomSource | undefined },
): Promise<MfaResetResult> {
  const { accountId, issuedByAccountId } = input;
  const db: Pick<Database, "transaction"> = { transaction: (work) => work(tx) };

  await tx.query(CLOSE_OPEN_CHALLENGES_SQL, [accountId]);
  await revokeMfaBootstrapAuthorization({ db, accountId, revokedByAccountId: issuedByAccountId });
  const factors = await tx.query<{ was_active: boolean }>(DISABLE_ACCOUNT_FACTORS_SQL, [accountId]);
  if (factors.rows.filter((row) => row.was_active === true).length !== 1) {
    throw new AdminRefusedError("a conta deixou de ter MFA ativo durante a operação. Nenhuma alteração foi feita.", "target_not_eligible");
  }
  const codes = await tx.query(REVOKE_RECOVERY_CODES_SQL, [accountId]);
  const sessionsRevoked = await revokeAccountSessions(tx, accountId, "mfa_changed");
  const issued = await issueMfaBootstrapAuthorization({ db, accountId, issuedByAccountId, ttlMs: input.ttlMs, ...(input.random ? { random: input.random } : {}) });
  return { ...issued, codesRevoked: codes.rows.length, sessionsRevoked };
}
