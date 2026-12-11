import type pg from "pg";
// Imports pelo caminho a partir da raiz (`../../server/src`): a regra de lint do
// backend recusa `../src/...` (reservado para barrar código do frontend).
import { loadConfig, loadMigrationConfig, type ApiConfig, type MigrationDatabaseConfig } from "../../server/src/config/env.ts";
import {
  assertLocalDatabaseTarget,
  MigrationTargetError,
  type LocalDatabaseTarget,
  type MigrationStatus,
} from "../../server/src/infra/database/migrations.ts";
import { tlsOptions } from "../../server/src/infra/database/postgres.ts";
import { normalizeLoginEmail } from "../../server/src/modules/auth/login/login-service.ts";
import { InvalidPasswordInputError, MAX_PASSWORD_BYTES, type PasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";

/**
 * Seed de conta de DESENVOLVIMENTO (P1.4.3.4c.7). Só para o PostgreSQL local
 * `torres_dev`; nunca para teste, staging ou produção.
 *
 * Cria, numa única transação: uma conta `active` com senha Argon2id (hasher
 * oficial, mesma política da API), uma ou duas empresas `active` com vínculos
 * `active` (SUPER_ADMIN ou INSPECTOR), OU um administrador da plataforma sem
 * vínculos. Não toca em sessões, tentativas ou eventos de autenticação.
 *
 * A senha só entra por terminal interativo oculto (nunca argumento, variável
 * de ambiente ou arquivo) e só vai para `hasher.hash()`. Nenhuma saída contém
 * senha, hash, URL ou credenciais do banco.
 */

export const DEV_SEED_DATABASE = "torres_dev";
/** Porta publicada pelo PostgreSQL local de infra/postgres/compose.yaml. */
export const DEV_SEED_PORT = 55432;
export const DEV_SEED_MAX_TENANTS = 2;
export const DEV_SEED_ROLES = ["SUPER_ADMIN", "INSPECTOR"] as const;
export type DevSeedRole = (typeof DEV_SEED_ROLES)[number];

/** Recusa segura: a mensagem nunca contém senha, hash, URL ou credenciais. */
export class SeedRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedRefusedError";
  }
}

export const SEED_USAGE = [
  "Uso (a partir de server/):",
  '  node --env-file-if-exists=.env scripts/seed-dev-account.ts --email <email> --tenant "<Nome>:<SUPER_ADMIN|INSPECTOR>" [--tenant "<Nome>:<papel>"]',
  "  node --env-file-if-exists=.env scripts/seed-dev-account.ts --email <email> --platform-admin",
  "A senha é pedida no terminal (oculta). Nunca passe a senha por argumento.",
].join("\n");

// ---------------------------------------------------------------------------
// Argumentos
// ---------------------------------------------------------------------------

export interface DevSeedTenantSpec {
  readonly displayName: string;
  readonly role: DevSeedRole;
}

export type DevSeedRequest =
  | { readonly mode: "tenant_member"; readonly email: string; readonly tenants: readonly DevSeedTenantSpec[] }
  | { readonly mode: "platform_admin"; readonly email: string };

const PASSWORD_LIKE_OPTION = /^-{1,2}(p|pw|pass|passwd|password|senha|secret|segredo)(=|$)/i;

/** Mesmas regras de `tenancy.tenants.display_name` (sem espaços nas pontas, 1..200, sem controle). */
export function parseDisplayName(raw: string): string {
  const name = raw.trim();
  // eslint-disable-next-line no-control-regex
  if (name.length < 1 || name.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(name)) {
    throw new SeedRefusedError("Nome da empresa inválido: use de 1 a 200 caracteres, sem caracteres de controle.");
  }
  return name;
}

/** `"Nome da empresa:PAPEL"` (o papel é o que vem depois do ÚLTIMO `:`). */
export function parseTenantSpec(raw: string): DevSeedTenantSpec {
  const separator = raw.lastIndexOf(":");
  if (separator < 0) throw new SeedRefusedError('Empresa deve ser informada como "Nome:PAPEL" (SUPER_ADMIN ou INSPECTOR).');
  const role = raw.slice(separator + 1).trim();
  if (!(DEV_SEED_ROLES as readonly string[]).includes(role)) {
    throw new SeedRefusedError("Papel inválido: use exatamente SUPER_ADMIN ou INSPECTOR.");
  }
  return { displayName: parseDisplayName(raw.slice(0, separator)), role: role as DevSeedRole };
}

