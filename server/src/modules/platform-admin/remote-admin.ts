import { randomUUID } from "node:crypto";
import { loadRemoteAdminConfig, type RemoteMigrationConfig } from "../../config/env.ts";
import type { Secret } from "../../config/secret.ts";
import { toDatabaseError, type Database, type DatabaseTransaction, type QueryResult, type QueryResultRow } from "../../infra/database/postgres.ts";
import {
  RemoteMigrationError,
  safeErrorCode,
  withVerifiedRemoteSession,
  type RemoteMigrationClient,
  type RemoteMigrationOptions,
} from "../../infra/database/remote-migrations.ts";
import { normalizeLoginEmail } from "../auth/login/login-service.ts";
import { issueMfaBootstrapAuthorization, MfaBootstrapError, revokeMfaBootstrapAuthorization, type MfaBootstrapFailure } from "../auth/mfa/mfa-bootstrap.ts";
import { createPasswordHasher, InvalidPasswordInputError, type PasswordHasher } from "../auth/password/password-hasher.ts";
import type { RandomSource } from "../auth/session/session-token.ts";
import {
  isInteractiveTerminal,
  isStrongNewPassword,
  normalizeTenantDisplayName,
  PASSWORD_LIKE_OPTION,
  passwordPairProblem,
  readLine,
  type TerminalInput,
  type TerminalOutput,
} from "./operator-input.ts";

/**
 * Administração inicial em production (docs/backend-production-config.md, "Administração inicial"). Separada do seed de
 * desenvolvimento, que continua só local.
 *
 * Conexão, destino, papel e manifesto: `withVerifiedRemoteSession`, com as garantias de `migrate:remote`. Os comandos que
 * escrevem mantêm a trava das migrations até o fim: nunca há dois ao mesmo tempo.
 *
 * Ordem de uma escrita: argumentos → configuração → terminal → destino e papel → leitura do estado → confirmação
 * digitada → senha oculta → UMA transação, que confere tudo de novo já com as tabelas travadas e grava a auditoria.
 *
 * Saída: só o terminal do operador. Senha, hash e texto do driver nunca aparecem; o código de bootstrap aparece uma vez,
 * só depois de o COMMIT ser confirmado.
 */

/** Recusa ou falha em que NADA foi gravado. Mensagem segura. */
export class AdminRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AdminRefusedError";
  }
}

/** O servidor não confirmou o COMMIT: pode ter gravado. */
export class AdminOutcomeUnknownError extends Error {
  constructor() {
    super("A conexão caiu durante a confirmação: não é possível saber se a operação foi gravada. Execute status antes de repetir.");
    this.name = "AdminOutcomeUnknownError";
  }
}

export const ADMIN_USAGE = [
  "Uso: admin:remote <comando>",
  "  status",
  "  create-platform-admin --email <email>",
  '  create-tenant --name "<empresa>" --status <trial|active> --admin-email <email>',
  "  issue-mfa-bootstrap --email <email> [--issued-by <email do administrador>] [--ttl-minutes <5 a 1440>] [--replace]",
  "A senha é pedida no terminal, sem eco. Nunca a informe por argumento, variável ou arquivo.",
].join("\n");

// ---------------------------------------------------------------------------
// Argumentos
// ---------------------------------------------------------------------------

const TENANT_STATUSES = ["trial", "active"] as const;

export type AdminRequest =
  | { readonly command: "status" }
  | { readonly command: "create-platform-admin"; readonly email: string }
  | { readonly command: "create-tenant"; readonly name: string; readonly status: (typeof TENANT_STATUSES)[number]; readonly email: string }
  | { readonly command: "issue-mfa-bootstrap"; readonly email: string; readonly issuedBy: string | null; readonly ttlMs: number; readonly replace: boolean };

const OPTIONS: Record<AdminRequest["command"], readonly string[]> = {
  status: [],
  "create-platform-admin": ["--email"],
  "create-tenant": ["--name", "--status", "--admin-email"],
  "issue-mfa-bootstrap": ["--email", "--issued-by", "--ttl-minutes", "--replace"],
};

