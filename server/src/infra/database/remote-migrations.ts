import { createHash, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { runner } from "node-pg-migrate";
import pg from "pg";
import { MIGRATION_OWNER_ROLE, type RemoteMigrationConfig } from "../../config/env.ts";
import { loadVerifiedMigrations, type MigrationManifestEntry, type MigrationSnapshot } from "./migration-manifest.ts";
import { buildRunnerOptions, MIGRATIONS_DIR, MIGRATIONS_SCHEMA, MIGRATIONS_TABLE } from "./migrations.ts";

/**
 * Migrations em PostgreSQL REMOTO (production). Comando próprio (`migrate:remote`), separado do local, cuja
 * proteção (`assertLocalDatabaseTarget`) não muda. Só `status` e `up`: `down` não existe aqui.
 *
 * `up` executa exatamente o plano confirmado, mesmo que algo mude no meio do caminho:
 * 1. os arquivos são lidos UMA vez, conferidos com o manifesto SHA-256 e executados dessa cópia em memória;
 * 2. a trava consultiva do runner é obtida ANTES de ler o histórico e mantida até o fim da sessão: outra execução
 *    (local ou remota) não altera o histórico depois da conferência;
 * 3. destino, papel e grupos são conferidos numa transação READ ONLY;
 * 4. o plano é recalculado e comparado com o confirmado;
 * 5. cada migration roda sozinha, pelo nome, e só depois de reconferir o histórico.
 *
 * Erros e mensagens nunca trazem URL, usuário, senha nem texto do driver: só categoria, SQLSTATE e nomes de migration.
 */

/** Trava usada pelo node-pg-migrate (PG_MIGRATE_LOCK_ID). Travas de sessão são cumulativas: o runner a obtém de novo. */
export const MIGRATION_LOCK_KEY = "7241865325823964";

export const REQUIRED_GROUPS: readonly string[] = Object.freeze(["torres_runtime", "torres_maintenance", "torres_laudo_verifier", "torres_auth_maintenance"]);
const LAUDO_VERIFIER_GROUP = "torres_laudo_verifier";

export type RemoteTargetReason =
  | "verification_failed"
  | "wrong_database"
  | "wrong_role"
  | "not_database_owner"
  | "admin_attributes"
  | "admin_membership"
  | "missing_group"
  | "unsafe_group"
  | "cannot_set_laudo_verifier";

export class RemoteMigrationError extends Error {
  readonly reasons: readonly RemoteTargetReason[];

  constructor(message: string, reasons: readonly RemoteTargetReason[] = []) {
    super(`Migrations remotas recusadas: ${message}`);
    this.name = "RemoteMigrationError";
    this.reasons = [...reasons];
  }
}

/** Uma migration falhou: as anteriores (`applied`) ficaram gravadas. */
export class RemoteMigrationFailedError extends Error {
  readonly applied: readonly string[];

  constructor(migration: string, applied: readonly string[], error: unknown) {
    super(
      `Falha ao aplicar ${migration} (${safeErrorCode(error)}); a transação dela não foi confirmada. ` +
        `Aplicadas antes dela nesta execução: ${applied.length === 0 ? "nenhuma" : applied.join(", ")}. Execute status antes de tentar de novo.`,
    );
    this.name = "RemoteMigrationFailedError";
    this.applied = [...applied];
  }
}

/** SQLSTATE ou código do Node (ex.: ECONNREFUSED). Nunca a mensagem, que pode citar usuário, host ou valores. */
export function safeErrorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{3,64}$/.test(code) ? `código ${code}` : "sem código";
}