export function parseSeedArgs(argv: readonly string[]): DevSeedRequest {
  let email: string | undefined;
  const tenants: string[] = [];
  let platformAdmin = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (PASSWORD_LIKE_OPTION.test(arg)) {
      throw new SeedRefusedError("A senha nunca é aceita por argumento: ela é pedida no terminal, sem eco.");
    }
    const [name, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => {
      if (inline !== undefined) return inline;
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("--")) throw new SeedRefusedError(`${name} exige um valor.\n${SEED_USAGE}`);
      index += 1;
      return next;
    };
    switch (name) {
      case "--email":
        if (email !== undefined) throw new SeedRefusedError("--email informado mais de uma vez.");
        email = value();
        break;
      case "--tenant":
        tenants.push(value());
        break;
      case "--platform-admin":
        if (inline !== undefined) throw new SeedRefusedError("--platform-admin não recebe valor.");
        platformAdmin = true;
        break;
      default:
        throw new SeedRefusedError(`Argumento não reconhecido: ${name.startsWith("-") ? name : "(valor posicional)"}.\n${SEED_USAGE}`);
    }
  }

  if (email === undefined) throw new SeedRefusedError(`--email é obrigatório.\n${SEED_USAGE}`);
  const normalized = normalizeLoginEmail(email);
  if (normalized === null) throw new SeedRefusedError("E-mail inválido (3 a 320 caracteres, com @ depois do primeiro caractere).");

  if (platformAdmin) {
    // Administrador da plataforma e vínculo ativo na mesma conta = identity_conflict no login.
    if (tenants.length > 0) throw new SeedRefusedError("--platform-admin não pode ser combinado com --tenant (a conta não pode ter vínculos).");
    return { mode: "platform_admin", email: normalized };
  }
  if (tenants.length === 0 || tenants.length > DEV_SEED_MAX_TENANTS) {
    throw new SeedRefusedError(`Informe uma ou duas empresas com --tenant, ou use --platform-admin.\n${SEED_USAGE}`);
  }
  const specs = tenants.map(parseTenantSpec);
  if (new Set(specs.map((spec) => spec.displayName.toLowerCase())).size !== specs.length) {
    throw new SeedRefusedError("As empresas precisam ter nomes diferentes.");
  }
  return { mode: "tenant_member", email: normalized, tenants: specs };
}

// ---------------------------------------------------------------------------
// Ambiente e destino
// ---------------------------------------------------------------------------

export interface DevSeedTarget {
  readonly config: ApiConfig;
  /** Conexão ADMINISTRATIVA (MIGRATION_DATABASE_URL): o seed grava em iam/tenancy, o que o papel da API não pode. */
  readonly database: MigrationDatabaseConfig;
  readonly target: LocalDatabaseTarget;
}

/**
 * NODE_ENV=development, configuração validada por `loadConfig` (parâmetros de hash da senha) e conexão
 * administrativa por `loadMigrationConfig` (P1.5.1: nunca a DATABASE_URL da API), destino local
 * (`assertLocalDatabaseTarget`), porta local esperada e banco exatamente
 * `torres_dev`. Nada conecta antes disso.
 */
