import type { DatabaseTransaction } from "../../../infra/database/postgres.ts";
import { MS, revokeAccountSessions } from "../session/session-repository.ts";
import type { SealedTotpSecret } from "./totp-secret-box.ts";

/**
 * Acesso ao banco do MFA (P1.5.2.3). Estrutura e regras do banco: migration create-iam-mfa (P1.5.2.2).
 *
 * Regras:
 * - Só SQL parametrizado. TODA instrução filtra pela conta do sujeito (`account_id = $1`), inclusive as
 *   que já recebem o id do fator: o id de um fator nunca vem do cliente, e mesmo assim não basta sozinho.
 * - As travas de linha seguem a ORDEM GLOBAL do MFA: conta (`FOR NO KEY UPDATE`, só nos fluxos que mudam
 *   a estrutura) → fator (`FOR NO KEY UPDATE`) → códigos de recuperação → sessões e auditoria. Nenhuma
 *   instrução daqui trava um fator depois de tocar em códigos. Ver docs/backend-mfa.md.
 * - Datas: as do banco. Os gatilhos carimbam confirmação, uso, desativação, consumo e revogação com
 *   `clock_timestamp()`; o valor enviado nos UPDATEs só sinaliza a transição.
 * - Privilégios: só os concedidos ao papel de execução (create-iam-mfa + grant-runtime-mfa-factor-id).
 *   `FOR NO KEY UPDATE` exige UPDATE em alguma coluna da tabela travada, e o papel tem.
 * - Recifragem (rotação de chave) e limpeza de cadastros abandonados (retenção, M7): funções
 *   ADMINISTRATIVAS, só com a conexão do papel de migrations. O papel de execução não tem UPDATE nas
 *   colunas do segredo nem DELETE (42501).
 * - Desativação de fator ativo: não existe aqui. Pela decisão da P1.5.2.3, nenhuma conta retira o próprio
 *   MFA; a desativação virá com a recuperação administrativa (P1.5.2.7), com autorização própria.
 *
 * Nenhuma função loga nem devolve segredo em claro; os registros de fator carregam o segredo CIFRADO só
 * para o serviço decifrar em memória.
 */

/** Executor de consultas: a transação (`tx`) ou o pool (`db`), conforme a operação. */
export type MfaQuery = Pick<DatabaseTransaction, "query">;

export type MfaFactorStatus = "pending" | "active" | "disabled";

export interface MfaAccountFacts {
  accountId: string;
  email: string;
  status: string;
}

/** Cadastros abandonados (desativados sem confirmação) recentes da conta. */
export interface RecentAbandonedEnrollments {
  abandoned: number;
  /** Até o mais antigo da janela sair dela (0 se não há nenhum). */
  retryAfterMs: number;
}

export interface MfaFactorRecord {
  id: string;
  accountId: string;
  status: MfaFactorStatus;
  /** Segredo CIFRADO (nunca sai do serviço). */
  sealed: SealedTotpSecret;
  createdAt: Date;
  pendingExpiresAt: Date;
  confirmedAt: Date | null;
  lastUsedStep: number | null;
}

/** Fatores que não estão ativos (para escolher o motivo da recusa quando não há fator ativo). */
export interface MfaInactiveFactors {
  hasPending: boolean;
  pendingExpired: boolean;
  hasDisabled: boolean;
}

export interface MfaStatusRow {
  status: "pending" | "active";
  createdAt: Date;
  confirmedAt: Date | null;
  pendingExpiresAt: Date;
  pendingExpired: boolean;
  /** Só para o fator ativo. */
  recoveryCodesRemaining: number | null;
}

export type MfaAuditEvent =
  | "mfa_enrollment_started"
  | "mfa_enrolled"
  | "mfa_verified"
  | "mfa_failed"
  | "mfa_disabled"
  | "mfa_recovery_used"
  /** P1.5.2.4: bloqueio progressivo acionado no login com MFA (alerta). */
  | "mfa_lockout"
  /** P1.5.2.5.3: elevação MFA recente concedida à sessão (login com MFA ou elevação posterior). */
  | "mfa_elevated";

export interface MfaAttemptCount {
  scope: "mfa_account" | "mfa_ip";
  attemptCount: number;
  retryAfterMs: number;
}