function requiredEmail(value: string | undefined, option: string): string {
  if (value === undefined) throw new AdminRefusedError(`${option} é obrigatório.\n${ADMIN_USAGE}`);
  const email = normalizeLoginEmail(value);
  if (email === null) throw new AdminRefusedError(`${option}: e-mail inválido.`);
  return email;
}

/** Nenhuma recusa repete o que foi digitado: pode ser uma senha no lugar errado. */
export function parseAdminArgs(argv: readonly string[]): AdminRequest {
  if (argv.some((arg) => PASSWORD_LIKE_OPTION.test(arg))) {
    throw new AdminRefusedError("A senha nunca é aceita por argumento: ela é pedida no terminal, sem eco.");
  }
  const [command, ...rest] = argv;
  if (command === undefined || !Object.hasOwn(OPTIONS, command)) throw new AdminRefusedError(ADMIN_USAGE);
  const known = command as AdminRequest["command"];

  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 1) {
    const arg = rest[index]!;
    const separator = arg.startsWith("--") ? arg.indexOf("=") : -1;
    const name = separator === -1 ? arg : arg.slice(0, separator);
    if (!OPTIONS[known].includes(name)) throw new AdminRefusedError(`Argumento não reconhecido em ${known}.\n${ADMIN_USAGE}`);
    if (values.has(name)) throw new AdminRefusedError(`${name} informado mais de uma vez.`);
    if (name === "--replace") {
      if (separator !== -1) throw new AdminRefusedError("--replace não recebe valor.");
      values.set(name, "");
      continue;
    }
    const value = separator === -1 ? rest[(index += 1)] : arg.slice(separator + 1);
    if (value === undefined || (separator === -1 && value.startsWith("--"))) throw new AdminRefusedError(`${name} exige um valor.`);
    values.set(name, value);
  }

  switch (known) {
    case "status":
      return { command: known };
    case "create-platform-admin":
      return { command: known, email: requiredEmail(values.get("--email"), "--email") };
    case "create-tenant": {
      const name = normalizeTenantDisplayName(values.get("--name") ?? "");
      if (name === null) throw new AdminRefusedError("--name é obrigatório: de 1 a 200 caracteres, sem caracteres de controle.");
      const status = TENANT_STATUSES.find((item) => item === values.get("--status"));
      if (status === undefined) throw new AdminRefusedError("--status é obrigatório: trial ou active.");
      return { command: known, name, status, email: requiredEmail(values.get("--admin-email"), "--admin-email") };
    }
    case "issue-mfa-bootstrap": {
      const email = requiredEmail(values.get("--email"), "--email");
      const issuedBy = values.has("--issued-by") ? requiredEmail(values.get("--issued-by"), "--issued-by") : null;
      if (issuedBy === email) throw new AdminRefusedError("Ninguém autoriza o próprio cadastro de MFA: --issued-by precisa ser outro administrador.");
      const ttl = values.get("--ttl-minutes") ?? "60";
      if (!/^[1-9][0-9]{0,3}$/.test(ttl) || Number(ttl) < 5 || Number(ttl) > 1440) throw new AdminRefusedError("--ttl-minutes deve ser um inteiro entre 5 e 1440.");
      return { command: known, email, issuedBy, ttlMs: Number(ttl) * 60_000, replace: values.has("--replace") };
    }
  }
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

export const EMAIL_EXISTS_SQL = "SELECT EXISTS (SELECT 1 FROM iam.accounts WHERE email = $1) AS taken";
/** Conta também o revogado: "primeiro" é uma vez só. */
export const ANY_PLATFORM_ADMIN_SQL = "SELECT EXISTS (SELECT 1 FROM iam.platform_admins) AS taken";
export const TENANT_NAME_EXISTS_SQL = "SELECT EXISTS (SELECT 1 FROM tenancy.tenants WHERE lower(display_name) = lower($1)) AS taken";