export function assertDevSeedTarget(env: Record<string, string | undefined>): DevSeedTarget {
  if (env.NODE_ENV !== "development") {
    throw new SeedRefusedError("Seed recusado: exige NODE_ENV=development.");
  }
  const config = loadConfig(env);
  if (config.env !== "development") throw new SeedRefusedError("Seed recusado: exige NODE_ENV=development.");
  if (env.MIGRATION_DATABASE_URL === undefined || env.MIGRATION_DATABASE_URL.trim() === "") {
    throw new SeedRefusedError(
      "Seed recusado: MIGRATION_DATABASE_URL não está configurada (o seed usa a conexão administrativa, nunca a DATABASE_URL da API).",
    );
  }
  const database = loadMigrationConfig(env);

  let target: LocalDatabaseTarget;
  try {
    target = assertLocalDatabaseTarget(database);
  } catch (error) {
    if (error instanceof MigrationTargetError) {
      throw new SeedRefusedError(`Seed recusado: ${error.message.replace(/^Migrations recusadas:\s*/, "")}`);
    }
    throw error;
  }
  if (/test/i.test(target.database)) {
    throw new SeedRefusedError(`Seed recusado: o destino é um banco de teste. Só ${DEV_SEED_DATABASE} é aceito.`);
  }
  if (target.database !== DEV_SEED_DATABASE) {
    throw new SeedRefusedError(`Seed recusado: o banco precisa ser exatamente ${DEV_SEED_DATABASE}.`);
  }
  if (target.port !== DEV_SEED_PORT) {
    throw new SeedRefusedError(`Seed recusado: a porta precisa ser ${DEV_SEED_PORT} (PostgreSQL local de infra/postgres).`);
  }
  return { config, database, target };
}

/** Só a classificação do destino (nunca URL, usuário ou senha). */
export function describeDevSeedTarget(target: LocalDatabaseTarget): string {
  return `PostgreSQL local (loopback), porta ${target.port}, banco ${target.database}`;
}

/** Todas as migrations do repositório aplicadas, nenhuma pendente nem órfã. */
export function assertMigrationsApplied(status: MigrationStatus): void {
  if (status.entries.length === 0) throw new SeedRefusedError("Seed recusado: nenhuma migration encontrada no repositório.");
  const pending = status.entries.filter((entry) => entry.appliedAt === null).length;
  if (pending > 0) throw new SeedRefusedError(`Seed recusado: ${pending} migration(s) pendente(s). Aplique com npm run api:migrate antes.`);
  if (status.orphans.length > 0) throw new SeedRefusedError("Seed recusado: o banco tem migrations sem arquivo correspondente.");
}

/** Prazo por comando do seed (o mesmo padrão da API; a conexão administrativa não tem statement_timeout próprio). */
const SEED_STATEMENT_TIMEOUT_MS = 15_000;

/** Cliente do seed: TLS da conexão administrativa, sem nenhum valor fixo de credencial. */
export function buildSeedClientConfig(database: MigrationDatabaseConfig): pg.ClientConfig {
  return {
    connectionString: database.url.reveal(),
    ssl: tlsOptions(database),
    application_name: "torres-dev-seed",
    connectionTimeoutMillis: database.connectTimeoutMs,
    statement_timeout: SEED_STATEMENT_TIMEOUT_MS,
  };
}

// ---------------------------------------------------------------------------
// Terminal (senha oculta)
// ---------------------------------------------------------------------------

