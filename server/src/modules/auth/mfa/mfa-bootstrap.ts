import type { Secret } from "../../../config/secret.ts";
import { DatabaseQueryError, type Database } from "../../../infra/database/postgres.ts";
import { MS } from "../session/session-repository.ts";
import { generateSessionToken, hashSessionToken, type RandomSource } from "../session/session-token.ts";
import { lockRevocationAccounts } from "./mfa-bootstrap-revocation-repository.ts";

/**
 * Autorização de bootstrap do MFA (P1.5.2.4, M6; decisão D2): emissão e revogação ADMINISTRATIVAS.
 *
 * Para quê: em production, administrador da plataforma e SUPER_ADMIN só entram com MFA (D2/B2); o PRIMEIRO
 * cadastro deles precisa de uma autorização de uso único (a senha sozinha não basta).
 *
 * Quem pode (regra imposta no banco pela migration harden-mfa-bootstrap-authorization, para qualquer papel):
 * - alvo: conta ativa, administrador ativo da plataforma ou SUPER_ADMIN ativo de empresa trial/active, sem
 *   MFA ativo;
 * - emissor identificado: conta ativa, administrador ativo da PLATAFORMA e com fator TOTP ATIVO; nunca a
 *   própria conta. SUPER_ADMIN de empresa não emite (administrar uma empresa não autoriza operação de
 *   plataforma). Emissor NULO = exclusivamente o procedimento emergencial de banco do bootstrap inicial
 *   (ainda não existe administrador com MFA);
 * - revogação: exige o autor (mesma regra do emissor; nunca a conta alvo), gravado em
 *   `revoked_by_account_id` e imutável depois. Sem autor, só para autorização emitida sem emissor
 *   (procedimento emergencial). Regras no banco: harden-mfa-bootstrap-issuer-and-revoker;
 * - origem imutável (add-mfa-bootstrap-origin): `administrator` (com emissor) ou `emergency` (sem), derivada
 *   pelo banco na emissão. Excluir a conta emissora anula o emissor, mas a autorização continua
 *   administrativa e a revogação continua exigindo autor.
 *
 * `db` precisa ser a conexão do papel de MIGRATIONS: a API não tem INSERT nessa tabela (42501) e só revoga com a
 * prova N5 (require-proof-for-bootstrap-revocation), que estas funções não criam: a revogação pela API é
 * mfa-bootstrap-revocation-service.ts. A conferência prévia abaixo só dá o motivo claro; a garantia é o gatilho.
 *
 * O token (256 bits) sai UMA vez, em `Secret`, para entrega fora de banda ao administrador; o banco guarda só
 * o SHA-256. Uso único, prazo de 5 min a 24 h, uma aberta por conta, revogável. A emissão grava
 * `mfa_bootstrap_issued` na mesma instrução; na revogação, quem grava `mfa_bootstrap_revoked` é o banco (gatilho).
 */

export const MFA_BOOTSTRAP_DEFAULT_TTL_MS = 60 * 60_000;
const MIN_TTL_MS = 5 * 60_000;
const MAX_TTL_MS = 24 * 60 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type MfaBootstrapFailure =
  | "invalid_input"
  | "target_not_eligible"
  | "issuer_not_authorized"
  | "already_open"
  | "revoker_not_authorized"
  /** O banco recusou a revogação por outra regra, com autor informado e já conferido (ex.: papel sem a prova N5). */
  | "revocation_refused";

export class MfaBootstrapError extends Error {
  readonly reason: MfaBootstrapFailure;

  constructor(reason: MfaBootstrapFailure) {
    super("Autorização de bootstrap do MFA recusada.");
    this.name = "MfaBootstrapError";
    this.reason = reason;
  }
}