/** Barram inserção concorrente (inclusive de fora deste comando) entre a conferência e o COMMIT; leitura continua livre. */
export const LOCK_PLATFORM_ADMINS_SQL = "LOCK TABLE iam.platform_admins IN SHARE ROW EXCLUSIVE MODE";
export const LOCK_TENANTS_SQL = "LOCK TABLE tenancy.tenants IN SHARE ROW EXCLUSIVE MODE";
/** Nenhum fator é ativado entre a conferência da emergência e o COMMIT. */
export const LOCK_MFA_FACTORS_SQL = "LOCK TABLE iam.mfa_totp_factors IN SHARE MODE";

export const INSERT_ACCOUNT_SQL = `INSERT INTO iam.accounts (id, email, password_hash, password_algo, status, password_changed_at)
VALUES ($1, $2, $3, 'argon2id', 'active', now())
RETURNING id`;

export const INSERT_PLATFORM_ADMIN_SQL = `WITH granted AS (
    INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active') RETURNING account_id
  ),
  audit AS (
    INSERT INTO iam.auth_events (account_id, event) SELECT account_id, 'platform_admin_granted' FROM granted RETURNING id
  )
  SELECT (SELECT count(*) FROM granted)::int AS written, (SELECT count(*) FROM audit)::int AS audited`;

export const INSERT_TENANT_SQL = "INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, $2, $3) RETURNING id";

export const INSERT_SUPER_ADMIN_SQL = `WITH granted AS (
    INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, 'SUPER_ADMIN', 'active') RETURNING account_id, tenant_id
  ),
  audit AS (
    INSERT INTO iam.auth_events (account_id, event, tenant_id) SELECT account_id, 'tenant_provisioned', tenant_id FROM granted RETURNING id
  )
  SELECT (SELECT count(*) FROM granted)::int AS written, (SELECT count(*) FROM audit)::int AS audited`;

const ACTIVE_ADMIN = `pa.status = 'active' AND EXISTS (SELECT 1 FROM iam.accounts a WHERE a.id = pa.account_id AND a.status = 'active')`;
const HAS_MFA = (account: string) => `EXISTS (SELECT 1 FROM iam.mfa_totp_factors f WHERE f.account_id = ${account} AND f.status = 'active')`;

/** Algum administrador ativo da plataforma já tem MFA? Então a emissão emergencial (sem emissor) acabou. */
export const ADMIN_WITH_MFA_SQL = `SELECT EXISTS (SELECT 1 FROM iam.platform_admins pa WHERE ${ACTIVE_ADMIN} AND ${HAS_MFA("pa.account_id")}) AS exists`;

/** $1 e-mail. Uma autorização vencida e não usada continua ocupando a vaga da conta até ser revogada. */
export const BOOTSTRAP_ACCOUNT_SQL = `SELECT a.id::text AS id,
       (SELECT CASE WHEN b.expires_at < now() THEN 'expired' ELSE 'valid' END
          FROM iam.mfa_bootstrap_authorizations b
         WHERE b.account_id = a.id AND b.consumed_at IS NULL AND b.revoked_at IS NULL) AS pending
  FROM iam.accounts a
 WHERE a.email = $1`;

