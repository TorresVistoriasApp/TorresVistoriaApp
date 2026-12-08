import type { Database, DatabaseTransaction, QueryResult, QueryResultRow } from "../../infra/database/postgres.ts";
import { assertTenantScope, type TenantScope } from "./tenant-scope.ts";

/**
 * Transação de NEGÓCIO de uma empresa (P1.4.4.2). Padrão obrigatório para
 * repositórios de dados de empresa (esquema `vistoria` e seguintes).
 *
 * `withTenantTransaction(db, scope, work)`:
 * 1. recusa qualquer escopo que não tenha sido emitido por `tenantScopeOf`
 *    (`assertTenantScope`): a empresa vem SEMPRE da sessão validada, nunca de
 *    body, query, header ou argumento solto;
 * 2. abre `db.transaction` (conexão reservada do pool, guarda de SQL ativa);
 * 3. define o contexto do PostgreSQL com
 *    `SELECT set_config('app.tenant_id', $1, true)`: o `true` limita o valor à
 *    transação. No COMMIT/ROLLBACK ele desaparece, e a conexão volta ao pool
 *    sem contexto (a próxima requisição não herda a empresa). A guarda de SQL
 *    só permite `set_config` assim (dentro da transação, local, com os nomes
 *    `app.tenant_id`/`app.account_id`);
 * 4. entrega a `work` uma `TenantTransaction`: as consultas da mesma conexão,
 *    mais o escopo usado no contexto. Os repositórios filtram `tenant_id`
 *    EXPLICITAMENTE por `tx.scope.tenantId` (primeira barreira) e a RLS das
 *    tabelas, por `app.tenant_id` (segunda barreira).
 *
 * `assertTenantTransaction`: para repositórios. Recusa objetos que não vieram
 * de `withTenantTransaction` (cópias, spreads, objetos forjados), então um
 * repositório nunca consulta sem o contexto da empresa definido.
 */

/** Contexto da empresa no PostgreSQL: local à transação (terceiro argumento `true`). */
export const SET_TENANT_CONTEXT_SQL = "SELECT set_config('app.tenant_id', $1, true)";

declare const TENANT_TRANSACTION_BRAND: unique symbol;

export interface TenantTransaction {
  /** Escopo da sessão usado no contexto `app.tenant_id` desta transação. */
  readonly scope: TenantScope;
  query<Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
  /** Marca nominal (só de tipo). */
  readonly [TENANT_TRANSACTION_BRAND]: true;
}

const issuedTransactions = new WeakSet<object>();

export async function withTenantTransaction<T>(
  db: Pick<Database, "transaction">,
  scope: TenantScope,
  work: (tx: TenantTransaction) => Promise<T>,
): Promise<T> {
  assertTenantScope(scope);
  return db.transaction(async (raw: DatabaseTransaction) => {
    await raw.query(SET_TENANT_CONTEXT_SQL, [scope.tenantId]);
    const tx = Object.freeze({
      scope,
      query: <Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]) => raw.query<Row>(text, values),
    }) as TenantTransaction;
    issuedTransactions.add(tx);
    return work(tx);
  });
}

/** `true` só para transações abertas por `withTenantTransaction`. */
export function isTenantTransaction(value: unknown): value is TenantTransaction {
  return typeof value === "object" && value !== null && issuedTransactions.has(value);
}

/** Para repositórios de empresa: exige a transação com contexto (e um escopo emitido pela sessão). */
export function assertTenantTransaction(value: unknown): asserts value is TenantTransaction {
  if (!isTenantTransaction(value)) throw new TypeError("TenantTransaction inválida: use withTenantTransaction(db, tenantScopeOf(request), ...).");
  assertTenantScope(value.scope);
}
