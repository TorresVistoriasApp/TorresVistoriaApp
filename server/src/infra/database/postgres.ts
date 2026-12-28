import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import pg from "pg";
import type { DatabaseConfig } from "../../config/env.ts";
import { SERVICE_NAME } from "../../config/env.ts";
import { inspectStatement, inspectTransactionStatement, type StatementRejection } from "./sql-guard.ts";

/**
 * Acesso ao PostgreSQL independente (driver `pg`, sem SDK do Supabase).
 *
 * Regras:
 * - A URL só é lida (`reveal()`) aqui, na criação do pool.
 * - Erros do driver nunca saem como estão: viram `DatabaseUnavailableError`
 *   (503) ou `DatabaseQueryError` (500), só com o SQLSTATE. `detail`, `query`,
 *   parâmetros e mensagem original ficam fora (a mensagem pode conter valores).
 * - O pool conecta sob demanda: criar a aplicação não exige banco no ar.
 */

export interface QueryResultRow {
  [column: string]: unknown;
}

export interface QueryResult<Row extends QueryResultRow = QueryResultRow> {
  rows: Row[];
  rowCount: number | null;
}

/**
 * Consultas de uma transação: TODAS pela mesma conexão reservada.
 *
 * - Válida só enquanto o callback de `transaction` executa; depois disso,
 *   `query` lança `DatabaseTransactionError` (`DATABASE_TRANSACTION_CLOSED`).
 * - Cada chamada passa por `inspectTransactionStatement` (sql-guard.ts) ANTES
 *   de ir ao banco: uma única instrução; sem controle de transação (BEGIN,
 *   COMMIT, ROLLBACK, SAVEPOINT...); sem estado de sessão (SET, RESET,
 *   set_config(..., false), tabelas temporárias...). Início e fim são de `transaction`.
 * - Compatível com `Pick<Database, "query">` (repositórios recebem `tx` ou `db`).
 * - Contexto por transação: `SELECT set_config('app.x', $1, true)` vale só até
 *   o COMMIT/ROLLBACK desta transação.
 */
export interface DatabaseTransaction {
  query<Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
}

export interface Database {
  /**
   * Uma instrução pelo pool global (autocommit). Antes de enviar, o texto passa
   * por `inspectStatement(text, "pool")`: controle de transação, várias
   * instruções, estado de sessão (SET, RESET, DISCARD, PREPARE, LISTEN,
   * set_config...) e texto malformado lançam `DatabaseStatementError`.
   */
  query<Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
  /**
   * Executa `work` numa transação, numa conexão dedicada do pool:
   * BEGIN → work(tx) → COMMIT; se `work` lançar, ROLLBACK e o MESMO erro é
   * relançado. A conexão é sempre devolvida (ou descartada, se o estado dela
   * for incerto). Sem aninhamento nem savepoints: chamar `transaction` ou
   * `db.query` dentro do callback lança `DatabaseTransactionError`.
   */
  transaction<T>(work: (tx: DatabaseTransaction) => Promise<T>): Promise<T>;
  /**
   * `SELECT 1` com prazo TOTAL de `healthTimeoutMs` (aquisição + consulta);
   * lança `DatabaseUnavailableError` se não responder a tempo.
   */
  ping(): Promise<void>;
  /** Fecha o pool, esperando as conexões em uso serem devolvidas. Idempotente. */
  close(): Promise<void>;
}

/** Banco inacessível (conexão recusada, timeout, servidor encerrando...). HTTP 503. */
export class DatabaseUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = "DATABASE_UNAVAILABLE";
  readonly sqlState: string | undefined;

  constructor(reason: string, sqlState?: string) {
    super(`Banco de dados indisponível (${reason}).`);
    this.name = "DatabaseUnavailableError";
    this.sqlState = sqlState;
  }
}

/** Falha de uma consulta com o banco disponível. HTTP 500 com mensagem genérica. */
export class DatabaseQueryError extends Error {
  readonly statusCode = 500;
  readonly code: string;

  constructor(sqlState: string | undefined) {
    super(`Falha ao executar consulta${sqlState ? ` (SQLSTATE ${sqlState})` : ""}.`);
    this.name = "DatabaseQueryError";
    this.code = sqlState ? `PG_${sqlState}` : "PG_QUERY_FAILED";
  }
}

/**
 * O COMMIT foi enviado e a resposta não chegou (ou não diz o que houve): a transação pode ter sido confirmada ou
 * não. Quem chama NUNCA pode supor rollback nem desfazer efeitos externos (ex.: apagar um arquivo) sem conferir antes.
 * Todo outro erro de `transaction` significa "comprovadamente não confirmada".
 */