/** Trava o alvo e lê a elegibilidade (mesma regra do gatilho) e se já há autorização aberta. */
export const LOCK_BOOTSTRAP_TARGET_SQL = `SELECT (a.status = 'active') AS active,
       (
         EXISTS (SELECT 1 FROM iam.platform_admins pa WHERE pa.account_id = a.id AND pa.status = 'active')
         OR EXISTS (
           SELECT 1 FROM iam.memberships m JOIN tenancy.tenants t ON t.id = m.tenant_id
            WHERE m.account_id = a.id AND m.status = 'active' AND m.role = 'SUPER_ADMIN' AND t.status IN ('trial', 'active')
         )
       ) AS administrator,
       EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active') AS has_mfa,
       EXISTS (
         SELECT 1 FROM iam.mfa_bootstrap_authorizations b
          WHERE b.account_id = a.id AND b.consumed_at IS NULL AND b.revoked_at IS NULL
       ) AS has_open
  FROM iam.accounts a
 WHERE a.id = $1
   FOR NO KEY UPDATE`;

/** Emissor ou autor da revogação: conta ativa, administrador ativo da plataforma e fator TOTP ativo. */
export const BOOTSTRAP_ISSUER_SQL = `SELECT (a.status = 'active' AND pa.status = 'active'
        AND EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = a.id AND f.status = 'active')) AS authorized
  FROM iam.accounts a
  LEFT JOIN iam.platform_admins pa ON pa.account_id = a.id
 WHERE a.id = $1`;

export const ISSUE_BOOTSTRAP_SQL = `WITH issued AS (
    INSERT INTO iam.mfa_bootstrap_authorizations AS b (account_id, token_hash, issued_by_account_id, expires_at)
    VALUES ($1, $2, $3, now() + ${MS("$4")})
    RETURNING b.account_id, b.expires_at
  ),
  audit AS (
    INSERT INTO iam.auth_events (account_id, event)
    SELECT i.account_id, 'mfa_bootstrap_issued' FROM issued i
    RETURNING id
  )
  SELECT i.expires_at, (SELECT count(*) FROM audit)::int AS audit_count FROM issued i`;

/**
 * Não grava o evento: o gatilho mfa_bootstrap_authorizations_revocation_event grava exatamente um por revogação.
 * O RETURNING de revocation_proof_id é proposital: num banco sem aquela migration (logo, sem o gatilho) a coluna não
 * existe e a instrução falha, em vez de revogar sem auditoria.
 */
export const REVOKE_BOOTSTRAP_SQL = `WITH revoked AS (
    UPDATE iam.mfa_bootstrap_authorizations AS b
       SET revoked_at = now(), revoked_by_account_id = $2
     WHERE b.account_id = $1 AND b.consumed_at IS NULL AND b.revoked_at IS NULL
    RETURNING b.id, b.revocation_proof_id
  )
  SELECT count(*)::int AS revoked FROM revoked`;

export interface IssueMfaBootstrapOptions {
  /** Conexão do papel de MIGRATIONS (nunca a da API). */
  db: Pick<Database, "transaction">;
  /** Conta alvo (administrador sem MFA). */
  accountId: string;
  /** Administrador da plataforma (com MFA ativo) que autoriza; `null` = SÓ o procedimento emergencial do bootstrap inicial. */
  issuedByAccountId?: string | null;
  /** Prazo (5 min a 24 h; padrão 1 h). */
  ttlMs?: number;
  random?: RandomSource;
}

