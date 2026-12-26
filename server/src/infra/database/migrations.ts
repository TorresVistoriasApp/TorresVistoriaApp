import { mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runner, type RunnerOption } from "node-pg-migrate";
import pg from "pg";
import type { MigrationDatabaseConfig } from "../../config/env.ts";
import { tlsOptions } from "./postgres.ts";

/**
 * Migrations SQL versionadas do PostgreSQL independente (node-pg-migrate 9.0.0).
 *
 * Regras:
 * - Execução SEMPRE explícita (`npm run api:migrate`); nunca no startup da API.
 * - Nesta fase, o único destino aceito é um PostgreSQL LOCAL. Não existe opção
 *   para desligar essa proteção.
 * - P1.5.1: conexão PRÓPRIA (`MIGRATION_DATABASE_URL`, papel dono da estrutura), validada por
 *   `loadMigrationConfig`. A API nunca a usa, e ela nunca recorre à `DATABASE_URL` da API.
 *   (Uma `DatabaseConfig` também é aceita aqui por ter os mesmos campos: é o que os testes de
 *   integração usam ao migrar um banco temporário com o papel de teste.)
 * - Bloqueio consultivo (advisory lock) contra execução simultânea, checagem de
 *   ordem e uma transação por migration.
 */

/** `server/migrations`, a partir de src/ ou dist/ (mesma profundidade). */
export const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../migrations");

export const MIGRATIONS_SCHEMA = "public";
export const MIGRATIONS_TABLE = "pgmigrations";

/** Hosts aceitos. Qualquer outro (inclusive outros IPs de loopback) é recusado. */
export const LOCAL_DATABASE_HOSTS: ReadonlySet<string> = new Set(["localhost", "127.0.0.1", "::1"]);

/**
 * Parâmetros que, na URL, o driver `pg` usa para trocar o host de destino
 * (ex.: `postgresql://u@localhost/db?host=remoto`). São sempre recusados.
 */
const HOST_OVERRIDE_PARAMS = ["host", "hostaddr", "service"];

export class MigrationTargetError extends Error {
  constructor(reason: string) {
    super(`Migrations recusadas: ${reason}`);
    this.name = "MigrationTargetError";
  }
}

export interface LocalDatabaseTarget {
  host: string;
  port: number;
  database: string;
}

/**
 * Garante que a conexão de migrations aponta para um PostgreSQL local. Na dúvida, recusa.
 * As mensagens nunca incluem a URL, usuário ou senha.
 */