export class DatabaseCommitUncertainError extends DatabaseUnavailableError {
  constructor(sqlState?: string) {
    super("resultado do COMMIT desconhecido", sqlState);
    this.name = "DatabaseCommitUncertainError";
  }
}

/**
 * SQLSTATE com que o servidor RECUSA o COMMIT (restrição adiada, conflito de serialização...): transação desfeita.
 * 40003 (resultado desconhecido) e qualquer outro caso ficam como incertos.
 */
const COMMIT_REFUSED_SQL_STATE = /^(22|23|25|40(?!003)|P0)/;

export type DatabaseTransactionErrorCode =
  /** `tx.query` depois do fim da transação. */
  | "DATABASE_TRANSACTION_CLOSED"
  /** `db.transaction` dentro de outra transação do mesmo banco. */
  | "DATABASE_TRANSACTION_NESTED"
  /** `db.query` (pool global) dentro do callback de uma transação. */
  | "DATABASE_TRANSACTION_POOL_QUERY"
  /** Comando de controle de transação enviado por `tx.query`. */
  | "DATABASE_TRANSACTION_CONTROL"
  /** Mais de uma instrução numa única chamada de `tx.query`. */
  | "DATABASE_TRANSACTION_MULTIPLE_STATEMENTS"
  /** Comando que deixaria estado de sessão na conexão (SET, RESET, set_config(..., false)...). */
  | "DATABASE_TRANSACTION_SESSION_STATE"
  /** Texto vazio ou com string/identificador/comentário sem fechamento. */
  | "DATABASE_TRANSACTION_MALFORMED"
  /** Callback terminou "com sucesso" depois de uma consulta falhar: nada foi confirmado. */
  | "DATABASE_TRANSACTION_ABORTED";

/** Uso incorreto da API de transações (erro de programação). HTTP 500; mensagem sem dados. */
export class DatabaseTransactionError extends Error {
  readonly statusCode = 500;
  readonly code: DatabaseTransactionErrorCode;

  constructor(code: DatabaseTransactionErrorCode) {
    super(`Uso inválido de transação (${code}).`);
    this.name = "DatabaseTransactionError";
    this.code = code;
  }
}

export type DatabaseStatementErrorCode =
  | "DATABASE_STATEMENT_CONTROL"
  | "DATABASE_STATEMENT_MULTIPLE_STATEMENTS"
  | "DATABASE_STATEMENT_SESSION_STATE"
  | "DATABASE_STATEMENT_MALFORMED";

/**
 * `db.query` recusou a instrução ANTES de enviá-la ao banco (sql-guard.ts,
 * escopo `pool`): controle de transação, mais de uma instrução, estado de sessão
 * (SET, RESET, set_config...) ou texto malformado. HTTP 500; mensagem sem SQL.
 */
export class DatabaseStatementError extends Error {
  readonly statusCode = 500;
  readonly code: DatabaseStatementErrorCode;

  constructor(code: DatabaseStatementErrorCode) {
    super(`Instrução SQL recusada (${code}).`);
    this.name = "DatabaseStatementError";
    this.code = code;
  }
}

/** Estado de uma transação em andamento (compartilhado com o AsyncLocalStorage). */
interface TransactionState {
  /** false assim que o callback termina (sucesso ou erro). */
  active: boolean;
  /** Alguma consulta falhou ou houve uso indevido: a transação não pode ser confirmada. */
  failed: boolean;
}

const STATEMENT_REJECTION_CODES: Record<StatementRejection, DatabaseTransactionErrorCode> = {
  CONTROL: "DATABASE_TRANSACTION_CONTROL",
  MULTIPLE_STATEMENTS: "DATABASE_TRANSACTION_MULTIPLE_STATEMENTS",
  SESSION_STATE: "DATABASE_TRANSACTION_SESSION_STATE",
  MALFORMED: "DATABASE_TRANSACTION_MALFORMED",
};

type QueryConfig = { text: string; values?: unknown[]; query_timeout?: number };

/** Subconjunto do `pg.PoolClient` usado no ping e nas transações. */
export interface PoolClientLike {
  query(config: QueryConfig): Promise<QueryResult>;
  /** Com erro (ou `true`), o pool descarta a conexão em vez de reaproveitá-la. */
  release(error?: Error | boolean): void;
  /** Ausentes só nos dublês de teste. */
  on?(event: "error", listener: (error: Error) => void): unknown;
  off?(event: "error", listener: (error: Error) => void): unknown;
}