export interface SeedInput {
  readonly isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  removeListener(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  resume(): unknown;
  pause(): unknown;
}

export interface SeedOutput {
  readonly isTTY?: boolean;
  write(text: string): unknown;
}

export function assertInteractiveTerminal(input: SeedInput, output: SeedOutput): void {
  if (input.isTTY !== true || typeof input.setRawMode !== "function" || output.isTTY !== true) {
    throw new SeedRefusedError("Seed recusado: exige terminal interativo (a senha não é aceita por pipe, arquivo ou argumento).");
  }
}

/** Lê uma linha em modo bruto. `hidden`: nada do que é digitado é escrito na saída. */
export function readTerminalLine(input: SeedInput, output: SeedOutput, prompt: string, hidden: boolean): Promise<string> {
  output.write(prompt);
  return new Promise((resolve, reject) => {
    let value = "";
    const finish = (settle: () => void) => {
      input.removeListener("data", onData);
      input.setRawMode!(false);
      input.pause();
      output.write("\n");
      settle();
    };
    const onData = (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
      for (const char of text) {
        if (char === "\r" || char === "\n") return finish(() => resolve(value));
        if (char === "\u0003" || char === "\u0004") {
          value = "";
          return finish(() => reject(new SeedRefusedError("Operação cancelada; nada foi gravado.")));
        }
        if (char === "\u007f" || char === "\b") {
          value = Array.from(value).slice(0, -1).join("");
          if (!hidden) output.write("\b \b");
          continue;
        }
        if (char === "\u001b") break; // sequência de escape (setas etc.): ignora o resto do bloco
        if (char < " ") continue;
        value += char;
        if (!hidden) output.write(char);
      }
    };
    input.setRawMode!(true);
    input.resume();
    input.on("data", onData);
  });
}

/** Senha não vazia, até MAX_PASSWORD_BYTES em UTF-8, igual à confirmação. Mensagens sem a senha. */
export function validatePasswordPair(password: string, confirmation: string): void {
  if (password.length === 0) throw new SeedRefusedError("Senha vazia; nada foi gravado.");
  if (Buffer.byteLength(password, "utf8") > MAX_PASSWORD_BYTES) {
    throw new SeedRefusedError(`Senha acima de ${MAX_PASSWORD_BYTES} bytes UTF-8; nada foi gravado.`);
  }
  if (password !== confirmation) throw new SeedRefusedError("A confirmação não confere com a senha; nada foi gravado.");
}

// ---------------------------------------------------------------------------
// Plano e transação
// ---------------------------------------------------------------------------

export interface DevSeedPlan {
  readonly account: { readonly id: string; readonly email: string; readonly passwordHash: string };
  readonly tenants: readonly { readonly id: string; readonly displayName: string; readonly role: DevSeedRole }[];
  readonly platformAdmin: boolean;
}

export function buildSeedPlan(request: DevSeedRequest, passwordHash: string, newId: () => string): DevSeedPlan {
  return {
    account: { id: newId(), email: request.email, passwordHash },
    tenants: request.mode === "tenant_member" ? request.tenants.map((tenant) => ({ id: newId(), ...tenant })) : [],
    platformAdmin: request.mode === "platform_admin",
  };
}

export interface SeedClient {
  query(text: string, values?: unknown[]): Promise<{ rowCount: number | null; rows: unknown[] }>;
}

export interface DevSeedResult {
  readonly email: string;
  readonly accountId: string;
  readonly tenantIds: readonly string[];
  readonly platformAdmin: boolean;
}

const EMAIL_EXISTS_SQL = "SELECT 1 FROM iam.accounts WHERE email = $1";

export async function emailExists(client: SeedClient, email: string): Promise<boolean> {
  const result = await client.query(EMAIL_EXISTS_SQL, [email]);
  return (result.rowCount ?? 0) > 0;
}

const DUPLICATE_EMAIL = "Já existe uma conta com este e-mail; nada foi gravado (o seed nunca substitui contas).";

/**
 * Uma transação: conta, empresas, vínculos (ou administrador da plataforma).
 * Qualquer erro → ROLLBACK e o erro segue para o chamador.
 */
export async function executeSeedPlan(client: SeedClient, plan: DevSeedPlan): Promise<DevSeedResult> {
  if (plan.platformAdmin && plan.tenants.length > 0) {
    throw new SeedRefusedError("Plano inválido: administrador da plataforma não pode ter vínculos.");
  }
  if (!plan.platformAdmin && (plan.tenants.length === 0 || plan.tenants.length > DEV_SEED_MAX_TENANTS)) {
    throw new SeedRefusedError("Plano inválido: uma ou duas empresas.");
  }
  await client.query("BEGIN");
  try {
    if (await emailExists(client, plan.account.email)) throw new SeedRefusedError(DUPLICATE_EMAIL);
    await client.query(
      `INSERT INTO iam.accounts (id, email, password_hash, password_algo, status, password_changed_at)
       VALUES ($1, $2, $3, 'argon2id', 'active', now())`,
      [plan.account.id, plan.account.email, plan.account.passwordHash],
    );
    for (const tenant of plan.tenants) {
      await client.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [tenant.id, tenant.displayName]);
      await client.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [
        plan.account.id,
        tenant.id,
        tenant.role,
      ]);
    }
    if (plan.platformAdmin) {
      await client.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [plan.account.id]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    // Corrida com outra criação do mesmo e-mail (UNIQUE accounts_email_key).
    const pgError = error as { code?: unknown; constraint?: unknown };
    if (pgError.code === "23505" && pgError.constraint === "accounts_email_key") throw new SeedRefusedError(DUPLICATE_EMAIL);
    throw error;
  }
  return {
    email: plan.account.email,
    accountId: plan.account.id,
    tenantIds: plan.tenants.map((tenant) => tenant.id),
    platformAdmin: plan.platformAdmin,
  };
}