export async function issueMfaBootstrapAuthorization(options: IssueMfaBootstrapOptions): Promise<{ token: Secret<string>; expiresAt: Date }> {
  const ttlMs = options.ttlMs ?? MFA_BOOTSTRAP_DEFAULT_TTL_MS;
  const issuer = options.issuedByAccountId ?? null;
  if (
    typeof options.accountId !== "string" ||
    !UUID.test(options.accountId) ||
    (issuer !== null && (typeof issuer !== "string" || !UUID.test(issuer))) ||
    !Number.isSafeInteger(ttlMs) ||
    ttlMs < MIN_TTL_MS ||
    ttlMs > MAX_TTL_MS
  ) {
    throw new MfaBootstrapError("invalid_input");
  }
  if (issuer !== null && issuer.toLowerCase() === options.accountId.toLowerCase()) throw new MfaBootstrapError("issuer_not_authorized");

  const token = generateSessionToken(options.random);
  try {
    const expiresAt = await options.db.transaction(async (tx) => {
      const target = (await tx.query<{ active: boolean; administrator: boolean; has_mfa: boolean; has_open: boolean }>(LOCK_BOOTSTRAP_TARGET_SQL, [options.accountId]))
        .rows[0];
      if (!target || !target.active || !target.administrator || target.has_mfa) throw new MfaBootstrapError("target_not_eligible");
      if (target.has_open) throw new MfaBootstrapError("already_open");
      if (issuer !== null) {
        const authorized = (await tx.query<{ authorized: boolean }>(BOOTSTRAP_ISSUER_SQL, [issuer])).rows[0]?.authorized === true;
        if (!authorized) throw new MfaBootstrapError("issuer_not_authorized");
      }
      const result = await tx.query<{ expires_at: Date; audit_count: number }>(ISSUE_BOOTSTRAP_SQL, [
        options.accountId,
        hashSessionToken(token.reveal()),
        issuer,
        ttlMs,
      ]);
      const row = result.rows[0];
      if (!row || row.audit_count !== 1) throw new Error("issueMfaBootstrapAuthorization: autorização ou auditoria não gravadas.");
      return row.expires_at;
    });
    return { token, expiresAt };
  } catch (error) {
    // Corrida com outra emissão para a mesma conta: o índice único (uma aberta por conta) recusou.
    if (error instanceof DatabaseQueryError && error.code === "PG_23505") throw new MfaBootstrapError("already_open");
    throw error;
  }
}

/**
 * Revoga a autorização aberta da conta (se houver) e registra quem revogou; o banco grava o evento. Devolve quantas foram
 * revogadas (0 ou 1). `revokedByAccountId` é obrigatório: administrador ativo da plataforma com MFA ativo,
 * nunca a conta alvo. `null` explícito = procedimento emergencial, aceito no banco SÓ para autorização
 * emitida sem emissor.
 */
export async function revokeMfaBootstrapAuthorization(options: {
  db: Pick<Database, "transaction">;
  accountId: string;
  revokedByAccountId: string | null;
}): Promise<number> {
  const revoker = options.revokedByAccountId;
  if (
    typeof options.accountId !== "string" ||
    !UUID.test(options.accountId) ||
    revoker === undefined ||
    (revoker !== null && (typeof revoker !== "string" || !UUID.test(revoker)))
  ) {
    throw new MfaBootstrapError("invalid_input");
  }
  if (revoker !== null && revoker.toLowerCase() === options.accountId.toLowerCase()) throw new MfaBootstrapError("revoker_not_authorized");
  try {
    return await revokeInTransaction(options, revoker);
  } catch (error) {
    // 23514 não diz qual regra recusou. Sem autor, o que falta é ele (autorização emitida por administrador). Com
    // autor, ele já foi conferido nesta transação: o motivo é outro, e não se adivinha qual.
    if (error instanceof DatabaseQueryError && error.code === "PG_23514") {
      throw new MfaBootstrapError(revoker === null ? "revoker_not_authorized" : "revocation_refused");
    }
    throw error;
  }
}

function revokeInTransaction(options: { db: Pick<Database, "transaction">; accountId: string }, revoker: string | null): Promise<number> {
  return options.db.transaction(async (tx) => {
    // Contas antes da autorização: a exclusão de uma delas faz o inverso (deadlock).
    await lockRevocationAccounts(tx, [options.accountId, revoker]);
    if (revoker !== null) {
      const authorized = (await tx.query<{ authorized: boolean }>(BOOTSTRAP_ISSUER_SQL, [revoker])).rows[0]?.authorized === true;
      if (!authorized) throw new MfaBootstrapError("revoker_not_authorized");
    }
    const row = (await tx.query<{ revoked: number }>(REVOKE_BOOTSTRAP_SQL, [options.accountId, revoker])).rows[0];
    if (!row) throw new Error("revokeMfaBootstrapAuthorization: resultado ausente.");
    return row.revoked;
  });
}