/** Só contagens. */
export const ADMIN_STATUS_SQL = `SELECT
  (SELECT count(*) FROM iam.platform_admins pa WHERE ${ACTIVE_ADMIN})::int AS admins_active,
  (SELECT count(*) FROM iam.platform_admins pa WHERE ${ACTIVE_ADMIN} AND ${HAS_MFA("pa.account_id")})::int AS admins_with_mfa,
  (SELECT count(*) FROM iam.platform_admins pa WHERE NOT (${ACTIVE_ADMIN}))::int AS admins_inactive,
  (SELECT count(*) FROM tenancy.tenants t WHERE t.status IN ('trial', 'active'))::int AS tenants_operating,
  (SELECT count(*) FROM tenancy.tenants t WHERE t.status NOT IN ('trial', 'active'))::int AS tenants_stopped,
  (SELECT count(*) FROM tenancy.tenants t
    WHERE t.status IN ('trial', 'active') AND NOT EXISTS (
      SELECT 1 FROM iam.memberships m JOIN iam.accounts a ON a.id = m.account_id
       WHERE m.tenant_id = t.id AND m.role = 'SUPER_ADMIN' AND m.status = 'active' AND a.status = 'active'))::int AS tenants_without_admin,
  (SELECT count(DISTINCT m.account_id) FROM iam.memberships m
     JOIN tenancy.tenants t ON t.id = m.tenant_id JOIN iam.accounts a ON a.id = m.account_id
    WHERE m.role = 'SUPER_ADMIN' AND m.status = 'active' AND a.status = 'active' AND t.status IN ('trial', 'active')
      AND NOT ${HAS_MFA("m.account_id")})::int AS super_admins_without_mfa,
  (SELECT count(*) FROM iam.mfa_bootstrap_authorizations b WHERE b.consumed_at IS NULL AND b.revoked_at IS NULL AND b.expires_at >= now())::int AS bootstraps_valid,
  (SELECT count(*) FROM iam.mfa_bootstrap_authorizations b WHERE b.consumed_at IS NULL AND b.revoked_at IS NULL AND b.expires_at < now())::int AS bootstraps_expired`;

const STATUS_LABELS = {
  admins_active: "Administradores da plataforma ativos",
  admins_with_mfa: "  destes, com MFA ativo",
  admins_inactive: "Administradores revogados ou com conta inativa",
  tenants_operating: "Empresas em operação (trial ou active)",
  tenants_stopped: "Empresas suspensas ou canceladas",
  tenants_without_admin: "Empresas em operação sem SUPER_ADMIN ativo",
  super_admins_without_mfa: "SUPER_ADMIN ativos sem MFA",
  bootstraps_valid: "Autorizações de MFA válidas e não usadas",
  bootstraps_expired: "Autorizações de MFA vencidas e não revogadas",
} as const;

// ---------------------------------------------------------------------------
// Transação
// ---------------------------------------------------------------------------