/** Saída final: só e-mail e UUIDs. */
export function formatSeedResult(result: DevSeedResult): string {
  const lines = [`Conta criada: ${result.email} (${result.accountId})`];
  if (result.platformAdmin) lines.push("Tipo: PLATFORM_ADMIN (sem empresa)");
  result.tenantIds.forEach((id, index) => lines.push(`Empresa ${index + 1}: ${id}`));
  return lines.join("\n");
}

/** Erro inesperado: só nome e código (mensagens do driver podem citar valores da linha). */
export function describeUnexpectedSeedError(error: unknown): string {
  const name = error instanceof Error && /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : "Error";
  const code = (error as { code?: unknown } | null)?.code;
  return `Falha no seed (${name}${typeof code === "string" && /^[0-9A-Z]{5}$/.test(code) ? `, código ${code}` : ""}); nada foi gravado se a transação não foi confirmada.`;
}

// ---------------------------------------------------------------------------
// Fluxo completo
// ---------------------------------------------------------------------------

export interface SeedConnection extends SeedClient {
  connect(): Promise<unknown>;
  end(): Promise<unknown>;
}

export interface DevSeedDependencies {
  readonly argv: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly input: SeedInput;
  readonly output: SeedOutput;
  getMigrationStatus(options: { config: MigrationDatabaseConfig }): Promise<MigrationStatus>;
  createClient(clientConfig: pg.ClientConfig): SeedConnection;
  createHasher(config: ApiConfig): PasswordHasher;
  newId(): string;
}

/**
 * Ordem: argumentos → ambiente/destino → terminal → migrations (leitura) →
 * e-mail livre (leitura) → senha e confirmação ocultas → confirmação explícita
 * → hash → transação. Nada é gravado antes da confirmação.
 */
export async function runDevSeed(deps: DevSeedDependencies): Promise<DevSeedResult> {
  const request = parseSeedArgs(deps.argv);
  const { config, database, target } = assertDevSeedTarget(deps.env);
  assertInteractiveTerminal(deps.input, deps.output);
  assertMigrationsApplied(await deps.getMigrationStatus({ config: database }));

  const { input, output } = deps;
  output.write(`Destino: ${describeDevSeedTarget(target)}.\n`);
  output.write(`Conta: ${request.email}\n`);
  if (request.mode === "platform_admin") output.write("Tipo: PLATFORM_ADMIN, sem empresa.\n");
  else request.tenants.forEach((tenant, index) => output.write(`Empresa ${index + 1}: ${tenant.displayName} (${tenant.role}), status active\n`));

  const client = deps.createClient(buildSeedClientConfig(database));
  await client.connect();
  try {
    if (await emailExists(client, request.email)) throw new SeedRefusedError(DUPLICATE_EMAIL);

    let password = await readTerminalLine(input, output, "Senha (oculta): ", true);
    let confirmation = await readTerminalLine(input, output, "Confirme a senha: ", true);
    try {
      validatePasswordPair(password, confirmation);
    } finally {
      confirmation = "";
    }

    const answer = await readTerminalLine(input, output, `Gravar em ${target.database}? Digite "sim" para confirmar: `, false);
    if (answer.trim().toLowerCase() !== "sim") {
      password = "";
      throw new SeedRefusedError("Confirmação não recebida; nada foi gravado.");
    }

    let passwordHash: string;
    try {
      passwordHash = await deps.createHasher(config).hash(password);
    } catch (error) {
      if (error instanceof InvalidPasswordInputError) throw new SeedRefusedError("Senha recusada pelo hasher (texto inválido ou longo demais); nada foi gravado.");
      throw error;
    } finally {
      password = "";
    }

    const result = await executeSeedPlan(client, buildSeedPlan(request, passwordHash, deps.newId));
    output.write(`${formatSeedResult(result)}\n`);
    return result;
  } finally {
    await client.end();
  }
}
