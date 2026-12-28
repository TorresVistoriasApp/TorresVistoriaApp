import { randomUUID } from "node:crypto";
import type { RemoteMigrationClient } from "../../infra/database/remote-migrations.ts";
import { AdminOutcomeUnknownError, AdminRefusedError } from "./admin-errors.ts";

/**
 * Trilha das operações administrativas (iam.admin_operations, migration add-admin-operations-mfa-reset): só acréscimo.
 *
 * - `started`: gravado e confirmado antes da transação da operação. Início sem resultado = a conexão caiu no meio;
 * - `completed`: gravado DENTRO da transação. O banco confere quem autorizou e, no COMMIT, se os efeitos existem;
 * - `refused` e `failed`: gravados depois do ROLLBACK, com um código fixo. Nunca o texto do erro nem o que foi digitado.
 */

export interface OperationTrail {
  readonly operationId: string;
  readonly operation: "mfa_reset" | "platform_admin_grant";
  readonly mode: "standard" | "emergency";
  readonly executedBy: string;
  targetAccountId: string | null;
  issuedByAccountId: string | null;
  requestedBy: string | null;
  identityCheck: string | null;
  reason: string | null;
}

export const newTrail = (base: Pick<OperationTrail, "operation" | "mode" | "executedBy">): OperationTrail => ({
  ...base,
  operationId: randomUUID(),
  targetAccountId: null,
  issuedByAccountId: null,
  requestedBy: null,
  identityCheck: null,
  reason: null,
});

/** transaction_id e created_at são carimbados pelo banco (o gatilho sobrescreve qualquer valor). */
export const RECORD_ADMIN_OPERATION_SQL = `INSERT INTO iam.admin_operations
  (operation_id, operation, mode, outcome, refusal_code, target_account_id, issued_by_account_id, executed_by, requested_by, identity_check, reason)
VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;

export async function recordOperation(
  client: Pick<RemoteMigrationClient, "query">,
  trail: OperationTrail,
  outcome: "started" | "completed" | "refused" | "failed",
  refusalCode: string | null = null,
): Promise<void> {
  await client.query(RECORD_ADMIN_OPERATION_SQL, [
    trail.operationId,
    trail.operation,
    trail.mode,
    outcome,
    refusalCode,
    trail.targetAccountId,
    trail.issuedByAccountId,
    trail.executedBy,
    trail.requestedBy,
    trail.identityCheck,
    trail.reason,
  ]);
}

/** Executa e registra a recusa ou a falha. Com resultado incerto não registra: o início sem resultado já o indica. */
export async function withTrail<T>(client: RemoteMigrationClient, trail: OperationTrail, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AdminOutcomeUnknownError) throw error;
    const refused = error instanceof AdminRefusedError;
    try {
      await recordOperation(client, trail, refused ? "refused" : "failed", refused ? error.auditCode : "unexpected_error");
    } catch {
      if (refused) throw new AdminRefusedError(`${error.message}\nATENÇÃO: esta recusa não pôde ser registrada na trilha; anote-a manualmente.`, error.auditCode);
    }
    throw error;
  }
}
