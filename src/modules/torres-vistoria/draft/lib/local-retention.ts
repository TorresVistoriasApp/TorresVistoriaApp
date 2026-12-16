/**
 * Retenção do trabalho local: 90 dias desde a última atividade, com aviso a partir do
 * 75º. O prazo NUNCA apaga nada sozinho: vencido, o trabalho continua guardado até o
 * usuário confirmar o descarte. Atividade = última alteração guardada no aparelho.
 */
export const RETENTION_DAYS = 90;
export const RETENTION_WARNING_DAYS = 75;

const DAY_MS = 24 * 60 * 60 * 1000;

export type RetentionStatus =
  | "active"
  /** Do 75º dia até o prazo. */
  | "expiring"
  /** Passou do prazo: pode ser descartado, se o usuário confirmar. */
  | "overdue"
  /** Sem data legível: nunca é dado como vencido. */
  | "unknown";

export interface Retention {
  readonly status: RetentionStatus;
  readonly lastActivityAt: Date | null;
  readonly deadline: Date | null;
}

export function retentionOf(lastActivityAt: string | null, now: Date = new Date()): Retention {
  const last = lastActivityAt === null ? Number.NaN : Date.parse(lastActivityAt);
  if (!Number.isFinite(last)) return { status: "unknown", lastActivityAt: null, deadline: null };
  // Data no futuro (relógio do aparelho mudou): vale como atividade recente.
  const elapsed = now.getTime() - last;
  return {
    status: elapsed >= RETENTION_DAYS * DAY_MS ? "overdue" : elapsed >= RETENTION_WARNING_DAYS * DAY_MS ? "expiring" : "active",
    lastActivityAt: new Date(last),
    deadline: new Date(last + RETENTION_DAYS * DAY_MS),
  };
}
