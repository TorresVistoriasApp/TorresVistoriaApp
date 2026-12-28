import { HAS_ACTIVE_FACTOR_SQL } from "../mfa/mfa-repository.ts";
import type { SessionDb } from "./session-repository.ts";
import { MS } from "./session-repository.ts";

/**
 * Elevação MFA recente da sessão (P1.5.2.5.3) — acesso a `iam.session_mfa_elevations`.
 *
 * O esquema (P1.5.2.5.2) é a autoridade: a guarda do banco confere sessão ativa da MESMA conta (travada
 * FOR SHARE), fator ativo, `created_at` pelo relógio do banco e prazo de no máximo 15 min; o gatilho de
 * prova confere que o passo TOTP, o código de recuperação ou a prova do login foram gravados NESTA
 * operação (há no máximo 30 s) e o uso único (UNIQUE por passo, código e desafio). Aqui só SQL
 * parametrizado, datas do banco e nenhum segredo: a elevação guarda só identificadores da prova.
 *
 * Validade efetiva de uma elevação (a mesma em todas as consultas abaixo, sempre com `clock_timestamp()`):
 * - não revogada e `expires_at` no futuro;
 * - da sessão E da conta pedidas (nunca outra sessão, nunca outra conta);
 * - sessão não revogada, dentro dos dois prazos, conta `active`;
 * - fator da elevação ainda ATIVO (fator desativado depois não sustenta elevação).
 */

/** Prazo da elevação concedida pela API (o banco aceita no máximo 15 min). */
export const MFA_ELEVATION_TTL_MS = 10 * 60_000;

export type MfaElevationSource = "login" | "totp" | "recovery_code";

/** Prova que origina a elevação: exatamente uma, conforme a fonte (o CHECK do banco repete a regra). */
export type MfaElevationProof =
  | { source: "totp"; factorId: string; totpStep: number }
  | { source: "recovery_code"; factorId: string; recoveryCodeId: string }
  | { source: "login"; factorId: string; loginChallengeId: string; totpStep: number | null; recoveryCodeId: string | null };

export interface InsertMfaElevationInput {
  sessionId: string;
  accountId: string;
  proof: MfaElevationProof;
  ttlMs: number;
}

export interface MfaElevationRecord {
  id: string;
  createdAt: Date;
  expiresAt: Date;
}

export const INSERT_MFA_ELEVATION_SQL = `INSERT INTO iam.session_mfa_elevations AS e
    (session_id, account_id, source, expires_at, factor_id, totp_step, recovery_code_id, login_challenge_id)
  VALUES ($1::uuid, $2::uuid, $3::text, clock_timestamp() + ${MS("$4")}, $5::uuid, $6::bigint, $7::uuid, $8::uuid)
  RETURNING e.id, e.created_at, e.expires_at`;

/**
 * Grava a elevação. A guarda e o gatilho de prova do banco recusam (23514) sessão inativa ou de outra conta,
 * fator inativo e prova ausente, antiga ou diferente; o UNIQUE recusa (23505) prova repetida. O chamador
 * trata esses erros dentro da MESMA transação da prova (rollback de tudo).
 */
export async function insertMfaElevation(db: SessionDb, input: InsertMfaElevationInput): Promise<MfaElevationRecord> {
  const proof = input.proof;
  if (!Number.isSafeInteger(input.ttlMs) || input.ttlMs <= 0 || input.ttlMs > MFA_ELEVATION_TTL_MS) {
    throw new RangeError("insertMfaElevation: prazo inválido.");
  }
  let totpStep: number | null = null;
  let recoveryCodeId: string | null = null;
  let loginChallengeId: string | null = null;
  if (proof.source === "totp") totpStep = proof.totpStep;
  else if (proof.source === "recovery_code") recoveryCodeId = proof.recoveryCodeId;
  else if (proof.source === "login") {
    if ((proof.totpStep === null) === (proof.recoveryCodeId === null)) {
      throw new TypeError("insertMfaElevation: a prova do login exige exatamente um entre passo TOTP e código de recuperação.");
    }
    loginChallengeId = proof.loginChallengeId;
    totpStep = proof.totpStep;
    recoveryCodeId = proof.recoveryCodeId;
  } else {
    throw new TypeError("insertMfaElevation: fonte desconhecida.");
  }
  const result = await db.query<{ id: string; created_at: Date; expires_at: Date }>(INSERT_MFA_ELEVATION_SQL, [
    input.sessionId,
    input.accountId,
    proof.source,
    input.ttlMs,
    proof.factorId,
    totpStep,
    recoveryCodeId,
    loginChallengeId,
  ]);
  const row = result.rows[0];
  if (!row || result.rows.length !== 1) throw new Error("insertMfaElevation: elevação não gravada.");
  return { id: row.id, createdAt: row.created_at, expiresAt: row.expires_at };
}