export function assertLocalDatabaseTarget(config: MigrationDatabaseConfig | null): LocalDatabaseTarget {
  if (!config) {
    throw new MigrationTargetError("a conexão de migrations (MIGRATION_DATABASE_URL) não está configurada.");
  }

  let url: URL;
  try {
    url = new URL(config.url.reveal());
  } catch {
    throw new MigrationTargetError("a URL de conexão de migrations é inválida.");
  }

  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new MigrationTargetError("a URL de conexão de migrations não é uma URL PostgreSQL.");
  }

  // WHATWG devolve IPv6 entre colchetes: [::1] → ::1.
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1").toLowerCase();
  if (!LOCAL_DATABASE_HOSTS.has(host)) {
    throw new MigrationTargetError(
      "o destino não é local. Nesta fase só são aceitos localhost, 127.0.0.1 ou ::1.",
    );
  }

  const overrides = HOST_OVERRIDE_PARAMS.filter((name) => url.searchParams.has(name));
  if (overrides.length > 0) {
    throw new MigrationTargetError(
      `a URL de conexão de migrations contém parâmetros que podem redirecionar o destino (${overrides.join(", ")}).`,
    );
  }

  const database = decodeURIComponent(url.pathname.replace(/^\//, ""));
  if (!database || database.includes("/")) {
    throw new MigrationTargetError("a URL de conexão de migrations não indica um banco de dados.");
  }

  return { host, port: url.port ? Number(url.port) : 5432, database };
}

/** Config do cliente de migrations (conexão própria, nunca a da API). */
export function buildMigrationClientConfig(config: MigrationDatabaseConfig): pg.ClientConfig {
  return {
    connectionString: config.url.reveal(),
    ssl: tlsOptions(config),
    application_name: "torres-api-migrate",
    connectionTimeoutMillis: config.connectTimeoutMs,
    // Sem statement_timeout: DDL de migration pode legitimamente passar dos 15 s da API.
  };
}

export type MigrationDirection = "up" | "down";

export interface MigrationLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** Opções fixas do runner. Bloqueio, ordem e transação nunca são relaxados. */
export function buildRunnerOptions(input: {
  dbClient: pg.ClientBase;
  direction: MigrationDirection;
  count?: number;
  dir?: string;
  logger: MigrationLogger;
}): RunnerOption {
  return {
    dbClient: input.dbClient,
    dir: input.dir ?? MIGRATIONS_DIR,
    direction: input.direction,
    ...(input.count !== undefined ? { count: input.count } : {}),
    migrationsTable: MIGRATIONS_TABLE,
    migrationsSchema: MIGRATIONS_SCHEMA,
    createSchema: false,
    createMigrationsSchema: false,
    checkOrder: true,
    noLock: false,
    advisoryLockMode: "fail",
    // Uma transação por migration (o padrão da 9.0.0 é uma única para todas).
    singleTransaction: false,
    decamelize: false,
    verbose: false,
    logger: {
      debug: () => undefined,
      info: (message: string) => input.logger.info(scrubRunnerMessage(message)),
      warn: (message: string) => input.logger.warn(scrubRunnerMessage(message)),
      error: (message: string) => input.logger.error(scrubRunnerMessage(message)),
    },
  };
}

/**
 * Mensagens do runner citam nomes de migration (prefixo de 17 dígitos), que a
 * sanitização geral mascararia como "número longo". Aqui só se removem
 * credenciais de URL e segredos em chave=valor, e o texto é truncado.
 */
export function scrubRunnerMessage(message: unknown): string {
  const text = String(message)
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[REDACTED]@")
    .replace(/\b(password|senha|secret|token)\b\s*[=:]\s*\S+/gi, "$1=[REDACTED]");
  return text.length > 300 ? `${text.slice(0, 300)}…[truncated]` : text;
}

export interface RunMigrationsOptions {
  config: MigrationDatabaseConfig | null;
  direction: MigrationDirection;
  /** Quantidade de migrations. Em `down`, o padrão é 1 (nunca "todas"). */
  count?: number;
  logger: MigrationLogger;
  /** Diretório alternativo (testes). */
  dir?: string;
  /** Fábrica do cliente (testes). */
  createClient?: (clientConfig: pg.ClientConfig) => pg.Client;
}

export interface MigrationRunResult {
  target: LocalDatabaseTarget;
  migrations: string[];
}

/** Executa migrations depois de verificar o destino. Nada conecta antes da verificação. */
export async function runMigrations(options: RunMigrationsOptions): Promise<MigrationRunResult> {
  const target = assertLocalDatabaseTarget(options.config);
  const count = options.direction === "down" ? (options.count ?? 1) : options.count;
  if (count !== undefined && (!Number.isInteger(count) || count < 1)) {
    throw new MigrationTargetError("--count deve ser um inteiro positivo.");
  }

  const createClient = options.createClient ?? ((clientConfig) => new pg.Client(clientConfig));
  const client = createClient(buildMigrationClientConfig(options.config!));
  await client.connect();
  try {
    const applied = await runner(
      buildRunnerOptions({
        dbClient: client,
        direction: options.direction,
        ...(count !== undefined ? { count } : {}),
        ...(options.dir ? { dir: options.dir } : {}),
        logger: options.logger,
      }),
    );
    return { target, migrations: applied.map((migration) => migration.name) };
  } finally {
    await client.end();
  }
}

export interface MigrationStatusEntry {
  name: string;
  appliedAt: string | null;
}

export interface MigrationStatus {
  target: LocalDatabaseTarget;
  entries: MigrationStatusEntry[];
  /** Registradas no banco mas sem arquivo correspondente. */
  orphans: string[];
}

/** Lista os arquivos de migration (`<17 dígitos>_<nome>.sql`) em ordem. */
export async function listMigrationFiles(dir = MIGRATIONS_DIR): Promise<string[]> {
  const files = await readdir(dir);
  return files
    .filter((file) => file.endsWith(".sql") && !file.startsWith("."))
    .map((file) => file.replace(/\.sql$/, ""))
    .sort();
}

/** Somente leitura: arquivos × histórico (`public.pgmigrations`). Não usa o lock. */
export async function getMigrationStatus(options: {
  config: MigrationDatabaseConfig | null;
  dir?: string;
  createClient?: (clientConfig: pg.ClientConfig) => pg.Client;
}): Promise<MigrationStatus> {
  const target = assertLocalDatabaseTarget(options.config);
  const files = await listMigrationFiles(options.dir);
  const createClient = options.createClient ?? ((clientConfig) => new pg.Client(clientConfig));
  const client = createClient(buildMigrationClientConfig(options.config!));
  await client.connect();
  try {
    const exists = await client.query<{ exists: boolean }>(
      "SELECT to_regclass($1) IS NOT NULL AS exists",
      [`${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}`],
    );
    const applied = new Map<string, string>();
    if (exists.rows[0]?.exists) {
      const rows = await client.query<{ name: string; run_on: Date }>(
        `SELECT name, run_on FROM ${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE} ORDER BY id`,
      );
      for (const row of rows.rows) applied.set(row.name, row.run_on.toISOString());
    }
    return {
      target,
      entries: files.map((name) => ({ name, appliedAt: applied.get(name) ?? null })),
      orphans: [...applied.keys()].filter((name) => !files.includes(name)),
    };
  } finally {
    await client.end();
  }
}

const MIGRATION_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{2,60}$/;

/**
 * Prefixo (UTC, 17 dígitos) de uma migration nova: agora, ou 1 ms depois da última se ela estiver no futuro.
 * Sem isso, uma migration criada "antes" da última já aplicada seria recusada pela checagem de ordem.
 */
export function nextMigrationPrefix(existing: readonly string[], now: Date): string {
  let next = now.getTime();
  for (const name of existing) {
    const parts = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{3})_/.exec(name);
    const time = parts ? Date.parse(`${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}:${parts[5]}:${parts[6]}.${parts[7]}Z`) : NaN;
    if (Number.isNaN(time)) throw new MigrationTargetError("há um arquivo de migration sem prefixo UTC válido de 17 dígitos.");
    next = Math.max(next, time + 1);
  }
  return new Date(next).toISOString().replace(/\D/g, "");
}

/** Cria `server/migrations/<YYYYMMDDHHmmssSSS>_<nome>.sql` com os marcadores Up/Down. Não acessa banco. */
export async function createMigrationFile(name: string, dir = MIGRATIONS_DIR, now = new Date()): Promise<string> {
  if (!MIGRATION_NAME_PATTERN.test(name)) {
    throw new MigrationTargetError(
      "nome inválido: use 3 a 61 caracteres minúsculos, dígitos, '-' ou '_' (ex.: add-sessions-product).",
    );
  }
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, `${nextMigrationPrefix(await listMigrationFiles(dir), now)}_${name}.sql`);
  // `wx`: nunca sobrescreve um arquivo existente.
  await writeFile(file, "-- Up Migration\n\n-- Down Migration\n", { encoding: "utf8", flag: "wx" });
  return file;
}