/** Estado dos limites do MFA (só leitura): bloqueio progressivo da conta e falhas do IP na janela atual. */
export interface MfaAttemptState {
  /** Janelas da conta, nas últimas `horizonMs`, com `attempt_count >= accountMax` falhas. */
  exceededWindows: number;
  /** Última falha numa dessas janelas (início do bloqueio). */
  lastExceededAtMs: number | null;
  /** Falhas do IP na janela atual (0 sem chave de IP). */
  ipFailures: number;
  /** Até o fim da janela atual. */
  windowRetryAfterMs: number;
  /** Relógio do banco. */
  nowMs: number;
}

export interface RecoveryCodeLookup {
  keyVersion: number;
  /** HMAC-SHA-256 do código digitado com a chave desta versão. */
  hash: Buffer;
}

/** `consumed` traz o id do código consumido (P1.5.2.5.2: a prova é gravada na sessão do login). */
export type RecoveryCodeConsumption = { status: "consumed"; codeId: string } | { status: "already_used" } | { status: "not_found" };

export interface FactorToReencrypt {
  id: string;
  accountId: string;
  sealed: SealedTotpSecret;
}

export interface MfaRepository {
  /** Trava a conta (`FOR NO KEY UPDATE`) e lê status e e-mail. `null` se não existe. */
  lockAccount(tx: MfaQuery, accountId: string): Promise<MfaAccountFacts | null>;
  /** Trava o fator da conta no status pedido (`FOR NO KEY UPDATE`). No máximo um por status. */
  lockFactor(tx: MfaQuery, accountId: string, status: "pending" | "active"): Promise<MfaFactorRecord | null>;
  describeInactiveFactors(q: MfaQuery, accountId: string): Promise<MfaInactiveFactors>;
  hasActiveFactor(q: MfaQuery, accountId: string): Promise<boolean>;
  /** Relógio do banco (`clock_timestamp()`), em ms desde a época. Fonte única de tempo do TOTP. */
  databaseNowMs(q: MfaQuery): Promise<number>;
  disablePendingFactors(tx: MfaQuery, accountId: string): Promise<number>;
  /** Cadastros abandonados da conta criados dentro da janela (limite de recomeços, M7). */
  countRecentAbandonedEnrollments(q: MfaQuery, input: { accountId: string; windowMs: number }): Promise<RecentAbandonedEnrollments>;
  insertPendingFactor(
    tx: MfaQuery,
    input: { factorId: string; accountId: string; sealed: SealedTotpSecret },
  ): Promise<{ createdAt: Date; pendingExpiresAt: Date }>;
  activateFactor(tx: MfaQuery, input: { factorId: string; accountId: string; step: number }): Promise<{ confirmedAt: Date } | null>;
  /** Grava o passo aceito SÓ se ele avançar (`last_used_step < $passo`). `false` = não avançou. */
  recordTotpStep(tx: MfaQuery, input: { factorId: string; accountId: string; step: number }): Promise<boolean>;
  insertRecoveryCodes(
    tx: MfaQuery,
    input: { accountId: string; factorId: string; keyVersion: number; hashes: readonly Buffer[] },
  ): Promise<number>;
  /** Consome UM código utilizável que confira com algum dos candidatos (uma instrução, atômica). */
  consumeRecoveryCode(
    tx: MfaQuery,
    input: { accountId: string; factorId: string; lookups: readonly RecoveryCodeLookup[] },
  ): Promise<RecoveryCodeConsumption>;
  countUsableRecoveryCodes(q: MfaQuery, input: { accountId: string; factorId: string }): Promise<number>;
  /** D13: revoga as OUTRAS sessões ativas da conta (`mfa_changed`); `null` = todas (primeiro acesso, sem sessão). */
  revokeOtherSessions(tx: MfaQuery, input: { accountId: string; exceptSessionId: string | null }): Promise<number>;
  recordEvent(
    q: MfaQuery,
    input: { accountId: string; event: MfaAuditEvent; ipHash: Buffer | null; sessionId: string | null },
  ): Promise<void>;
  /**
   * Conta UMA FALHA de prova (código inválido ou reutilizado) por conta e, se houver chave, por IP, na janela
   * atual (upsert atômico). P1.5.2.4: chamado só depois da prova falhar, na MESMA transação que trava o fator.
   * Prova válida nunca conta.
   */
  recordAttemptFailure(q: MfaQuery, input: { accountKey: Buffer; ipKey: Buffer | null; windowMs: number }): Promise<MfaAttemptCount[]>;
  /** Estado dos limites, só leitura (nada é contado). */
  readAttemptState(
    q: MfaQuery,
    input: { accountKey: Buffer; ipKey: Buffer | null; accountMax: number; horizonMs: number; windowMs: number },
  ): Promise<MfaAttemptState>;
  getStatus(q: MfaQuery, accountId: string): Promise<MfaStatusRow[]>;
  // --- Administrativas (papel de migrations): rotação da chave de criptografia ---
  lockFactorsToReencrypt(
    tx: MfaQuery,
    input: { activeVersion: number; excludeIds: readonly string[]; limit: number },
  ): Promise<FactorToReencrypt[]>;
  updateFactorSecret(
    tx: MfaQuery,
    input: { factorId: string; accountId: string; previousKeyVersion: number; sealed: SealedTotpSecret },
  ): Promise<boolean>;
  countFactorsByKeyVersion(q: MfaQuery): Promise<Array<{ keyVersion: number; factors: number }>>;
  countUsableRecoveryCodesByKeyVersion(q: MfaQuery): Promise<Array<{ keyVersion: number; codes: number }>>;
  // --- Administrativas (papel de migrations): retenção dos cadastros abandonados (M7) ---
  /** Pendentes criados antes da retenção (expirados há muito): encerrados, viram abandonados. Até `limit`. */
  retireStalePendingFactors(tx: MfaQuery, input: { retentionMs: number; limit: number }): Promise<number>;
  /** Abandonados (desativados, nunca confirmados) criados antes da retenção: excluídos. Até `limit`. */
  deleteAbandonedFactors(tx: MfaQuery, input: { retentionMs: number; limit: number }): Promise<number>;
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

/**
 * Trava a linha da conta: serializa as mudanças de ESTRUTURA do MFA da conta (iniciar e confirmar o
 * cadastro). `FOR NO KEY UPDATE`: não conflita com as FKs de sessões e fatores (KEY SHARE).
 */
export const LOCK_MFA_ACCOUNT_SQL = `SELECT a.id, a.email, a.status
  FROM iam.accounts a
 WHERE a.id = $1
   FOR NO KEY UPDATE`;

const FACTOR_COLUMNS = `f.id, f.account_id, f.status, f.secret_ciphertext, f.secret_nonce, f.key_version,
       f.created_at, f.pending_expires_at, f.confirmed_at, f.last_used_step`;

/** Trava o fator (no máximo um ativo e um pendente por conta: índices únicos parciais). */
export const LOCK_MFA_FACTOR_SQL = `SELECT ${FACTOR_COLUMNS}
  FROM iam.mfa_totp_factors f
 WHERE f.account_id = $1 AND f.status = $2
   FOR NO KEY UPDATE`;

export const DESCRIBE_INACTIVE_FACTORS_SQL = `SELECT COALESCE(bool_or(f.status = 'pending'), false) AS has_pending,
       COALESCE(bool_or(f.status = 'pending' AND clock_timestamp() > f.pending_expires_at), false) AS pending_expired,
       COALESCE(bool_or(f.status = 'disabled'), false) AS has_disabled
  FROM iam.mfa_totp_factors f
 WHERE f.account_id = $1`;

export const HAS_ACTIVE_FACTOR_SQL = `SELECT EXISTS (
         SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = $1 AND f.status = 'active'
       ) AS has_active`;

export const DATABASE_NOW_SQL = `SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS now_ms`;

/** Cadastro pendente anterior (expirado ou não) é encerrado antes de um novo (libera a vaga do índice). */
export const DISABLE_PENDING_FACTORS_SQL = `UPDATE iam.mfa_totp_factors AS f
   SET status = 'disabled'
 WHERE f.account_id = $1 AND f.status = 'pending'
RETURNING f.id`;

/**
 * Limite de recomeços (M7): cadastros abandonados da conta criados dentro da janela, e quanto falta para o
 * mais antigo deles sair dela. Só leitura (a conta já está travada pelo fluxo de cadastro).
 */
export const COUNT_RECENT_ABANDONED_ENROLLMENTS_SQL = `SELECT count(*)::int AS abandoned,
       GREATEST(0, CEIL(EXTRACT(EPOCH FROM (min(f.created_at) + ${MS("$2")} - clock_timestamp())) * 1000))::bigint AS retry_after_ms
  FROM iam.mfa_totp_factors f
 WHERE f.account_id = $1 AND f.status = 'disabled' AND f.confirmed_at IS NULL
   AND f.created_at > clock_timestamp() - ${MS("$2")}`;

/** O id vem da API (UUID v4): o AAD do segredo cifrado inclui o fator (grant-runtime-mfa-factor-id). */
export const INSERT_PENDING_FACTOR_SQL = `INSERT INTO iam.mfa_totp_factors AS f (id, account_id, secret_ciphertext, secret_nonce, key_version)
VALUES ($1, $2, $3, $4, $5)
RETURNING f.created_at, f.pending_expires_at`;

/** pending → active com o passo confirmado. O gatilho recusa cadastro expirado e carimba confirmed_at/last_used_at. */
export const ACTIVATE_FACTOR_SQL = `UPDATE iam.mfa_totp_factors AS f
   SET status = 'active', last_used_step = $3::bigint
 WHERE f.id = $1 AND f.account_id = $2 AND f.status = 'pending'
RETURNING f.confirmed_at`;

/** Bloqueio de reuso: só grava passo MAIOR que o último (o gatilho por coluna também recusa o mesmo passo). */
export const RECORD_TOTP_STEP_SQL = `UPDATE iam.mfa_totp_factors AS f
   SET last_used_step = $3::bigint
 WHERE f.id = $1 AND f.account_id = $2 AND f.status = 'active' AND f.last_used_step < $3::bigint
RETURNING f.last_used_step`;

/** Lote de códigos (só os HMAC), numa instrução. O gatilho exige o fator ATIVO da mesma conta. */
export const INSERT_RECOVERY_CODES_SQL = `INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version)
SELECT $1::uuid, $2::uuid, h.code_hash, $4::smallint
  FROM unnest($3::bytea[]) AS h (code_hash)
RETURNING id`;

/**
 * Consumo ATÔMICO: uma instrução marca um código utilizável cujo (versão, HMAC) confira com algum
 * candidato. Duas tentativas simultâneas com o mesmo código disputam a linha: a segunda reavalia
 * `used_at IS NULL` depois da trava e não encontra nada.
 */
export const CONSUME_RECOVERY_CODE_SQL = `UPDATE iam.mfa_recovery_codes AS c
   SET used_at = now()
  FROM unnest($3::smallint[], $4::bytea[]) AS h (key_version, code_hash)
 WHERE c.account_id = $1 AND c.factor_id = $2
   AND c.key_version = h.key_version AND c.code_hash = h.code_hash
   AND c.used_at IS NULL AND c.revoked_at IS NULL
RETURNING c.id`;

/** Só quando nada foi consumido: distingue "já usado" de "não existe" (para o log; a resposta é a mesma). */
export const FIND_RECOVERY_CODE_STATE_SQL = `SELECT (c.used_at IS NOT NULL) AS used
  FROM iam.mfa_recovery_codes c
  JOIN unnest($3::smallint[], $4::bytea[]) AS h (key_version, code_hash)
    ON c.key_version = h.key_version AND c.code_hash = h.code_hash
 WHERE c.account_id = $1 AND c.factor_id = $2`;

export const COUNT_USABLE_RECOVERY_CODES_SQL = `SELECT count(*)::int AS remaining
  FROM iam.mfa_recovery_codes c
 WHERE c.account_id = $1 AND c.factor_id = $2 AND c.used_at IS NULL AND c.revoked_at IS NULL`;

export const RECORD_MFA_EVENT_SQL = `INSERT INTO iam.auth_events (account_id, event, ip_hash, session_id)
VALUES ($1, $2, $3, $4)`;

/**
 * Mesmo desenho do limite do login (login-repository.ts): janela fixa `date_bin`, upsert atômico por linha.
 * P1.5.2.4: conta FALHAS (chamado só depois de uma prova inválida); `$2` nulo = só a conta.
 */
export const COUNT_MFA_ATTEMPTS_SQL = `INSERT INTO iam.auth_attempts AS aa (scope, key_hash, window_start, expires_at)
  SELECT v.scope, v.key_hash, w.window_start, w.window_start + ${MS("$3")}
    FROM (VALUES ('mfa_account'::text, $1::bytea), ('mfa_ip'::text, $2::bytea)) AS v (scope, key_hash)
   CROSS JOIN (SELECT date_bin(${MS("$3")}, now(), timestamptz '2000-01-01 00:00:00+00') AS window_start) AS w
   WHERE v.key_hash IS NOT NULL
  ON CONFLICT (scope, key_hash, window_start)
  DO UPDATE SET attempt_count = aa.attempt_count + 1, last_attempt_at = now()
  RETURNING aa.scope, aa.attempt_count,
            GREATEST(0, CEIL(EXTRACT(EPOCH FROM (aa.expires_at - now())) * 1000))::bigint AS retry_after_ms`;

/**
 * Estado dos limites (só leitura). Janela excedida = `attempt_count >= $3` FALHAS; só as das últimas `$4`
 * contam para o bloqueio progressivo (mfa-lockout.ts). `$2` nulo = sem limite por IP.
 */
export const READ_MFA_ATTEMPT_STATE_SQL = `SELECT
  (SELECT count(*)::int FROM iam.auth_attempts aa
    WHERE aa.scope = 'mfa_account' AND aa.key_hash = $1 AND aa.attempt_count >= $3
      AND aa.window_start > clock_timestamp() - ${MS("$4")}) AS exceeded,
  (SELECT (EXTRACT(EPOCH FROM max(aa.last_attempt_at)) * 1000)::float8 FROM iam.auth_attempts aa
    WHERE aa.scope = 'mfa_account' AND aa.key_hash = $1 AND aa.attempt_count >= $3
      AND aa.window_start > clock_timestamp() - ${MS("$4")}) AS last_exceeded_ms,
  COALESCE((SELECT aa.attempt_count FROM iam.auth_attempts aa
    WHERE aa.scope = 'mfa_ip' AND aa.key_hash = $2::bytea
      AND aa.window_start = date_bin(${MS("$5")}, now(), timestamptz '2000-01-01 00:00:00+00')), 0)::int AS ip_failures,
  GREATEST(0, CEIL(EXTRACT(EPOCH FROM (date_bin(${MS("$5")}, now(), timestamptz '2000-01-01 00:00:00+00') + ${MS("$5")} - now())) * 1000))::bigint
    AS window_retry_ms,
  (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS now_ms`;

export const GET_MFA_STATUS_SQL = `SELECT f.status, f.created_at, f.confirmed_at, f.pending_expires_at,
       (f.status = 'pending' AND clock_timestamp() > f.pending_expires_at) AS pending_expired,
       CASE WHEN f.status = 'active' THEN (
         SELECT count(*)::int FROM iam.mfa_recovery_codes c
          WHERE c.account_id = f.account_id AND c.factor_id = f.id AND c.used_at IS NULL AND c.revoked_at IS NULL
       ) END AS recovery_codes_remaining
  FROM iam.mfa_totp_factors f
 WHERE f.account_id = $1 AND f.status IN ('active', 'pending')
 ORDER BY f.status`;

/** ADMINISTRATIVA: fatores de QUALQUER status com versão diferente da ativa, em lotes, travados. */
export const LOCK_FACTORS_TO_REENCRYPT_SQL = `SELECT f.id, f.account_id, f.secret_ciphertext, f.secret_nonce, f.key_version
  FROM iam.mfa_totp_factors f
 WHERE f.key_version <> $1 AND NOT (f.id = ANY ($2::uuid[]))
 ORDER BY f.id
 LIMIT $3
   FOR NO KEY UPDATE`;

/** ADMINISTRATIVA: o gatilho só aceita versão, nonce e ciphertext novos juntos, sem outra alteração. */
export const UPDATE_FACTOR_SECRET_SQL = `UPDATE iam.mfa_totp_factors AS f
   SET secret_ciphertext = $3, secret_nonce = $4, key_version = $5
 WHERE f.id = $1 AND f.account_id = $2 AND f.key_version = $6
RETURNING f.id`;

export const COUNT_FACTORS_BY_KEY_VERSION_SQL = `SELECT f.key_version, count(*)::int AS factors
  FROM iam.mfa_totp_factors f
 GROUP BY f.key_version
 ORDER BY f.key_version`;

export const COUNT_USABLE_CODES_BY_KEY_VERSION_SQL = `SELECT c.key_version, count(*)::int AS codes
  FROM iam.mfa_recovery_codes c
 WHERE c.used_at IS NULL AND c.revoked_at IS NULL
 GROUP BY c.key_version
 ORDER BY c.key_version`;

/**
 * ADMINISTRATIVA (retenção, M7): pendente criado antes da retenção (expirou há muito; o gatilho nunca o
 * ativaria) é encerrado e vira abandonado. `SKIP LOCKED`: a manutenção nunca espera um fluxo do usuário
 * (ex.: um novo cadastro encerrando o mesmo pendente); o que ficar travado sai na próxima execução.
 */
export const RETIRE_STALE_PENDING_FACTORS_SQL = `UPDATE iam.mfa_totp_factors AS f
   SET status = 'disabled'
 WHERE f.id IN (
         SELECT s.id FROM iam.mfa_totp_factors s
          WHERE s.status = 'pending' AND s.created_at < clock_timestamp() - ${MS("$1")}
          ORDER BY s.created_at
          LIMIT $2
            FOR NO KEY UPDATE SKIP LOCKED
       )
   AND f.status = 'pending'
RETURNING f.id`;

/**
 * ADMINISTRATIVA (retenção, M7): exclui SÓ cadastro abandonado (desativado e nunca confirmado) criado antes
 * da retenção. Fator ativo, pendente ou já confirmado nunca entra; o gatilho add-mfa-factor-retention-guard
 * impõe a mesma regra no banco para qualquer DELETE direto.
 */
export const DELETE_ABANDONED_FACTORS_SQL = `DELETE FROM iam.mfa_totp_factors AS f
 WHERE f.id IN (
         SELECT a.id FROM iam.mfa_totp_factors a
          WHERE a.status = 'disabled' AND a.confirmed_at IS NULL AND a.created_at < clock_timestamp() - ${MS("$1")}
          ORDER BY a.created_at
          LIMIT $2
            FOR UPDATE SKIP LOCKED
       )
   AND f.status = 'disabled' AND f.confirmed_at IS NULL
RETURNING f.id`;

// ---------------------------------------------------------------------------
// Conversão de linhas
// ---------------------------------------------------------------------------

interface FactorRow {
  [column: string]: unknown;
  id: string;
  account_id: string;
  status: string;
  secret_ciphertext: Buffer;
  secret_nonce: Buffer;
  key_version: number | string;
  created_at: Date;
  pending_expires_at: Date;
  confirmed_at: Date | null;
  last_used_step: string | number | null;
}

/** bigint/smallint do driver (texto ou número) → inteiro seguro. */
function toSafeInteger(value: unknown, label: string): number {
  const number = typeof value === "number" ? value : typeof value === "string" && /^-?\d+$/.test(value) ? Number(value) : Number.NaN;
  if (!Number.isSafeInteger(number)) throw new Error(`mfa-repository: ${label} inválido.`);
  return number;
}

function toFactorStatus(value: unknown): MfaFactorStatus {
  if (value !== "pending" && value !== "active" && value !== "disabled") throw new Error("mfa-repository: status de fator inesperado.");
  return value;
}

function toSealed(row: Pick<FactorRow, "secret_ciphertext" | "secret_nonce" | "key_version">): SealedTotpSecret {
  if (!Buffer.isBuffer(row.secret_ciphertext) || !Buffer.isBuffer(row.secret_nonce)) {
    throw new Error("mfa-repository: segredo cifrado em formato inesperado.");
  }
  return { ciphertext: row.secret_ciphertext, nonce: row.secret_nonce, keyVersion: toSafeInteger(row.key_version, "key_version") };
}

function toFactorRecord(row: FactorRow): MfaFactorRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    status: toFactorStatus(row.status),
    sealed: toSealed(row),
    createdAt: row.created_at,
    pendingExpiresAt: row.pending_expires_at,
    confirmedAt: row.confirmed_at,
    lastUsedStep: row.last_used_step === null ? null : toSafeInteger(row.last_used_step, "last_used_step"),
  };
}

