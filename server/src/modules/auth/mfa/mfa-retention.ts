import type { Database } from "../../../infra/database/postgres.ts";
import { deleteExpiredChallenges } from "./mfa-challenge-repository.ts";
import { sqlMfaRepository, type MfaQuery, type MfaRepository } from "./mfa-repository.ts";

/**
 * Retenção dos cadastros TOTP abandonados (P1.5.2.3, M7). Política completa em docs/backend-mfa.md,
 * "Retenção".
 *
 * ADMINISTRATIVA: `db` precisa ser a conexão do papel de MIGRATIONS. O papel de execução da API não tem
 * DELETE (nem vai ter): com a conexão da API a limpeza falha (42501) e nada muda.
 *
 * O que sai, e só isso:
 * 1. pendente criado antes da retenção (expirou há muito; o gatilho nunca o ativaria): é encerrado e vira
 *    abandonado;
 * 2. cadastro ABANDONADO (desativado e nunca confirmado) criado antes da retenção: é excluído.
 *
 * O que nunca sai: fator ativo, pendente recente e qualquer fator que já foi confirmado (histórico de
 * segurança, com códigos de recuperação). O gatilho add-mfa-factor-retention-guard recusa no próprio
 * banco qualquer DELETE direto fora da regra, para qualquer papel. Auditoria intacta: os eventos
 * (`iam.auth_events`) não referenciam o fator; abandonado não tem códigos nem nada que o referencie.
 *
 * Concorrência: lotes curtos, cada um numa transação; `SKIP LOCKED`, então a manutenção nunca espera um
 * fluxo do usuário (o que estiver travado fica para a próxima execução). Só fatores são tocados: a ordem
 * global de travas (conta → fator → códigos) continua valendo.
 */

export const MFA_ABANDONED_RETENTION_DAYS = 30;
/** Mínimo aceito: abandonados recentes ainda servem à análise de um incidente. */
export const MFA_ABANDONED_MIN_RETENTION_DAYS = 7;
const MAX_RETENTION_DAYS = 3_650;
const DAY_MS = 24 * 60 * 60_000;

export interface AbandonedEnrollmentPurgeReport {
  readonly retentionDays: number;
  /** Pendentes antigos encerrados (viraram abandonados e, em seguida, foram excluídos). */
  readonly retiredPending: number;
  /** Cadastros abandonados excluídos. */
  readonly deleted: number;
}

export interface AbandonedEnrollmentPurgeOptions {
  /** Conexão do papel de MIGRATIONS (nunca a da API). */
  db: Pick<Database, "transaction">;
  /** Dias de retenção (padrão 30, mínimo 7). */
  retentionDays?: number;
  /** Linhas por transação (1 a 1000; padrão 500). */
  batchSize?: number;
  /** Substitui o repositório SQL (testes). */
  repository?: MfaRepository;
}

// ---------------------------------------------------------------------------
// Desafios de MFA expirados (P1.5.2.4, M7 dos desafios)
// ---------------------------------------------------------------------------

export const MFA_CHALLENGE_RETENTION_DAYS = 7;
/** Mínimo aceito: desafios de um dia ainda servem à análise de um incidente recente. */
export const MFA_CHALLENGE_MIN_RETENTION_DAYS = 1;

export interface ExpiredChallengePurgeOptions {
  /** Conexão do papel de MIGRATIONS (nunca a da API: sem DELETE, falha com 42501). */
  db: Pick<Database, "transaction">;
  /** Dias depois da expiração (padrão 7, mínimo 1). */
  retentionDays?: number;
  /** Linhas por transação (1 a 1000; padrão 500). */
  batchSize?: number;
  /** Substitui a exclusão do lote (testes). */
  deleteBatch?: (tx: MfaQuery, input: { retentionMs: number; limit: number }) => Promise<number>;
}

/**
 * Exclui desafios EXPIRADOS há mais que a retenção, em lotes curtos (`SKIP LOCKED`: nunca espera um login em
 * andamento). Todo desafio expira em até 5 min, então só sai o que não vale mais; o gatilho
 * add-mfa-challenge-retention-guard recusa no banco qualquer exclusão de desafio ainda válido. A auditoria
 * (`iam.auth_events`) não referencia o desafio e fica intacta.
 */
export async function purgeExpiredChallenges(options: ExpiredChallengePurgeOptions): Promise<{ readonly retentionDays: number; readonly deleted: number }> {
  const retentionDays = options.retentionDays ?? MFA_CHALLENGE_RETENTION_DAYS;
  if (!Number.isSafeInteger(retentionDays) || retentionDays < MFA_CHALLENGE_MIN_RETENTION_DAYS || retentionDays > MAX_RETENTION_DAYS) {
    throw new RangeError(`retentionDays deve estar entre ${MFA_CHALLENGE_MIN_RETENTION_DAYS} e ${MAX_RETENTION_DAYS}.`);
  }
  const batchSize = options.batchSize ?? 500;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new RangeError("batchSize deve estar entre 1 e 1000.");
  const deleteBatch = options.deleteBatch ?? deleteExpiredChallenges;
  const retentionMs = retentionDays * DAY_MS;
  let deleted = 0;
  for (;;) {
    const removed = await options.db.transaction((tx) => deleteBatch(tx, { retentionMs, limit: batchSize }));
    deleted += removed;
    if (removed === 0) break;
  }
  return Object.freeze({ retentionDays, deleted });
}

export async function purgeAbandonedEnrollments(options: AbandonedEnrollmentPurgeOptions): Promise<AbandonedEnrollmentPurgeReport> {
  const retentionDays = options.retentionDays ?? MFA_ABANDONED_RETENTION_DAYS;
  if (!Number.isSafeInteger(retentionDays) || retentionDays < MFA_ABANDONED_MIN_RETENTION_DAYS || retentionDays > MAX_RETENTION_DAYS) {
    throw new RangeError(`retentionDays deve estar entre ${MFA_ABANDONED_MIN_RETENTION_DAYS} e ${MAX_RETENTION_DAYS}.`);
  }
  const batchSize = options.batchSize ?? 500;
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 1000) throw new RangeError("batchSize deve estar entre 1 e 1000.");
  const repo = options.repository ?? sqlMfaRepository;
  const retentionMs = retentionDays * DAY_MS;

  let retiredPending = 0;
  let deleted = 0;
  for (;;) {
    const batch = await options.db.transaction(async (tx) => {
      const retired = await repo.retireStalePendingFactors(tx, { retentionMs, limit: batchSize });
      const removed = await repo.deleteAbandonedFactors(tx, { retentionMs, limit: batchSize });
      return { retired, removed };
    });
    retiredPending += batch.retired;
    deleted += batch.removed;
    // Cada linha é encerrada no máximo uma vez e excluída no máximo uma vez: o laço termina.
    if (batch.retired === 0 && batch.removed === 0) break;
  }
  return Object.freeze({ retentionDays, retiredPending, deleted });
}
