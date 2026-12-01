import { readFileSync } from "node:fs";
import pg from "pg";
import type { DatabaseConfig } from "../../config/env.ts";
import { SERVICE_NAME } from "../../config/env.ts";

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

export interface Database {
  query<Row extends QueryResultRow = QueryResultRow>(text: string, values?: unknown[]): Promise<QueryResult<Row>>;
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

type QueryConfig = { text: string; values?: unknown[]; query_timeout?: number };

/** Subconjunto do `pg.PoolClient` usado no ping. */
export interface PoolClientLike {
  query(config: QueryConfig): Promise<QueryResult>;
  /** Com erro (ou `true`), o pool descarta a conexão em vez de reaproveitá-la. */
  release(error?: Error | boolean): void;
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

function tlsOptions(config: DatabaseConfig): pg.PoolConfig["ssl"] {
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

  async function run<Row extends QueryResultRow>(text: string, values?: unknown[]) {
    if (closing) throw new DatabaseUnavailableError("pool closed");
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

    try {
      // O próprio driver aplica o restante do prazo à consulta.
      await client.query({ text: "SELECT 1", query_timeout: remaining });
      client.release();
    } catch (error) {
      // Conexão que falhou ou estourou o prazo pode estar inconsistente: descarta.
      client.release(error instanceof Error ? error : true);
      throw toDatabaseError(error);
    }
  }

  return {
    query: (text, values) => run(text, values),
    ping,
    close() {
      closing ??= pool.end().catch((error: unknown) => {
        options.logger.error({ err: toDatabaseError(error) }, "postgres pool close failed");
      });
      return closing;
    },
  };
}