function lookupArrays(lookups: readonly RecoveryCodeLookup[]): [number[], Buffer[]] {
  return [lookups.map((lookup) => lookup.keyVersion), lookups.map((lookup) => lookup.hash)];
}

// ---------------------------------------------------------------------------
// Implementação SQL
// ---------------------------------------------------------------------------

const sqlRepository: MfaRepository = {
  async lockAccount(tx, accountId) {
    const result = await tx.query<{ id: string; email: string; status: string }>(LOCK_MFA_ACCOUNT_SQL, [accountId]);
    if (result.rows.length > 1) throw new Error("lockAccount: mais de uma linha para a mesma conta.");
    const row = result.rows[0];
    return row ? { accountId: row.id, email: row.email, status: row.status } : null;
  },

  async lockFactor(tx, accountId, status) {
    const result = await tx.query<FactorRow>(LOCK_MFA_FACTOR_SQL, [accountId, status]);
    if (result.rows.length > 1) throw new Error("lockFactor: mais de um fator no mesmo status para a conta.");
    return result.rows[0] ? toFactorRecord(result.rows[0]) : null;
  },

  async describeInactiveFactors(q, accountId) {
    const result = await q.query<{ has_pending: boolean; pending_expired: boolean; has_disabled: boolean }>(DESCRIBE_INACTIVE_FACTORS_SQL, [
      accountId,
    ]);
    const row = result.rows[0];
    return {
      hasPending: row?.has_pending === true,
      pendingExpired: row?.pending_expired === true,
      hasDisabled: row?.has_disabled === true,
    };
  },

  async hasActiveFactor(q, accountId) {
    const result = await q.query<{ has_active: boolean }>(HAS_ACTIVE_FACTOR_SQL, [accountId]);
    return result.rows[0]?.has_active === true;
  },

  async databaseNowMs(q) {
    const result = await q.query<{ now_ms: number | string }>(DATABASE_NOW_SQL);
    const value = Number(result.rows[0]?.now_ms);
    if (!Number.isFinite(value) || value <= 0) throw new Error("databaseNowMs: relógio do banco inválido.");
    return value;
  },

  async disablePendingFactors(tx, accountId) {
    const result = await tx.query(DISABLE_PENDING_FACTORS_SQL, [accountId]);
    return result.rows.length;
  },

  async countRecentAbandonedEnrollments(q, input) {
    const result = await q.query<{ abandoned: number; retry_after_ms: string | number }>(COUNT_RECENT_ABANDONED_ENROLLMENTS_SQL, [
      input.accountId,
      input.windowMs,
    ]);
    const row = result.rows[0];
    return { abandoned: toSafeInteger(row?.abandoned, "abandoned"), retryAfterMs: toSafeInteger(row?.retry_after_ms ?? 0, "retry_after_ms") };
  },

  async insertPendingFactor(tx, input) {
    const result = await tx.query<{ created_at: Date; pending_expires_at: Date }>(INSERT_PENDING_FACTOR_SQL, [
      input.factorId,
      input.accountId,
      input.sealed.ciphertext,
      input.sealed.nonce,
      input.sealed.keyVersion,
    ]);
    const row = result.rows[0];
    if (!row || result.rows.length !== 1) throw new Error("insertPendingFactor: fator não gravado.");
    return { createdAt: row.created_at, pendingExpiresAt: row.pending_expires_at };
  },

  async activateFactor(tx, input) {
    const result = await tx.query<{ confirmed_at: Date }>(ACTIVATE_FACTOR_SQL, [input.factorId, input.accountId, input.step]);
    return result.rows[0] ? { confirmedAt: result.rows[0].confirmed_at } : null;
  },

  async recordTotpStep(tx, input) {
    const result = await tx.query(RECORD_TOTP_STEP_SQL, [input.factorId, input.accountId, input.step]);
    return result.rows.length === 1;
  },

  async insertRecoveryCodes(tx, input) {
    const result = await tx.query(INSERT_RECOVERY_CODES_SQL, [input.accountId, input.factorId, [...input.hashes], input.keyVersion]);
    return result.rows.length;
  },

  async consumeRecoveryCode(tx, input) {
    const [versions, hashes] = lookupArrays(input.lookups);
    const consumed = await tx.query<{ id: string }>(CONSUME_RECOVERY_CODE_SQL, [input.accountId, input.factorId, versions, hashes]);
    if (consumed.rows.length > 1) throw new Error("consumeRecoveryCode: mais de um código consumido na mesma tentativa.");
    if (consumed.rows.length === 1) return { status: "consumed", codeId: consumed.rows[0]!.id };
    const state = await tx.query<{ used: boolean }>(FIND_RECOVERY_CODE_STATE_SQL, [input.accountId, input.factorId, versions, hashes]);
    return { status: state.rows.some((row) => row.used === true) ? "already_used" : "not_found" };
  },

  async countUsableRecoveryCodes(q, input) {
    const result = await q.query<{ remaining: number }>(COUNT_USABLE_RECOVERY_CODES_SQL, [input.accountId, input.factorId]);
    return toSafeInteger(result.rows[0]?.remaining, "remaining");
  },

  revokeOtherSessions(tx, input) {
    return revokeAccountSessions(tx, input.accountId, "mfa_changed", input.exceptSessionId);
  },

  async recordEvent(q, input) {
    await q.query(RECORD_MFA_EVENT_SQL, [input.accountId, input.event, input.ipHash, input.sessionId]);
  },

  async recordAttemptFailure(q, input) {
    const result = await q.query<{ scope: string; attempt_count: number; retry_after_ms: string | number }>(COUNT_MFA_ATTEMPTS_SQL, [
      input.accountKey,
      input.ipKey,
      input.windowMs,
    ]);
    if (result.rows.length !== (input.ipKey ? 2 : 1)) throw new Error("recordAttemptFailure: contagens inesperadas.");
    return result.rows.map((row) => {
      if (row.scope !== "mfa_account" && row.scope !== "mfa_ip") throw new Error("recordAttemptFailure: escopo inesperado.");
      return { scope: row.scope, attemptCount: toSafeInteger(row.attempt_count, "attempt_count"), retryAfterMs: Number(row.retry_after_ms) };
    });
  },

  async readAttemptState(q, input) {
    const result = await q.query<{ exceeded: number; last_exceeded_ms: number | null; ip_failures: number; window_retry_ms: string | number; now_ms: number }>(
      READ_MFA_ATTEMPT_STATE_SQL,
      [input.accountKey, input.ipKey, input.accountMax, input.horizonMs, input.windowMs],
    );
    const row = result.rows[0];
    if (!row) throw new Error("readAttemptState: sem resultado.");
    const nowMs = Number(row.now_ms);
    if (!Number.isFinite(nowMs) || nowMs <= 0) throw new Error("readAttemptState: relógio do banco inválido.");
    return {
      exceededWindows: toSafeInteger(row.exceeded, "exceeded"),
      lastExceededAtMs: row.last_exceeded_ms === null ? null : Number(row.last_exceeded_ms),
      ipFailures: toSafeInteger(row.ip_failures, "ip_failures"),
      windowRetryAfterMs: Number(row.window_retry_ms),
      nowMs,
    };
  },

  async getStatus(q, accountId) {
    const result = await q.query<{
      status: string;
      created_at: Date;
      confirmed_at: Date | null;
      pending_expires_at: Date;
      pending_expired: boolean;
      recovery_codes_remaining: number | null;
    }>(GET_MFA_STATUS_SQL, [accountId]);
    return result.rows.map((row) => {
      if (row.status !== "active" && row.status !== "pending") throw new Error("getStatus: status inesperado.");
      return {
        status: row.status,
        createdAt: row.created_at,
        confirmedAt: row.confirmed_at,
        pendingExpiresAt: row.pending_expires_at,
        pendingExpired: row.pending_expired === true,
        recoveryCodesRemaining: row.recovery_codes_remaining === null ? null : toSafeInteger(row.recovery_codes_remaining, "remaining"),
      };
    });
  },

  async lockFactorsToReencrypt(tx, input) {
    const result = await tx.query<Pick<FactorRow, "id" | "account_id" | "secret_ciphertext" | "secret_nonce" | "key_version">>(
      LOCK_FACTORS_TO_REENCRYPT_SQL,
      [input.activeVersion, [...input.excludeIds], input.limit],
    );
    return result.rows.map((row) => ({ id: row.id, accountId: row.account_id, sealed: toSealed(row) }));
  },

  async updateFactorSecret(tx, input) {
    const result = await tx.query(UPDATE_FACTOR_SECRET_SQL, [
      input.factorId,
      input.accountId,
      input.sealed.ciphertext,
      input.sealed.nonce,
      input.sealed.keyVersion,
      input.previousKeyVersion,
    ]);
    return result.rows.length === 1;
  },

  async countFactorsByKeyVersion(q) {
    const result = await q.query<{ key_version: number; factors: number }>(COUNT_FACTORS_BY_KEY_VERSION_SQL);
    return result.rows.map((row) => ({ keyVersion: toSafeInteger(row.key_version, "key_version"), factors: toSafeInteger(row.factors, "factors") }));
  },

  async countUsableRecoveryCodesByKeyVersion(q) {
    const result = await q.query<{ key_version: number; codes: number }>(COUNT_USABLE_CODES_BY_KEY_VERSION_SQL);
    return result.rows.map((row) => ({ keyVersion: toSafeInteger(row.key_version, "key_version"), codes: toSafeInteger(row.codes, "codes") }));
  },

  async retireStalePendingFactors(tx, input) {
    const result = await tx.query(RETIRE_STALE_PENDING_FACTORS_SQL, [input.retentionMs, input.limit]);
    return result.rows.length;
  },

  async deleteAbandonedFactors(tx, input) {
    const result = await tx.query(DELETE_ABANDONED_FACTORS_SQL, [input.retentionMs, input.limit]);
    return result.rows.length;
  },
};

/** Implementação SQL (congelada: ninguém troca um método em tempo de execução). */
export const sqlMfaRepository: MfaRepository = Object.freeze(sqlRepository);