/** Subconjunto do `pg.Pool` usado aqui; permite pool falso nos testes. */
export interface PoolLike {
  query(config: QueryConfig): Promise<QueryResult>;
  connect(): Promise<PoolClientLike>;
  end(): Promise<void>;
  on(event: "error", listener: (error: Error) => void): unknown;
}

export interface DatabaseLogger {
  error(object: Record<string, unknown>, message: string): void;
}

/** Erros de rede do Node que indicam banco inacessível. */
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "EPIPE",
]);

/**
 * SQLSTATE de indisponibilidade: classe 08 (conexão), 53 (recursos), 57P0x
 * (servidor encerrando/reiniciando) e 28 (credenciais inválidas — o banco
 * não é utilizável pela API; o motivo detalhado fica só no SQLSTATE).
 */
function isUnavailableSqlState(sqlState: string): boolean {
  return /^(08|53|28)/.test(sqlState) || /^57P0[1-4]$/.test(sqlState);
}

function sqlStateOf(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? code : undefined;
}

/** Converte qualquer erro do driver num erro seguro da aplicação. */
export function toDatabaseError(error: unknown): DatabaseUnavailableError | DatabaseQueryError {
  if (error instanceof DatabaseUnavailableError || error instanceof DatabaseQueryError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : "";
  if (typeof code === "string" && NETWORK_ERROR_CODES.has(code)) {
    return new DatabaseUnavailableError(code);
  }
  // Mensagens fixas do `pg` (não contêm dados): timeout de conexão/consulta e conexão encerrada.
  if (/timeout exceeded when trying to connect|Connection terminated|connection timeout/i.test(message)) {
    return new DatabaseUnavailableError("timeout");
  }
  if (/Query read timeout/i.test(message)) {
    return new DatabaseUnavailableError("query timeout");
  }
  if (/Cannot use a pool after calling end/i.test(message)) {
    return new DatabaseUnavailableError("pool closed");
  }
  const sqlState = sqlStateOf(error);
  if (sqlState && isUnavailableSqlState(sqlState)) {
    return new DatabaseUnavailableError(`SQLSTATE ${sqlState}`, sqlState);
  }
  return new DatabaseQueryError(sqlState);
}

/** Opções de TLS derivadas de DATABASE_TLS (compartilhadas pelo pool e pelo runner de migrations). */
export function tlsOptions(config: Pick<DatabaseConfig, "tls" | "tlsCaFile">): pg.PoolConfig["ssl"] {
  if (config.tls === "disable") return false;
  if (config.tls === "verify") {
    // Verifica cadeia e nome do host. Nunca rejectUnauthorized: false.
    return {
      rejectUnauthorized: true,
      ...(config.tlsCaFile ? { ca: readFileSync(config.tlsCaFile, "utf8") } : {}),
    };
  }
  return undefined;
}

/** Opções do `pg.Pool` derivadas do ApiConfig (sem nenhum valor fixo de credencial). */
export function buildPoolConfig(config: DatabaseConfig): pg.PoolConfig {
  return {
    connectionString: config.url.reveal(),
    max: config.poolMax,
    connectionTimeoutMillis: config.connectTimeoutMs,
    idleTimeoutMillis: config.idleTimeoutMs,
    statement_timeout: config.statementTimeoutMs,
    // Margem sobre o statement_timeout: o servidor cancela primeiro; o cliente cobre rede travada.
    query_timeout: config.statementTimeoutMs + 1_000,
    application_name: SERVICE_NAME,
    ssl: tlsOptions(config),
  };
}

export interface CreateDatabaseOptions {
  logger: DatabaseLogger;
  /** Substitui o `pg.Pool` real (testes). */
  createPool?: (poolConfig: pg.PoolConfig) => PoolLike;
}

export function createPostgresDatabase(config: DatabaseConfig, options: CreateDatabaseOptions): Database {
  const poolConfig = buildPoolConfig(config);
  const pool = options.createPool ? options.createPool(poolConfig) : (new pg.Pool(poolConfig) as unknown as PoolLike);

  // Sem este listener, um erro numa conexão ociosa (ex.: banco reiniciou) derruba o processo.
  pool.on("error", (error) => {
    options.logger.error({ err: toDatabaseError(error) }, "postgres idle connection error");
  });

  let closing: Promise<void> | null = null;

  /**
   * Transação em andamento no contexto assíncrono atual (do callback de
   * `transaction`). Por instância: outro `Database` não é afetado. `active`
   * vira false ao fim, então continuações soltas do callback que rodarem
   * depois não ficam presas à regra.
   */
  const transactionScope = new AsyncLocalStorage<TransactionState>();

  /** Transação ativa no contexto atual; marcada como falha (nunca confirma) quando há uso indevido. */
  function rejectInsideTransaction(code: DatabaseTransactionErrorCode): void {
    const store = transactionScope.getStore();
    if (!store?.active) return;
    store.failed = true;
    throw new DatabaseTransactionError(code);
  }

  async function run<Row extends QueryResultRow>(text: string, values?: unknown[]) {
    if (closing) throw new DatabaseUnavailableError("pool closed");
    // Dentro do callback, `db.query` sairia da transação (outra conexão, sem atomicidade).
    rejectInsideTransaction("DATABASE_TRANSACTION_POOL_QUERY");
    // Autocommit no pool: nada de controle de transação nem de estado que sobreviva na conexão.
    const rejection = inspectStatement(text, "pool");
    if (rejection) throw new DatabaseStatementError(`DATABASE_STATEMENT_${rejection}`);
    try {
      const result = await pool.query({ text, ...(values ? { values } : {}) });
      return result as QueryResult<Row>;
    } catch (error) {
      throw toDatabaseError(error);
    }
  }

  /**
   * Obtém uma conexão do pool em até `timeoutMs`.
   *
   * O `pg-pool` não permite cancelar uma aquisição pendente; ele próprio a
   * encerra ao atingir `connectionTimeoutMillis` (destruindo o socket). Ao
   * estourar o prazo aqui, a espera é abandonada, mas o resultado tardio é
   * tratado: conexão que chegar depois volta ao pool; erro tardio é absorvido
   * (sem rejeição não tratada). Nada fica pendente além desse limite do pool.
   */
  function acquireWithin(timeoutMs: number): Promise<PoolClientLike> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        settled = true;
        reject(new DatabaseUnavailableError("health check timeout"));
      }, timeoutMs);

      pool.connect().then(
        (client) => {
          if (settled) {
            client.release();
            return;
          }
          settled = true;
          clearTimeout(timer);
          resolve(client);
        },
        (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(toDatabaseError(error));
        },
      );
    });
  }

  /**
   * `SELECT 1` com prazo TOTAL (`healthTimeoutMs`) cobrindo aquisição da
   * conexão + consulta. Antes, `pool.query` somava `connectionTimeoutMillis`
   * (aquisição) ao `query_timeout` (consulta), chegando a ~7s.
   */
  async function ping(): Promise<void> {
    if (closing) throw new DatabaseUnavailableError("pool closed");
    const deadline = Date.now() + config.healthTimeoutMs;
    const client = await acquireWithin(config.healthTimeoutMs);

    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      client.release();
      throw new DatabaseUnavailableError("health check timeout");
    }

    const unguard = guardReserved(client);
    try {
      // O próprio driver aplica o restante do prazo à consulta.
      await client.query({ text: "SELECT 1", query_timeout: remaining });
      unguard();
      client.release();
    } catch (error) {
      // Conexão que falhou ou estourou o prazo pode estar inconsistente: descarta.
      unguard();
      client.release(error instanceof Error ? error : true);
      throw toDatabaseError(error);
    }
  }

  /**
   * Ouve `error` enquanto a conexão está reservada. O `pg-pool` só ouve as ociosas: sem isto, uma conexão que cai
   * no meio de uma transação vira exceção não tratada e derruba o processo. A consulta em andamento (ou a próxima)
   * já falha por conta própria. Devolve quem deixa de ouvir, para chamar logo antes de `release`.
   */
  function guardReserved(client: PoolClientLike): () => void {
    const listener = (error: Error) => options.logger.error({ err: toDatabaseError(error) }, "postgres reserved connection error");
    client.on?.("error", listener);
    return () => void client.off?.("error", listener);
  }

  /** ROLLBACK após falha. Se o próprio ROLLBACK falhar, registra (sanitizado) e devolve false. */
  async function rollbackQuietly(client: PoolClientLike): Promise<boolean> {
    try {
      await client.query({ text: "ROLLBACK" });
      return true;
    } catch (error) {
      options.logger.error({ err: toDatabaseError(error) }, "postgres transaction rollback failed");
      return false;
    }
  }

  /**
   * Conexão dedicada: BEGIN → work(tx) → COMMIT, ou ROLLBACK se `work` lançar.
   *
   * Devolução da conexão (sempre, no `finally`, exatamente uma vez):
   * - estado conhecido e limpo (COMMIT ou ROLLBACK concluídos) → `release()`;
   * - estado incerto (falha no BEGIN, no COMMIT ou no ROLLBACK) → `release(true)`:
   *   o pool DESCARTA a conexão em vez de reaproveitá-la.
   */
  async function transaction<T>(work: (tx: DatabaseTransaction) => Promise<T>): Promise<T> {
    if (closing) throw new DatabaseUnavailableError("pool closed");
    // Aninhamento não é suportado: seria outra conexão, sem atomicidade com a externa
    // (e, com o pool cheio, a externa esperaria por uma conexão que ela mesma segura).
    rejectInsideTransaction("DATABASE_TRANSACTION_NESTED");

    let client: PoolClientLike;
    try {
      client = await pool.connect();
    } catch (error) {
      throw toDatabaseError(error);
    }

    const unguard = guardReserved(client);
    const state: TransactionState = { active: true, failed: false };
    /** Consultas da transação ainda em andamento (inclusive as que o callback não aguardou). */
    const pending = new Set<Promise<unknown>>();
    let discard = false;
    try {
      try {
        await client.query({ text: "BEGIN" });
      } catch (error) {
        discard = true;
        throw toDatabaseError(error);
      }

      const tx: DatabaseTransaction = {
        query<Row extends QueryResultRow>(text: string, values?: unknown[]) {
          if (!state.active) return Promise.reject(new DatabaseTransactionError("DATABASE_TRANSACTION_CLOSED"));
          const rejection = inspectTransactionStatement(text);
          if (rejection) {
            // Uso indevido nunca termina em COMMIT, mesmo que o callback absorva o erro.
            state.failed = true;
            return Promise.reject(new DatabaseTransactionError(STATEMENT_REJECTION_CODES[rejection]));
          }
          const operation = (async () => {
            try {
              return (await client.query({ text, ...(values ? { values } : {}) })) as QueryResult<Row>;
            } catch (error) {
              // No PostgreSQL, qualquer erro aborta a transação inteira (25P02 daqui em diante).
              state.failed = true;
              throw toDatabaseError(error);
            }
          })();
          pending.add(operation);
          operation.then(
            () => pending.delete(operation),
            () => pending.delete(operation),
          );
          return operation;
        },
      };

      let result: T;
      try {
        result = await transactionScope.run(state, () => work(tx));
      } catch (error) {
        state.active = false;
        if (!(await rollbackQuietly(client))) discard = true;
        // Erro ORIGINAL do callback, mesmo que o ROLLBACK tenha falhado (registrado acima).
        throw error;
      }
      state.active = false;
      // O callback pode ter retornado sem aguardar alguma consulta: a decisão entre
      // COMMIT e ROLLBACK só é tomada depois que todas terminarem (nenhuma nova começa).
      await Promise.allSettled([...pending]);

      if (state.failed) {
        // Erro de consulta (ou uso indevido) absorvido pelo callback: o PostgreSQL
        // transformaria o COMMIT em ROLLBACK silencioso. Desfaz e avisa.
        if (!(await rollbackQuietly(client))) discard = true;
        throw new DatabaseTransactionError("DATABASE_TRANSACTION_ABORTED");
      }

      let commit: QueryResult & { command?: unknown };
      try {
        commit = await client.query({ text: "COMMIT" });
      } catch (error) {
        // A conexão não volta ao pool. Só a recusa explícita do servidor prova que nada foi confirmado.
        discard = true;
        const state = sqlStateOf(error);
        throw state !== undefined && COMMIT_REFUSED_SQL_STATE.test(state) ? toDatabaseError(error) : new DatabaseCommitUncertainError(state);
      }
      // Última defesa: o servidor respondeu ROLLBACK ao COMMIT (transação já abortada).
      if (commit.command === "ROLLBACK") throw new DatabaseTransactionError("DATABASE_TRANSACTION_ABORTED");
      return result;
    } finally {
      state.active = false;
      unguard();
      if (discard) client.release(true);
      else client.release();
    }
  }

  return {
    query: (text, values) => run(text, values),
    transaction,
    ping,
    close() {
      closing ??= pool.end().catch((error: unknown) => {
        options.logger.error({ err: toDatabaseError(error) }, "postgres pool close failed");
      });
      return closing;
    },
  };
}