/** Uma transação. Qualquer erro → ROLLBACK (ou o encerramento da conexão, que tem o mesmo efeito). */
async function inTransaction<T>(client: RemoteMigrationClient, work: () => Promise<T>): Promise<T> {
  await client.query("BEGIN");
  let result: T;
  try {
    result = await work();
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  let command: string | undefined;
  try {
    ({ command } = await client.query("COMMIT"));
  } catch (error) {
    // Restrição adiada ou conflito: o servidor respondeu que desfez. Qualquer outra falha deixa o resultado incerto.
    if (/^(23|40)[0-9A-Z]{3}$/.test(String((error as { code?: unknown } | null)?.code))) {
      throw new AdminRefusedError(`o banco recusou a gravação (${safeErrorCode(error)}); nada foi gravado.`);
    }
    throw new AdminOutcomeUnknownError();
  }
  if (command === "ROLLBACK") throw new AdminRefusedError("o banco desfez a transação; nada foi gravado.");
  if (command !== "COMMIT") throw new AdminOutcomeUnknownError();
  return result;
}

/**
 * As funções de bootstrap abrem a própria transação. Aqui elas entram na que já está aberta, para que revogar e emitir
 * sejam uma coisa só. Os erros são convertidos como no pool: é por eles que elas reconhecem cada recusa do banco.
 */
function joinTransaction(client: RemoteMigrationClient): Pick<Database, "transaction"> {
  const tx: DatabaseTransaction = {
    query: async <Row extends QueryResultRow>(text: string, values?: unknown[]) => {
      try {
        return (await client.query(text, values)) as unknown as QueryResult<Row>;
      } catch (error) {
        throw toDatabaseError(error);
      }
    },
  };
  return { transaction: (work) => work(tx) };
}

async function readFlag(client: RemoteMigrationClient, sql: string, values: unknown[] = []): Promise<boolean> {
  const { rows } = await client.query(sql, values);
  const flag = rows.length === 1 ? Object.values(rows[0]!)[0] : undefined;
  if (typeof flag !== "boolean") throw new AdminRefusedError("resposta inesperada do banco; nada foi gravado.");
  return flag;
}

async function writeAudited(client: RemoteMigrationClient, sql: string, values: unknown[]): Promise<void> {
  const row = (await client.query(sql, values)).rows[0];
  if (row?.written !== 1 || row.audited !== 1) throw new AdminRefusedError("a operação ou a auditoria dela não foi gravada; tudo foi desfeito.");
}

async function insertAccount(client: RemoteMigrationClient, id: string, email: string, passwordHash: string): Promise<void> {
  try {
    await client.query(INSERT_ACCOUNT_SQL, [id, email, passwordHash]);
  } catch (error) {
    const { code, constraint } = error as { code?: unknown; constraint?: unknown };
    if (code === "23505" && constraint === "accounts_email_key") throw new AdminRefusedError(EMAIL_TAKEN);
    throw error;
  }
}

const EMAIL_TAKEN = "já existe uma conta com este e-mail; nada foi gravado. O comando não promove nem altera contas existentes.";
const ADMIN_EXISTS = "já existe administrador da plataforma (ativo ou revogado); nada foi gravado. Este comando cria só o primeiro.";
const TENANT_EXISTS = "já existe uma empresa com este nome; nada foi gravado.";

async function refuseIf(flag: Promise<boolean>, message: string): Promise<void> {
  if (await flag) throw new AdminRefusedError(message);
}

// ---------------------------------------------------------------------------
// Fluxo
// ---------------------------------------------------------------------------

export interface RemoteAdminDependencies extends Pick<RemoteMigrationOptions, "createClient" | "loadMigrations"> {
  readonly argv: readonly string[];
  readonly env: Record<string, string | undefined>;
  readonly input: TerminalInput;
  readonly output: TerminalOutput;
  readonly createHasher?: typeof createPasswordHasher;
  readonly newId?: () => string;
  readonly random?: RandomSource;
}

/** Com alguém digitando não há transação aberta; dentro dela, nada demora. */
const SESSION = { application_name: "torres-api-admin-remote", statement_timeout: 15_000, idle_in_transaction_session_timeout: 30_000 };
const isAdminError = (error: unknown) => error instanceof AdminRefusedError || error instanceof AdminOutcomeUnknownError;

export async function runRemoteAdmin(deps: RemoteAdminDependencies): Promise<void> {
  const request = parseAdminArgs(deps.argv);
  const config = loadRemoteAdminConfig(deps.env);
  const { input, output } = deps;
  if (request.command !== "status" && !isInteractiveTerminal(input, output)) {
    throw new AdminRefusedError("exige terminal interativo: a confirmação e a senha não são aceitas por pipe, arquivo ou argumento. Nada foi gravado.");
  }

  const say = (line: string) => void output.write(`${line}\n`);
  const ask = (prompt: string, hidden: boolean) => readLine(input, output, prompt, { hidden, onCancel: () => new AdminRefusedError("operação cancelada; nada foi gravado.") });
  const newId = deps.newId ?? randomUUID;

  const confirm = async (details: readonly string[]) => {
    const phrase = confirmationPhrase(request.command, config.remote);
    say(`Destino: banco ${config.remote.database} em ${config.remote.host}:${config.remote.port}`);
    for (const line of details) say(line);
    if ((await ask(`Para confirmar, digite "${phrase}": `, false)) !== phrase) throw new AdminRefusedError("confirmação não recebida; nada foi gravado.");
  };

  const askPasswordHash = async (): Promise<string> => {
    let password = await ask("Senha da conta (oculta): ", true);
    let confirmation = await ask("Confirme a senha: ", true);
    try {
      const problem = passwordPairProblem(password, confirmation);
      if (problem !== null) throw new AdminRefusedError(problem);
      if (!isStrongNewPassword(password)) {
        throw new AdminRefusedError("A senha deve ter no mínimo 8 caracteres, incluindo maiúscula, minúscula, número e caractere especial; nada foi gravado.");
      }
      const hasher: Pick<PasswordHasher, "hash"> = (deps.createHasher ?? createPasswordHasher)({ config: config.passwordHashing });
      return await hasher.hash(password);
    } catch (error) {
      if (error instanceof InvalidPasswordInputError) throw new AdminRefusedError("Senha com texto inválido; nada foi gravado.");
      throw error;
    } finally {
      password = "";
      confirmation = "";
    }
  };

  const work = async (client: RemoteMigrationClient): Promise<void> => {
    switch (request.command) {
      case "status": {
        await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
        const row = (await client.query(ADMIN_STATUS_SQL)).rows[0];
        await client.query("ROLLBACK");
        const keys = Object.keys(STATUS_LABELS) as Array<keyof typeof STATUS_LABELS>;
        if (!row || keys.some((key) => !Number.isInteger(row[key]))) throw new AdminRefusedError("resposta inesperada do banco.");
        say("Destino, certificado e papel conferidos. Nenhuma migration pendente.");
        for (const key of keys) say(`${STATUS_LABELS[key]}: ${String(row[key])}`);
        return;
      }

      case "create-platform-admin": {
        const { email } = request;
        const check = async () => {
          await refuseIf(readFlag(client, ANY_PLATFORM_ADMIN_SQL), ADMIN_EXISTS);
          await refuseIf(readFlag(client, EMAIL_EXISTS_SQL, [email]), EMAIL_TAKEN);
        };
        await check();
        await confirm([`Operação: criar o PRIMEIRO administrador da plataforma, sem empresa`, `Conta nova: ${email}`]);
        const passwordHash = await askPasswordHash();
        const accountId = newId();
        await inTransaction(client, async () => {
          await client.query(LOCK_PLATFORM_ADMINS_SQL);
          await check();
          await insertAccount(client, accountId, email, passwordHash);
          await writeAudited(client, INSERT_PLATFORM_ADMIN_SQL, [accountId]);
        });
        say(`Administrador da plataforma criado. Conta: ${accountId}`);
        return;
      }

      case "create-tenant": {
        const { email, name, status } = request;
        const check = async () => {
          await refuseIf(readFlag(client, TENANT_NAME_EXISTS_SQL, [name]), TENANT_EXISTS);
          await refuseIf(readFlag(client, EMAIL_EXISTS_SQL, [email]), EMAIL_TAKEN);
        };
        await check();
        await confirm([`Operação: criar a empresa "${name}" (${status}) com o primeiro SUPER_ADMIN`, `Conta nova: ${email}`]);
        const passwordHash = await askPasswordHash();
        const accountId = newId();
        const tenantId = newId();
        await inTransaction(client, async () => {
          await client.query(LOCK_TENANTS_SQL);
          await check();
          await insertAccount(client, accountId, email, passwordHash);
          await client.query(INSERT_TENANT_SQL, [tenantId, status, name]);
          await writeAudited(client, INSERT_SUPER_ADMIN_SQL, [accountId, tenantId]);
        });
        say(`Empresa criada: ${tenantId}`);
        say(`SUPER_ADMIN criado. Conta: ${accountId}`);
        return;
      }

      case "issue-mfa-bootstrap": {
        const issued = await issueBootstrap(client, request, confirm, deps.random);
        say("Autorização emitida. O código abaixo não será mostrado de novo; entregue-o por um canal seguro e limpe o terminal.");
        say(`Código: ${issued.token.reveal()}`);
        say(`Válido até: ${issued.expiresAt.toISOString()} (uso único)`);
        return;
      }
    }
  };

  try {
    await withVerifiedRemoteSession(
      {
        config: config.remote,
        ...(deps.createClient ? { createClient: deps.createClient } : {}),
        ...(deps.loadMigrations ? { loadMigrations: deps.loadMigrations } : {}),
        exclusive: request.command !== "status",
        client: SESSION,
        isKnownError: isAdminError,
      },
      work,
    );
  } catch (error) {
    if (error instanceof RemoteMigrationError) throw new AdminRefusedError(error.message.replace(/^Migrations remotas recusadas:\s*/, ""));
    throw error;
  }
}

export function confirmationPhrase(command: AdminRequest["command"], target: Pick<RemoteMigrationConfig, "host" | "database">): string {
  return `${command} ${target.database}@${target.host}`;
}

const BOOTSTRAP_REFUSALS: Record<MfaBootstrapFailure, string> = {
  invalid_input: "dados inválidos",
  target_not_eligible: "a conta não existe, está inativa, não administra a plataforma nem uma empresa em operação, ou já tem MFA ativo",
  issuer_not_authorized: "--issued-by precisa ser um administrador ativo da plataforma, com MFA ativo, diferente da conta autorizada",
  already_open: "a conta já tem uma autorização não usada; use --replace para revogá-la e emitir outra",
  revoker_not_authorized: "a autorização anterior foi emitida por um administrador: revogá-la exige --issued-by",
  revocation_refused: "o banco recusou a revogação da autorização anterior",
};
const ISSUER_REQUIRED = "já existe administrador da plataforma com MFA ativo: identifique quem autoriza com --issued-by. Nada foi gravado.";

async function issueBootstrap(
  client: RemoteMigrationClient,
  request: Extract<AdminRequest, { command: "issue-mfa-bootstrap" }>,
  confirm: (details: readonly string[]) => Promise<void>,
  random: RandomSource | undefined,
): Promise<{ token: Secret<string>; expiresAt: Date }> {
  const find = async (email: string) => (await client.query(BOOTSTRAP_ACCOUNT_SQL, [email])).rows[0];
  const refuse = (reason: MfaBootstrapFailure) => new AdminRefusedError(`${BOOTSTRAP_REFUSALS[reason]}. Nada foi gravado.`);

  const emergency = request.issuedBy === null;
  if (emergency) await refuseIf(readFlag(client, ADMIN_WITH_MFA_SQL), ISSUER_REQUIRED);
  const target = await find(request.email);
  if (!target) throw refuse("target_not_eligible");
  if (target.pending !== null && !request.replace) throw refuse("already_open");
  const issuer = request.issuedBy === null ? null : await find(request.issuedBy);
  if (issuer === undefined) throw refuse("issuer_not_authorized");

  await confirm([
    `Operação: autorizar o primeiro cadastro de MFA de ${request.email}, por ${request.ttlMs / 60_000} min`,
    request.issuedBy === null ? "Quem autoriza: ninguém (emergência: nenhum administrador da plataforma tem MFA)" : `Quem autoriza: ${request.issuedBy}`,
    ...(target.pending === null ? [] : [`A autorização anterior (${target.pending === "expired" ? "vencida" : "AINDA VÁLIDA"}) será revogada`]),
  ]);

  const accountId = String(target.id);
  const issuedByAccountId = issuer === null ? null : String(issuer.id);
  try {
    return await inTransaction(client, async () => {
      const db = joinTransaction(client);
      if (request.replace) await revokeMfaBootstrapAuthorization({ db, accountId, revokedByAccountId: issuedByAccountId });
      const issued = await issueMfaBootstrapAuthorization({ db, accountId, issuedByAccountId, ttlMs: request.ttlMs, ...(random ? { random } : {}) });
      if (emergency) {
        // Depois da emissão: a conta já está travada, na mesma ordem (conta → fator) usada ao ativar um fator.
        await client.query(LOCK_MFA_FACTORS_SQL);
        await refuseIf(readFlag(client, ADMIN_WITH_MFA_SQL), ISSUER_REQUIRED);
      }
      return issued;
    });
  } catch (error) {
    if (error instanceof MfaBootstrapError) throw refuse(error.reason);
    throw error;
  }
}