export interface RemoteMigrationClient {
  connect(): Promise<unknown>;
  /** `command`: comando que o servidor confirmou (ex.: um COMMIT de transação abortada responde ROLLBACK). */
  query(text: string, values?: unknown[]): Promise<{ rows: Array<Record<string, unknown>>; command?: string }>;
  end(): Promise<unknown>;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/** PEM da CA. Vazio ou inválido é recusado aqui: o Node poderia recorrer às CAs públicas do sistema. */
function readCa(file: string): string {
  try {
    const pem = readFileSync(file, "utf8");
    void new X509Certificate(pem);
    return pem;
  } catch {
    throw new RemoteMigrationError("o arquivo de MIGRATION_DATABASE_TLS_CA_FILE não pôde ser lido ou não contém um certificado PEM.");
  }
}

export function buildRemoteClientConfig(config: RemoteMigrationConfig): pg.ClientConfig {
  return {
    host: config.host,
    port: config.port,
    database: config.database,
    user: config.user.reveal(),
    password: config.password.reveal(),
    ssl: { rejectUnauthorized: true, ca: readCa(config.tlsCaFile) },
    application_name: "torres-api-migrate-remote",
    connectionTimeoutMillis: config.connectTimeoutMs,
    lock_timeout: config.lockTimeoutMs,
    keepAlive: true,
    // Sem statement_timeout, como no runner local: DDL legítimo pode demorar.
  };
}

/** Uma instrução, só catálogo. $1 banco esperado · $2 papel dono · $3 grupos · $4 grupo do laudo. */
export const REMOTE_TARGET_CHECK_SQL = `WITH me AS (
  SELECT r.* FROM pg_catalog.pg_roles r WHERE r.rolname = current_user
), grp AS (
  SELECT r.* FROM pg_catalog.pg_roles r WHERE r.rolname = ANY ($3::text[])
)
SELECT
  (pg_catalog.current_database() = $1) AS database_matches,
  (session_user = $2 AND current_user = $2) AS role_matches,
  EXISTS (SELECT 1 FROM pg_catalog.pg_database d, me WHERE d.datname = pg_catalog.current_database() AND d.datdba = me.oid) AS owns_database,
  COALESCE((SELECT rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication FROM me), true) AS admin_attributes,
  EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r, me
     WHERE r.oid <> me.oid AND pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')
       AND (r.rolsuper OR r.rolbypassrls OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication
            OR (pg_catalog.starts_with(r.rolname, 'pg_') AND r.rolname <> 'pg_database_owner'))
  ) AS admin_membership,
  (SELECT count(*) FROM grp)::int AS groups_found,
  EXISTS (SELECT 1 FROM grp WHERE rolcanlogin OR rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication) AS unsafe_group,
  COALESCE((SELECT pg_catalog.pg_has_role(current_user, grp.oid, 'SET') FROM grp WHERE grp.rolname = $4), false) AS can_set_laudo_verifier`;

const CHECK_BOOLEANS = ["database_matches", "role_matches", "owns_database", "admin_attributes", "admin_membership", "unsafe_group", "can_set_laudo_verifier"] as const;

/** Motivos de recusa (vazio = aprovado). Formato inesperado é `verification_failed`: falta de prova nunca aprova. */
export function evaluateRemoteTarget(rows: ReadonlyArray<Record<string, unknown>>): RemoteTargetReason[] {
  const row = rows[0];
  if (rows.length !== 1 || !row || CHECK_BOOLEANS.some((name) => typeof row[name] !== "boolean") || !Number.isInteger(row.groups_found)) {
    return ["verification_failed"];
  }
  const reasons: RemoteTargetReason[] = [];
  if (!row.database_matches) reasons.push("wrong_database");
  if (!row.role_matches) reasons.push("wrong_role");
  if (!row.owns_database) reasons.push("not_database_owner");
  if (row.admin_attributes) reasons.push("admin_attributes");
  if (row.admin_membership) reasons.push("admin_membership");
  if (row.groups_found !== REQUIRED_GROUPS.length) reasons.push("missing_group");
  if (row.unsafe_group) reasons.push("unsafe_group");
  if (!row.can_set_laudo_verifier) reasons.push("cannot_set_laudo_verifier");
  return reasons;
}

export interface RemoteMigrationPlan {
  /** SHA-256 do destino e das pendentes (nome e conteúdo, em ordem): é o que se confirma no `up`. */
  readonly id: string;
  readonly applied: readonly string[];
  readonly pending: readonly MigrationSnapshot[];
}

export function remotePlanId(target: Pick<RemoteMigrationConfig, "host" | "port" | "database">, pending: readonly MigrationManifestEntry[]): string {
  const canonical = JSON.stringify(["torres-migration-plan-v1", target.host, target.port, target.database, pending.map(({ name, sha256 }) => [name, sha256])]);
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

/** O histórico precisa ser exatamente o começo da lista de arquivos: sem órfã, lacuna ou ordem trocada. */
function buildPlan(config: RemoteMigrationConfig, files: readonly MigrationSnapshot[], applied: readonly string[]): RemoteMigrationPlan {
  const mismatch = applied.findIndex((name, index) => name !== files[index]?.name);
  if (mismatch !== -1) {
    throw new RemoteMigrationError(`o histórico do banco não corresponde aos arquivos a partir da posição ${mismatch + 1}. Investigue antes de prosseguir.`);
  }
  const pending = files.slice(applied.length);
  return { id: remotePlanId(config, pending), applied, pending };
}

async function readHistory(client: RemoteMigrationClient): Promise<string[]> {
  const table = `${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}`;
  const exists = await client.query("SELECT pg_catalog.to_regclass($1) IS NOT NULL AS exists", [table]);
  if (exists.rows[0]?.exists === false) return [];
  if (exists.rows[0]?.exists !== true) throw new RemoteMigrationError("não foi possível ler o histórico de migrations.");
  // Mesma ordem usada pelo runner.
  const history = await client.query(`SELECT name FROM ${table} ORDER BY run_on, id`);
  return history.rows.map((row) => String(row.name));
}

/** Confere destino e papel e calcula o plano, tudo numa transação READ ONLY (o próprio servidor recusa escrita). */
async function inspectTarget(client: RemoteMigrationClient, config: RemoteMigrationConfig, files: readonly MigrationSnapshot[]): Promise<RemoteMigrationPlan> {
  await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
  const check = await client.query(REMOTE_TARGET_CHECK_SQL, [config.database, MIGRATION_OWNER_ROLE, [...REQUIRED_GROUPS], LAUDO_VERIFIER_GROUP]);
  const reasons = evaluateRemoteTarget(check.rows);
  if (reasons.length > 0) {
    throw new RemoteMigrationError(`o destino ou o papel não atende aos requisitos (${reasons.join(", ")}). Ver docs/backend-database-roles.md.`, reasons);
  }
  const plan = buildPlan(config, files, await readHistory(client));
  await client.query("ROLLBACK");
  return plan;
}

export interface RemoteMigrationOptions {
  config: RemoteMigrationConfig;
  /** Substituíveis nos testes. */
  loadMigrations?: () => Promise<MigrationSnapshot[]>;
  createClient?: (clientConfig: pg.ClientConfig) => RemoteMigrationClient;
  /** Diretório listado pelo runner (só o nome dos arquivos; o conteúdo vem da memória). */
  dir?: string;
}

interface RemoteSessionSettings {
  /** Só prazos e nome da sessão: destino, credencial e TLS vêm sempre de `buildRemoteClientConfig`. */
  client?: Pick<pg.ClientConfig, "application_name" | "statement_timeout" | "idle_in_transaction_session_timeout">;
  /** Erros do chamador, cuja mensagem já é segura. Qualquer outro vira só um código. */
  isKnownError?: (error: unknown) => boolean;
}

/** Arquivos conferidos → conexão → `work` → encerramento (que libera a trava e desfaz transação aberta). */
async function withRemoteClient<T>(
  options: RemoteMigrationOptions,
  work: (client: RemoteMigrationClient, files: MigrationSnapshot[]) => Promise<T>,
  session: RemoteSessionSettings = {},
): Promise<T> {
  const files = await (options.loadMigrations ?? (() => loadVerifiedMigrations()))();
  const clientConfig = { ...buildRemoteClientConfig(options.config), ...session.client };
  const client = options.createClient ? options.createClient(clientConfig) : (new pg.Client(clientConfig) as unknown as RemoteMigrationClient);
  // Sem listener, a queda da conexão derrubaria o processo com a mensagem original do driver.
  client.on("error", () => undefined);
  try {
    try {
      await client.connect();
    } catch (error) {
      throw new RemoteMigrationError(`não foi possível conectar com TLS verificado (${safeErrorCode(error)}).`);
    }
    return await work(client, files);
  } catch (error) {
    if (error instanceof RemoteMigrationError || error instanceof RemoteMigrationFailedError || session.isKnownError?.(error)) throw error;
    throw new RemoteMigrationError(`falha ao consultar o banco (${safeErrorCode(error)}).`);
  } finally {
    await client.end().catch(() => undefined);
  }
}

async function acquireMigrationLock(client: RemoteMigrationClient): Promise<void> {
  const lock = await client.query("SELECT pg_catalog.pg_try_advisory_lock($1::bigint) AS locked", [MIGRATION_LOCK_KEY]);
  if (lock.rows[0]?.locked !== true) throw new RemoteMigrationError("outra execução de migrations está em andamento neste banco.");
}

/**
 * Sessão para outros comandos remotos (server/src/admin-remote.ts), com as MESMAS garantias de `up`: manifesto, TLS,
 * destino, papel e grupos conferidos, e nenhuma migration pendente. `exclusive` mantém a trava das migrations até o fim
 * da sessão: nenhuma migration nem outro comando que escreve roda ao mesmo tempo.
 */
export async function withVerifiedRemoteSession<T>(
  options: RemoteMigrationOptions & RemoteSessionSettings & { exclusive: boolean },
  work: (client: RemoteMigrationClient) => Promise<T>,
): Promise<T> {
  return withRemoteClient(
    options,
    async (client, files) => {
      if (options.exclusive) await acquireMigrationLock(client);
      const plan = await inspectTarget(client, options.config, files);
      if (plan.pending.length > 0) throw new RemoteMigrationError(`há ${plan.pending.length} migration(s) pendente(s). Aplique-as com migrate:remote antes.`);
      return work(client);
    },
    options,
  );
}

/** Somente leitura. */
export async function getRemoteMigrationStatus(options: RemoteMigrationOptions): Promise<RemoteMigrationPlan> {
  return withRemoteClient(options, (client, files) => inspectTarget(client, options.config, files));
}

const PLAN_ID_PATTERN = /^[0-9a-f]{64}$/;

export function assertPlanId(value: string | undefined): string {
  if (value === undefined || !PLAN_ID_PATTERN.test(value)) {
    throw new RemoteMigrationError("informe o identificador do plano mostrado por status (--plan <64 caracteres hexadecimais>).");
  }
  return value;
}

/** Bloco Up do texto em memória. Exige exatamente um marcador de cada, Up antes de Down e nada executável antes. */
export function upSqlOf(migration: MigrationSnapshot): string {
  const ups = [...migration.content.matchAll(/^[^\S\n]*--[\s-]*up\s+migration/gim)];
  const downs = [...migration.content.matchAll(/^[^\S\n]*--[\s-]*down\s+migration/gim)];
  const start = ups[0]?.index ?? -1;
  const end = downs[0]?.index ?? -1;
  if (ups.length !== 1 || downs.length !== 1 || start > end || migration.content.slice(0, start).trim() !== "") {
    throw new RemoteMigrationError(`a migration ${migration.name} não tem os marcadores Up e Down esperados.`);
  }
  return migration.content.slice(start, end);
}

/** Aplica UMA migration pelo runner (trava, ordem e transação próprias), com o SQL da memória. */
async function applyOne(client: RemoteMigrationClient, files: readonly MigrationSnapshot[], migration: MigrationSnapshot, dir: string): Promise<void> {
  const silent = () => undefined;
  const applied = await runner({
    ...buildRunnerOptions({
      dbClient: client as unknown as pg.ClientBase,
      direction: "up",
      count: 1,
      dir,
      // O runner registra o SQL e a mensagem do driver em erros: nada disso sai daqui.
      logger: { info: silent, warn: silent, error: silent },
    }),
    file: migration.name,
    // O runner só enxerga este nome no diretório; todo o conteúdo vem da cópia conferida.
    ignorePattern: `(?!${migration.name}\\.sql$).*`,
    migrationLoaderStrategies: [
      {
        extensions: [".sql"],
        loader: async () =>
          files.map((file) => {
            const sql = upSqlOf(file);
            const id = `${dir}/${file.name}.sql`;
            return { id, filePaths: [id], actions: { up: (pgm) => pgm.sql(sql), down: false } };
          }),
      },
    ],
  });
  if (applied.length !== 1 || applied[0]!.name !== migration.name) {
    throw new RemoteMigrationError(`a migration ${migration.name} não foi executada: o histórico ou o diretório mudou durante a execução.`);
  }
}

export interface RemoteMigrationResult {
  readonly applied: readonly string[];
}

/** Aplica exatamente o plano confirmado, ou nada. */
export async function runRemoteMigrations(options: RemoteMigrationOptions & { planId: string | undefined; onApplied?: (name: string) => void }): Promise<RemoteMigrationResult> {
  const confirmed = assertPlanId(options.planId);
  return withRemoteClient(options, async (client, files) => {
    await acquireMigrationLock(client);

    const plan = await inspectTarget(client, options.config, files);
    if (plan.id !== confirmed) throw new RemoteMigrationError("o plano atual é diferente do confirmado. Execute status e confira as pendentes de novo.");
    // Todos os marcadores conferidos antes da primeira escrita.
    for (const migration of plan.pending) upSqlOf(migration);

    const done: string[] = [];
    for (const migration of plan.pending) {
      const expected = [...plan.applied, ...done];
      const history = await readHistory(client);
      if (history.length !== expected.length || history.some((name, index) => name !== expected[index])) {
        throw new RemoteMigrationError(
          `o histórico do banco mudou durante a execução; interrompida antes de ${migration.name}. Aplicadas nesta execução: ${done.length === 0 ? "nenhuma" : done.join(", ")}.`,
        );
      }
      try {
        await applyOne(client, files, migration, options.dir ?? MIGRATIONS_DIR);
      } catch (error) {
        if (error instanceof RemoteMigrationError) throw error;
        throw new RemoteMigrationFailedError(migration.name, done, error);
      }
      done.push(migration.name);
      options.onApplied?.(migration.name);
    }
    return { applied: done };
  });
}
