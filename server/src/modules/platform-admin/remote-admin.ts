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
import { BOOTSTRAP_ISSUER_SQL, issueMfaBootstrapAuthorization, MfaBootstrapError, revokeMfaBootstrapAuthorization, type MfaBootstrapFailure } from "../auth/mfa/mfa-bootstrap.ts";
import { createPasswordHasher, InvalidPasswordInputError, type PasswordHasher } from "../auth/password/password-hasher.ts";
import type { RandomSource } from "../auth/session/session-token.ts";
import { AdminOutcomeUnknownError, AdminRefusedError } from "./admin-errors.ts";
import { newTrail, recordOperation, withTrail, type OperationTrail } from "./admin-operations.ts";
import { createIssuerVerifier, ISSUER_NOT_AUTHORIZED, type IssuerVerifier } from "./issuer-verification.ts";
import { LOCK_OPEN_CHALLENGES_SQL, LOCK_OPERATION_ACCOUNTS_SQL, OTHER_ADMIN_WITH_MFA_SQL, RESET_TARGET_SQL, resetAccountMfa } from "./mfa-reset.ts";
import {
  isInteractiveTerminal,
  isStrongNewPassword,
  normalizeOperatorText,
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
 * `--issued-by` diz quem autoriza, mas não prova nada: essa pessoa digita a senha e um código do autenticador na hora
 * (issuer-verification.ts). A recuperação de MFA e a concessão de administrador ficam na trilha iam.admin_operations,
 * inclusive quando recusadas (admin-operations.ts).
 *
 * Saída: só o terminal do operador. Senha, hash e texto do driver nunca aparecem; o código de bootstrap aparece uma vez,
 * só depois de o COMMIT ser confirmado.
 */

export { AdminOutcomeUnknownError, AdminRefusedError };

export const ADMIN_USAGE = [
  "Uso: admin:remote <comando>",
  "  status",
  "  create-platform-admin --email <email> [--issued-by <email do administrador>]",
  '  create-tenant --name "<empresa>" --status <trial|active> --admin-email <email>',
  "  issue-mfa-bootstrap --email <email> [--issued-by <email do administrador>] [--ttl-minutes <5 a 1440>] [--replace]",
  "  reset-mfa --email <email> (--issued-by <email do administrador> | --emergency) [--ttl-minutes <5 a 1440>]",
  "Com --issued-by, essa pessoa digita a própria senha e um código do autenticador neste terminal.",
  "A senha é pedida no terminal, sem eco. Nunca a informe por argumento, variável ou arquivo.",
].join("\n");

// ---------------------------------------------------------------------------
// Argumentos
// ---------------------------------------------------------------------------

const TENANT_STATUSES = ["trial", "active"] as const;

export type AdminRequest =
  | { readonly command: "status" }
  | { readonly command: "create-platform-admin"; readonly email: string; readonly issuedBy: string | null }
  | { readonly command: "reset-mfa"; readonly email: string; readonly issuedBy: string | null; readonly ttlMs: number }
  | { readonly command: "create-tenant"; readonly name: string; readonly status: (typeof TENANT_STATUSES)[number]; readonly email: string }
  | { readonly command: "issue-mfa-bootstrap"; readonly email: string; readonly issuedBy: string | null; readonly ttlMs: number; readonly replace: boolean };

const OPTIONS: Record<AdminRequest["command"], readonly string[]> = {
  status: [],
  "create-platform-admin": ["--email", "--issued-by"],
  "create-tenant": ["--name", "--status", "--admin-email"],
  "issue-mfa-bootstrap": ["--email", "--issued-by", "--ttl-minutes", "--replace"],
  "reset-mfa": ["--email", "--issued-by", "--emergency", "--ttl-minutes"],
};
/** Opções sem valor. */
const FLAGS: readonly string[] = ["--replace", "--emergency"];

function requiredEmail(value: string | undefined, option: string): string {
  if (value === undefined) throw new AdminRefusedError(`${option} é obrigatório.\n${ADMIN_USAGE}`);
  const email = normalizeLoginEmail(value);
  if (email === null) throw new AdminRefusedError(`${option}: e-mail inválido.`);
  return email;
}

function optionalIssuer(values: ReadonlyMap<string, string>, target: string, message: string): string | null {
  const issuedBy = values.has("--issued-by") ? requiredEmail(values.get("--issued-by"), "--issued-by") : null;
  if (issuedBy === target) throw new AdminRefusedError(`${message}: --issued-by precisa ser outro administrador.`);
  return issuedBy;
}

function ttlMsOf(values: ReadonlyMap<string, string>): number {
  const ttl = values.get("--ttl-minutes") ?? "60";
  if (!/^[1-9][0-9]{0,3}$/.test(ttl) || Number(ttl) < 5 || Number(ttl) > 1440) throw new AdminRefusedError("--ttl-minutes deve ser um inteiro entre 5 e 1440.");
  return Number(ttl) * 60_000;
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
    if (FLAGS.includes(name)) {
      if (separator !== -1) throw new AdminRefusedError(`${name} não recebe valor.`);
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
    case "create-platform-admin": {
      const email = requiredEmail(values.get("--email"), "--email");
      return { command: known, email, issuedBy: optionalIssuer(values, email, "Ninguém concede o próprio acesso") };
    }
    case "reset-mfa": {
      const email = requiredEmail(values.get("--email"), "--email");
      const issuedBy = optionalIssuer(values, email, "Ninguém autoriza a própria recuperação de MFA");
      if ((issuedBy === null) !== values.has("--emergency")) {
        throw new AdminRefusedError("Informe --issued-by (outro administrador autoriza) OU --emergency (nenhum outro administrador tem MFA ativo).");
      }
      return { command: known, email, issuedBy, ttlMs: ttlMsOf(values) };
    }
    case "create-tenant": {
      const name = normalizeTenantDisplayName(values.get("--name") ?? "");
      if (name === null) throw new AdminRefusedError("--name é obrigatório: de 1 a 200 caracteres, sem caracteres de controle.");
      const status = TENANT_STATUSES.find((item) => item === values.get("--status"));
      if (status === undefined) throw new AdminRefusedError("--status é obrigatório: trial ou active.");
      return { command: known, name, status, email: requiredEmail(values.get("--admin-email"), "--admin-email") };
    }
    case "issue-mfa-bootstrap": {
      const email = requiredEmail(values.get("--email"), "--email");
      const issuedBy = optionalIssuer(values, email, "Ninguém autoriza o próprio cadastro de MFA");
      return { command: known, email, issuedBy, ttlMs: ttlMsOf(values), replace: values.has("--replace") };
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

/** Concessão por outro administrador, que fica em granted_by. */
export const GRANT_PLATFORM_ADMIN_SQL = `WITH granted AS (
    INSERT INTO iam.platform_admins (account_id, status, granted_by) VALUES ($1, 'active', $2) RETURNING account_id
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
      throw new AdminRefusedError(`o banco recusou a gravação (${safeErrorCode(error)}); nada foi gravado.`, "commit_refused");
    }
    throw new AdminOutcomeUnknownError();
  }
  if (command === "ROLLBACK") throw new AdminRefusedError("o banco desfez a transação; nada foi gravado.", "commit_refused");
  if (command !== "COMMIT") throw new AdminOutcomeUnknownError();
  return result;
}

/**
 * As funções de bootstrap abrem a própria transação. Aqui elas entram na que já está aberta, para que revogar e emitir
 * sejam uma coisa só. Os erros são convertidos como no pool: é por eles que elas reconhecem cada recusa do banco.
 */
function joinedTransaction(client: RemoteMigrationClient): DatabaseTransaction {
  return {
    query: async <Row extends QueryResultRow>(text: string, values?: unknown[]) => {
      try {
        return (await client.query(text, values)) as unknown as QueryResult<Row>;
      } catch (error) {
        throw toDatabaseError(error);
      }
    },
  };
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
    if (code === "23505" && constraint === "accounts_email_key") throw new AdminRefusedError(EMAIL_TAKEN, "email_taken");
    throw error;
  }
}

const EMAIL_TAKEN = "já existe uma conta com este e-mail; nada foi gravado. O comando não promove nem altera contas existentes.";
const ADMIN_EXISTS = "já existe administrador da plataforma (ativo ou revogado); nada foi gravado. Sem --issued-by, este comando cria só o primeiro.";
const TENANT_EXISTS = "já existe uma empresa com este nome; nada foi gravado.";

async function refuseIf(flag: Promise<boolean>, message: string, auditCode?: string): Promise<void> {
  if (await flag) throw new AdminRefusedError(message, auditCode);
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
  const ask = (prompt: string, hidden: boolean) => readLine(input, output, prompt, { hidden, onCancel: () => new AdminRefusedError("operação cancelada; nada foi gravado.", "cancelled") });
  const newId = deps.newId ?? randomUUID;
  const createHasher = deps.createHasher ?? createPasswordHasher;

  const issuedBy = "issuedBy" in request ? request.issuedBy : null;
  if (issuedBy !== null && config.issuerVerification === null) {
    throw new AdminRefusedError("--issued-by exige MFA_ENCRYPTION_KEYS, MFA_ENCRYPTION_KEY_VERSION e AUTH_RATE_LIMIT_HMAC_KEY (as mesmas da API) para conferir quem autoriza. Nada foi gravado.");
  }

  const askText = async (prompt: string, min: number, max: number) => {
    const text = normalizeOperatorText(await ask(`${prompt}: `, false), min, max);
    if (text === null) throw new AdminRefusedError(`resposta inválida: informe de ${min} a ${max} caracteres. Nenhuma alteração foi feita.`, "invalid_operator_input");
    return text;
  };
  const showCode = (issued: { token: Secret<string>; expiresAt: Date }) => {
    say("O código abaixo não será mostrado de novo; entregue-o por um canal seguro e limpe o terminal.");
    say(`Código: ${issued.token.reveal()}`);
    say(`Válido até: ${issued.expiresAt.toISOString()} (uso único)`);
  };

  /**
   * Quem autoriza digita a senha e o código por último, com tudo já confirmado: o código vale por segundos. A transação
   * começa pela prova; tentativa errada confirma só o contador e a auditoria dela.
   */
  const authorize = async <T>(
    client: RemoteMigrationClient,
    email: string,
    work: (issuer: { accountId: string }) => { lock: readonly string[]; challengesOf?: string; before?: () => Promise<void>; run: (tx: DatabaseTransaction) => Promise<T> },
  ): Promise<T> => {
    const verifier: IssuerVerifier = createIssuerVerifier(config.issuerVerification!, createHasher({ config: config.passwordHashing }));
    say(`Quem autoriza (${email}) precisa digitar pessoalmente a senha e um código NOVO do autenticador.`);
    const accountId = await verifier.checkPassword(joinedTransaction(client), email, await ask("Senha de quem autoriza (oculta): ", true));
    const plan = work({ accountId });
    const code = await ask("Código do autenticador de quem autoriza (oculto): ", true);
    await plan.before?.();
    const outcome = await inTransaction(client, async () => {
      const tx = joinedTransaction(client);
      await tx.query(LOCK_OPERATION_ACCOUNTS_SQL, [[accountId, ...plan.lock]]);
      if (plan.challengesOf !== undefined) await tx.query(LOCK_OPEN_CHALLENGES_SQL, [plan.challengesOf]);
      // Perdeu o acesso enquanto digitava. O banco também recusa; aqui o motivo sai claro.
      await refuseIf(readFlag(client, BOOTSTRAP_ISSUER_SQL, [accountId]).then((authorized) => !authorized), `${ISSUER_NOT_AUTHORIZED}. Nenhuma alteração foi feita.`, "issuer_not_authorized");
      const refused = await verifier.proveMfa(tx, accountId, code);
      return refused ? { refused } : { result: await plan.run(tx) };
    });
    if (outcome.refused) throw outcome.refused;
    return outcome.result;
  };

  const confirm = async (details: readonly string[], subject?: string) => {
    const phrase = confirmationPhrase(request.command, config.remote, subject);
    say(`Destino: banco ${config.remote.database} em ${config.remote.host}:${config.remote.port}`);
    for (const line of details) say(line);
    if ((await ask(`Para confirmar, digite "${phrase}": `, false)) !== phrase) throw new AdminRefusedError("confirmação não recebida; nada foi gravado.", "not_confirmed");
  };

  const askPasswordHash = async (): Promise<string> => {
    let password = await ask("Senha da conta (oculta): ", true);
    let confirmation = await ask("Confirme a senha: ", true);
    try {
      const problem = passwordPairProblem(password, confirmation);
      if (problem !== null) throw new AdminRefusedError(problem, "invalid_password");
      if (!isStrongNewPassword(password)) {
        throw new AdminRefusedError("A senha deve ter no mínimo 8 caracteres, incluindo maiúscula, minúscula, número e caractere especial; nada foi gravado.", "invalid_password");
      }
      const hasher: Pick<PasswordHasher, "hash"> = createHasher({ config: config.passwordHashing });
      return await hasher.hash(password);
    } catch (error) {
      if (error instanceof InvalidPasswordInputError) throw new AdminRefusedError("Senha com texto inválido; nada foi gravado.", "invalid_password");
      throw error;
    } finally {
      password = "";
      confirmation = "";
    }
  };

  const askOperator = () => askText("Nome completo de quem executa este comando", 3, 120);

  /** Demais administradores: outro administrador autoriza. O acesso só existe depois do cadastro de MFA (primeiro acesso). */
  const grantPlatformAdmin = async (client: RemoteMigrationClient, email: string, issuer: string): Promise<void> => {
    const trail = newTrail({ operation: "platform_admin_grant", mode: "standard", executedBy: await askOperator() });
    const granted = await withTrail(client, trail, async () => {
      trail.reason = await askText("Motivo (não inclua senhas nem códigos)", 10, 500);
      await refuseIf(readFlag(client, EMAIL_EXISTS_SQL, [email]), EMAIL_TAKEN, "email_taken");
      await confirm(["Operação: criar OUTRO administrador da plataforma, sem empresa", `Conta nova: ${email}`, `Quem autoriza: ${issuer}`], email);
      const passwordHash = await askPasswordHash();
      const accountId = newId();
      return authorize(client, issuer, (issuedBy) => {
        trail.targetAccountId = accountId;
        trail.issuedByAccountId = issuedBy.accountId;
        return {
          lock: [],
          before: () => recordOperation(client, trail, "started"),
          run: async (tx) => {
            await insertAccount(client, accountId, email, passwordHash);
            await writeAudited(client, GRANT_PLATFORM_ADMIN_SQL, [accountId, issuedBy.accountId]);
            await recordOperation(client, trail, "completed");
            const issued = await issueMfaBootstrapAuthorization({
              db: { transaction: (step) => step(tx) }, accountId, issuedByAccountId: issuedBy.accountId, ...(deps.random ? { random: deps.random } : {}),
            });
            return { ...issued, accountId };
          },
        };
      });
    });
    say(`Administrador da plataforma criado. Conta: ${granted.accountId}`);
    say("Ele só entra depois do primeiro acesso, com a senha, o código abaixo e o cadastro do autenticador.");
    showCode(granted);
  };

  const resetMfa = async (client: RemoteMigrationClient, target: Extract<AdminRequest, { command: "reset-mfa" }>): Promise<void> => {
    const { email, ttlMs } = target;
    const emergency = target.issuedBy === null;
    const trail: OperationTrail = newTrail({ operation: "mfa_reset", mode: emergency ? "emergency" : "standard", executedBy: await askOperator() });
    const result = await withTrail(client, trail, async () => {
      trail.reason = await askText("Motivo (não inclua senhas nem códigos)", 10, 500);
      const found = (await client.query(RESET_TARGET_SQL, [email])).rows[0];
      if (!found) throw new AdminRefusedError(RESET_TARGET_REFUSED, "target_not_found");
      const accountId = String(found.id);
      trail.targetAccountId = accountId;
      if (found.administrator !== true || found.has_mfa !== true) throw new AdminRefusedError(RESET_TARGET_REFUSED, "target_not_eligible");
      const refuseEmergency = () => refuseIf(readFlag(client, OTHER_ADMIN_WITH_MFA_SQL, [accountId]), EMERGENCY_REFUSED, "administrator_available");

      const effects = [
        `Conta: ${email}`,
        "Efeitos: desativa o autenticador, invalida os códigos de recuperação e os desafios, encerra TODAS as sessões",
        `e emite uma nova autorização de primeiro acesso, válida por ${ttlMs / 60_000} min`,
      ];
      const run = async (tx: DatabaseTransaction, issuedByAccountId: string | null) => {
        await recordOperation(client, trail, "completed");
        try {
          return await resetAccountMfa(tx, { accountId, issuedByAccountId, ttlMs, random: deps.random });
        } catch (error) {
          throw error instanceof MfaBootstrapError ? new AdminRefusedError(`${BOOTSTRAP_REFUSALS[error.reason]}. Nenhuma alteração foi feita.`, error.reason) : error;
        }
      };

      if (target.issuedBy !== null) {
        await confirm(["Operação: RECUPERAÇÃO de MFA", ...effects, `Quem autoriza: ${target.issuedBy}`], email);
        return authorize(client, target.issuedBy, (issuer) => {
          trail.issuedByAccountId = issuer.accountId;
          return { lock: [accountId], challengesOf: accountId, before: () => recordOperation(client, trail, "started"), run: (tx) => run(tx, issuer.accountId) };
        });
      }

      await refuseEmergency();
      say("RECUPERAÇÃO EMERGENCIAL: nenhum outro administrador confere este pedido, e o sistema NÃO verifica a identidade de");
      say("ninguém. Siga antes o procedimento de docs/backend-mfa.md. O que você declarar fica registrado e não pode ser apagado.");
      trail.requestedBy = await askText("Nome completo de quem solicitou", 3, 120);
      trail.identityCheck = await askText("Como a identidade foi verificada, por qual contato e quando", 10, 500);
      await confirm(
        ["Operação: RECUPERAÇÃO EMERGENCIAL de MFA", ...effects, `Solicitante: ${trail.requestedBy}`, "Quem autoriza: ninguém (nenhum outro administrador tem MFA ativo)"],
        `EMERGENCIA ${email}`,
      );
      await recordOperation(client, trail, "started");
      return inTransaction(client, async () => {
        const tx = joinedTransaction(client);
        await tx.query(LOCK_OPERATION_ACCOUNTS_SQL, [[accountId]]);
        await tx.query(LOCK_OPEN_CHALLENGES_SQL, [accountId]);
        await client.query(LOCK_MFA_FACTORS_SQL);
        await refuseEmergency();
        return run(tx, null);
      });
    });
    say(`MFA recuperado${emergency ? " em EMERGÊNCIA" : ""}. Operação: ${trail.operationId}`);
    say(`Códigos de recuperação invalidados: ${result.codesRevoked}. Sessões encerradas: ${result.sessionsRevoked}.`);
    say("A pessoa refaz o primeiro acesso com a senha atual, o código abaixo e um novo cadastro do autenticador.");
    showCode(result);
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
        if (request.issuedBy !== null) return grantPlatformAdmin(client, email, request.issuedBy);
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

      case "reset-mfa":
        return resetMfa(client, request);

      case "issue-mfa-bootstrap": {
        const prepared = await prepareBootstrap(client, request, confirm);
        const issued =
          request.issuedBy === null
            ? await inTransaction(client, () => issueBootstrap(client, request, prepared.accountId, null, deps.random))
            : await authorize(client, request.issuedBy, ({ accountId }) => ({
                lock: [prepared.accountId],
                run: () => issueBootstrap(client, request, prepared.accountId, accountId, deps.random),
              }));
        say("Autorização emitida.");
        showCode(issued);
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

export function confirmationPhrase(command: AdminRequest["command"], target: Pick<RemoteMigrationConfig, "host" | "database">, subject?: string): string {
  return `${command}${subject === undefined ? "" : ` ${subject}`} ${target.database}@${target.host}`;
}

const BOOTSTRAP_REFUSALS: Record<MfaBootstrapFailure, string> = {
  invalid_input: "dados inválidos",
  target_not_eligible: "a conta não existe, está inativa, não administra a plataforma nem uma empresa em operação, ou já tem MFA ativo",
  issuer_not_authorized: ISSUER_NOT_AUTHORIZED,
  already_open: "a conta já tem uma autorização não usada; use --replace para revogá-la e emitir outra",
  revoker_not_authorized: "a autorização anterior foi emitida por um administrador: revogá-la exige --issued-by",
  revocation_refused: "o banco recusou a revogação da autorização anterior",
};
const RESET_TARGET_REFUSED = "a conta não existe, está inativa, não administra a plataforma nem uma empresa em operação, ou não tem MFA ativo. Nenhuma alteração foi feita.";
const EMERGENCY_REFUSED = "existe outro administrador da plataforma com MFA ativo: ele autoriza a recuperação, com --issued-by. Nenhuma alteração foi feita.";
const ISSUER_REQUIRED = "já existe administrador da plataforma com MFA ativo: identifique quem autoriza com --issued-by. Nada foi gravado.";

const refuseBootstrap = (reason: MfaBootstrapFailure) => new AdminRefusedError(`${BOOTSTRAP_REFUSALS[reason]}. Nada foi gravado.`);

/** Conferências que dão o motivo claro, e a confirmação do operador. */
async function prepareBootstrap(
  client: RemoteMigrationClient,
  request: Extract<AdminRequest, { command: "issue-mfa-bootstrap" }>,
  confirm: (details: readonly string[]) => Promise<void>,
): Promise<{ accountId: string }> {
  if (request.issuedBy === null) await refuseIf(readFlag(client, ADMIN_WITH_MFA_SQL), ISSUER_REQUIRED);
  const target = (await client.query(BOOTSTRAP_ACCOUNT_SQL, [request.email])).rows[0];
  if (!target) throw refuseBootstrap("target_not_eligible");
  if (target.pending !== null && !request.replace) throw refuseBootstrap("already_open");

  await confirm([
    `Operação: autorizar o primeiro cadastro de MFA de ${request.email}, por ${request.ttlMs / 60_000} min`,
    request.issuedBy === null ? "Quem autoriza: ninguém (emergência: nenhum administrador da plataforma tem MFA)" : `Quem autoriza: ${request.issuedBy}`,
    ...(target.pending === null ? [] : [`A autorização anterior (${target.pending === "expired" ? "vencida" : "AINDA VÁLIDA"}) será revogada`]),
  ]);
  return { accountId: String(target.id) };
}

/** Dentro da transação do chamador. */
async function issueBootstrap(
  client: RemoteMigrationClient,
  request: Extract<AdminRequest, { command: "issue-mfa-bootstrap" }>,
  accountId: string,
  issuedByAccountId: string | null,
  random: RandomSource | undefined,
): Promise<{ token: Secret<string>; expiresAt: Date }> {
  const db: Pick<Database, "transaction"> = { transaction: (step) => step(joinedTransaction(client)) };
  try {
    if (request.replace) await revokeMfaBootstrapAuthorization({ db, accountId, revokedByAccountId: issuedByAccountId });
    const issued = await issueMfaBootstrapAuthorization({ db, accountId, issuedByAccountId, ttlMs: request.ttlMs, ...(random ? { random } : {}) });
    if (issuedByAccountId === null) {
      // Depois da emissão: a conta já está travada, na mesma ordem (conta → fator) usada ao ativar um fator.
      await client.query(LOCK_MFA_FACTORS_SQL);
      await refuseIf(readFlag(client, ADMIN_WITH_MFA_SQL), ISSUER_REQUIRED);
    }
    return issued;
  } catch (error) {
    if (error instanceof MfaBootstrapError) throw refuseBootstrap(error.reason);
    throw error;
  }
}