/** Condição de elevação válida (alias `e` para a elevação, `s` para a sessão, `a` para a conta). */
const VALID_ELEVATION_WHERE = `e.session_id = $1::uuid
   AND e.account_id = $2::uuid
   AND e.revoked_at IS NULL
   AND e.expires_at > clock_timestamp()
   AND s.revoked_at IS NULL
   AND s.idle_expires_at > clock_timestamp()
   AND s.absolute_expires_at > clock_timestamp()
   AND a.status = 'active'
   AND EXISTS (
         SELECT 1 FROM iam.mfa_totp_factors f
          WHERE f.account_id = e.account_id AND f.id = e.factor_id AND f.status = 'active'
       )`;

/**
 * Estado da política N4 para a sessão, só leitura (pré-verificação da requisição): há elevação válida? a
 * conta tem fator ativo? Nenhuma trava: a decisão definitiva é reconferida DENTRO da transação da operação
 * (`LOCK_RECENT_MFA_ELEVATION_SQL`).
 */
export const READ_RECENT_MFA_STATE_SQL = `SELECT
    EXISTS (
      SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = $2::uuid AND f.status = 'active'
    ) AS factor_active,
    (SELECT max(e.expires_at)
       FROM iam.session_mfa_elevations e
       JOIN iam.sessions s ON s.id = e.session_id AND s.account_id = e.account_id
       JOIN iam.accounts a ON a.id = s.account_id
      WHERE ${VALID_ELEVATION_WHERE}) AS elevated_until`;

export interface RecentMfaState {
  factorActive: boolean;
  /** Fim da elevação válida mais longa da sessão; `null` sem elevação válida. */
  elevatedUntil: Date | null;
}

export async function readRecentMfaState(db: SessionDb, input: { sessionId: string; accountId: string }): Promise<RecentMfaState> {
  const result = await db.query<{ factor_active: boolean; elevated_until: Date | null }>(READ_RECENT_MFA_STATE_SQL, [
    input.sessionId,
    input.accountId,
  ]);
  const row = result.rows[0];
  if (!row) throw new Error("readRecentMfaState: consulta sem resultado.");
  return { factorActive: row.factor_active === true, elevatedUntil: row.elevated_until ?? null };
}

/**
 * Reconferência N4 DENTRO da transação da operação sensível (anti-TOCTOU), em DUAS instruções, sempre nesta
 * ordem (M1 da revisão da P1.5.2.5.3):
 *
 * 1. `LOCK_ACTIVE_SESSION_SQL`: a sessão da conta, ativa, FOR SHARE;
 * 2. `LOCK_RECENT_MFA_ELEVATION_SQL`: a elevação válida dela, FOR SHARE.
 *
 * É a ordem de toda revogação: o UPDATE trava a sessão e o gatilho sessions_revoke_mfa_elevations trava as
 * elevações depois. Uma instrução só com `FOR SHARE OF e, s` não serve: a ordem das travas passa a depender
 * da implementação do PostgreSQL e a inversa da revogação leva a deadlock (40P01).
 *
 * Enquanto a transação não termina, revogar a sessão ou a elevação espera (o UPDATE conflita com FOR SHARE).
 * Se a revogação venceu, a linha é relida na versão confirmada e não volta (recusa). Expiração:
 * `clock_timestamp()` no instante da reconferência, não no COMMIT.
 */
export const LOCK_ACTIVE_SESSION_SQL = `SELECT s.id
  FROM iam.sessions s
  JOIN iam.accounts a ON a.id = s.account_id
 WHERE s.id = $1::uuid
   AND s.account_id = $2::uuid
   AND s.revoked_at IS NULL
   AND s.idle_expires_at > clock_timestamp()
   AND s.absolute_expires_at > clock_timestamp()
   AND a.status = 'active'
   FOR SHARE OF s`;

export interface SessionTarget {
  sessionId: string;
  accountId: string;
}

/** Trava a sessão ativa da conta (passo 1). `false`: revogada, expirada, de outra conta ou conta inativa. */
export async function lockActiveSession(db: SessionDb, input: SessionTarget): Promise<boolean> {
  const result = await db.query(LOCK_ACTIVE_SESSION_SQL, [input.sessionId, input.accountId]);
  return result.rows.length === 1;
}

export const LOCK_RECENT_MFA_ELEVATION_SQL = `SELECT e.id, e.expires_at
  FROM iam.session_mfa_elevations e
  JOIN iam.sessions s ON s.id = e.session_id AND s.account_id = e.account_id
  JOIN iam.accounts a ON a.id = s.account_id
 WHERE ${VALID_ELEVATION_WHERE}
 ORDER BY e.expires_at DESC
 LIMIT 1
 FOR SHARE OF e`;

/**
 * Reconfere a MESMA elevação depois de obter a trava, numa instrução própria. O PostgreSQL avalia o filtro da
 * instrução anterior ANTES de esperar e só o refaz se a linha mudou: uma espera que termina sem alteração
 * (ex.: revogação desfeita) deixaria passar uma elevação que venceu durante a espera.
 */
export const RECHECK_LOCKED_MFA_ELEVATION_SQL = `SELECT e.id
  FROM iam.session_mfa_elevations e
  JOIN iam.sessions s ON s.id = e.session_id AND s.account_id = e.account_id
  JOIN iam.accounts a ON a.id = s.account_id
 WHERE e.id = $3::uuid
   AND ${VALID_ELEVATION_WHERE}`;

/** Trava a elevação válida (passo 2). Só depois de `lockActiveSession` na MESMA transação. */
export async function lockElevationOfLockedSession(db: SessionDb, input: SessionTarget): Promise<{ id: string; expiresAt: Date } | null> {
  const result = await db.query<{ id: string; expires_at: Date }>(LOCK_RECENT_MFA_ELEVATION_SQL, [input.sessionId, input.accountId]);
  const row = result.rows[0];
  if (!row) return null;
  const valid = await db.query(RECHECK_LOCKED_MFA_ELEVATION_SQL, [input.sessionId, input.accountId, row.id]);
  return valid.rows.length === 1 ? { id: row.id, expiresAt: row.expires_at } : null;
}

/** Os dois passos, na ordem sessão → elevação. `null`: sem sessão ativa ou sem elevação válida. */
export async function lockRecentMfaElevation(db: SessionDb, input: SessionTarget): Promise<{ id: string; expiresAt: Date } | null> {
  if (!(await lockActiveSession(db, input))) return null;
  return lockElevationOfLockedSession(db, input);
}

/**
 * Fator ativo da conta, numa instrução PRÓPRIA (M2 da revisão da P1.5.2.5.3). Em READ COMMITTED cada instrução
 * tem o próprio snapshot, tirado ANTES de ela esperar uma trava: ler o fator na mesma instrução que espera
 * devolveria o estado anterior à espera. Chame depois de obter a trava.
 */
export async function accountHasActiveFactor(db: SessionDb, accountId: string): Promise<boolean> {
  const result = await db.query<{ has_active: boolean }>(HAS_ACTIVE_FACTOR_SQL, [accountId]);
  const row = result.rows[0];
  if (!row) throw new Error("accountHasActiveFactor: consulta sem resultado.");
  return row.has_active === true;
}
