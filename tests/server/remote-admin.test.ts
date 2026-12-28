import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigError } from "../../server/src/config/env.ts";
import { hashMigrationContent } from "../../server/src/infra/database/migration-manifest.ts";
import { MIGRATION_LOCK_KEY, REMOTE_TARGET_CHECK_SQL, type RemoteMigrationClient } from "../../server/src/infra/database/remote-migrations.ts";
import {
  BOOTSTRAP_ISSUER_SQL,
  ISSUE_BOOTSTRAP_SQL,
  LOCK_BOOTSTRAP_TARGET_SQL,
  REVOKE_BOOTSTRAP_SQL,
} from "../../server/src/modules/auth/mfa/mfa-bootstrap.ts";
import { COUNT_LOGIN_ATTEMPTS_SQL, FIND_LOGIN_ACCOUNT_SQL, RECORD_LOGIN_FAILED_SQL } from "../../server/src/modules/auth/login/login-repository.ts";
import {
  COUNT_MFA_ATTEMPTS_SQL,
  DATABASE_NOW_SQL,
  LOCK_MFA_FACTOR_SQL,
  READ_MFA_ATTEMPT_STATE_SQL,
  RECORD_MFA_EVENT_SQL,
  RECORD_TOTP_STEP_SQL,
} from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import { sealTotpSecret } from "../../server/src/modules/auth/mfa/totp-secret-box.ts";
import { totpAt } from "../../server/src/modules/auth/mfa/totp.ts";
import { LOCK_OPERATION_ACCOUNTS_SQL } from "../../server/src/modules/platform-admin/mfa-reset.ts";
import { fakeMfaKey, fakeMfaKeyEntry, fakeMfaKeyRing } from "./support/mfa-keys.ts";
import { LOCK_REVOCATION_ACCOUNTS_SQL } from "../../server/src/modules/auth/mfa/mfa-bootstrap-revocation-repository.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { isStrongNewPassword } from "../../server/src/modules/platform-admin/operator-input.ts";
import {
  ADMIN_STATUS_SQL,
  ADMIN_WITH_MFA_SQL,
  AdminOutcomeUnknownError,
  AdminRefusedError,
  ANY_PLATFORM_ADMIN_SQL,
  BOOTSTRAP_ACCOUNT_SQL,
  confirmationPhrase,
  EMAIL_EXISTS_SQL,
  INSERT_ACCOUNT_SQL,
  INSERT_PLATFORM_ADMIN_SQL,
  INSERT_SUPER_ADMIN_SQL,
  INSERT_TENANT_SQL,
  LOCK_MFA_FACTORS_SQL,
  LOCK_PLATFORM_ADMINS_SQL,
  LOCK_TENANTS_SQL,
  parseAdminArgs,
  runRemoteAdmin,
  TENANT_NAME_EXISTS_SQL,
} from "../../server/src/modules/platform-admin/remote-admin.ts";
import { fakeTerminal } from "./support/fake-terminal.ts";
import { TEST_CA } from "./support/test-ca.ts";

/**
 * Administração inicial em production, sem banco: o fluxo real sobre um banco falso com transação de verdade (nada fica
 * sem COMMIT). O comportamento no PostgreSQL está em remote-admin.integration.test.ts; recuperação de MFA e segundo
 * administrador, em admin-mfa-reset.integration.test.ts. Credenciais fictícias.
 */

const DB_PASSWORD = "senhaRemotaFicticia";
const HOST = "db.torres.exemplo.test";
const PASSWORD = "Senha-Conta-Ficticia-1";
const ADMIN = "admin@exemplo.test";
const TARGET = { host: HOST, database: "torres_prod" };

let root: string, caFile: string;
/** Hash real da senha do emissor (`hash: ""` nas contas abaixo). */
let issuerHash: string;
beforeAll(async () => {
  issuerHash = await createPasswordHasher({ config: { argon2id: { memoryKib: 19_456, passes: 2, parallelism: 1 }, maxConcurrency: 1, maxQueued: 0 } }).hash(PASSWORD);
  root = mkdtempSync(path.join(tmpdir(), "torres-admin-"));
  caFile = path.join(root, "ca.pem");
  writeFileSync(caFile, TEST_CA);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  NODE_ENV: "production",
  MIGRATION_DATABASE_URL: `postgresql://torres_owner:${DB_PASSWORD}@${HOST}:5432/torres_prod`,
  MIGRATION_DATABASE_TLS: "verify",
  MIGRATION_DATABASE_TLS_CA_FILE: caFile,
  MIGRATION_EXPECTED_HOST: HOST,
  MIGRATION_EXPECTED_PORT: "5432",
  MIGRATION_EXPECTED_DATABASE: "torres_prod",
  ...over,
});

const MIGRATION = "20260101000000000_mig-a";
const content = "-- Up Migration\nSELECT 1;\n-- Down Migration\nSELECT 1;\n";
const FILES = [{ name: MIGRATION, content, sha256: hashMigrationContent(content) }];

// ---------------------------------------------------------------------------
// Banco falso
// ---------------------------------------------------------------------------

/** Chaves da API, só para os comandos com --issued-by. */
const ISSUER_KEYS = { MFA_ENCRYPTION_KEYS: fakeMfaKeyEntry(1, 31), MFA_ENCRYPTION_KEY_VERSION: "1", AUTH_RATE_LIMIT_HMAC_KEY: fakeMfaKey(103).toString("base64url") };
const ISSUER_SECRET = fakeMfaKey(7).subarray(0, 20);
const FACTOR_ID = "00000000-0000-4000-8000-00000000f001";

interface Account {
  id: string;
  email: string;
  hash: string;
  admin?: "active" | "revoked";
  mfa?: boolean;
}
interface Authorization {
  accountId: string;
  issuer: string | null;
  /** Hexadecimal. */
  tokenHash: string | null;
  state: "valid" | "expired" | "consumed" | "revoked";
}
interface State {
  accounts: Account[];
  tenants: Array<{ id: string; name: string; status: string }>;
  memberships: Array<{ accountId: string; tenantId: string }>;
  authorizations: Authorization[];
  events: string[];
}

const pgError = (code: string, constraint?: string) => Object.assign(new Error(`detalhe do driver com ${PASSWORD} e ${DB_PASSWORD}`), { code, constraint });
const READS = [REMOTE_TARGET_CHECK_SQL, EMAIL_EXISTS_SQL, ANY_PLATFORM_ADMIN_SQL, TENANT_NAME_EXISTS_SQL, ADMIN_WITH_MFA_SQL, BOOTSTRAP_ACCOUNT_SQL, ADMIN_STATUS_SQL];

class FakeDatabase {
  committed: State;
  private staged: State | null = null;
  check: Record<string, unknown> = {
    database_matches: true, role_matches: true, owns_database: true, admin_attributes: false, admin_membership: false, groups_found: 4, unsafe_group: false, can_set_laudo_verifier: true,
  };
  history = [MIGRATION];
  lockFree = true;
  auditWrites = 1;
  /** Tentativas de senha já contadas na janela do emissor. */
  passwordAttempts = 0;
  lastStep = 1;
  commit: () => string = () => "COMMIT";
  before: (sql: string) => void = () => undefined;
  queries: string[] = [];
  configs: unknown[] = [];
  connections = 0;

  constructor(state: Partial<State> = {}) {
    this.committed = { accounts: [], tenants: [], memberships: [], authorizations: [], events: [], ...state };
  }

  /** Tudo o que não é leitura, trava consultiva ou transação somente leitura. */
  get writes() {
    return this.queries.filter((sql) => !READS.includes(sql) && !/^(SELECT|ROLLBACK$|BEGIN TRANSACTION .*READ ONLY$)/.test(sql));
  }

  createClient = (config: unknown): RemoteMigrationClient => {
    this.configs.push(config);
    this.connections += 1;
    return {
      connect: async () => undefined,
      on: () => undefined,
      end: async () => void (this.staged = null),
      query: async (sql: string, values: unknown[] = []) => {
        this.queries.push(sql);
        this.before(sql);
        if (sql === "BEGIN") this.staged = structuredClone(this.committed);
        if (sql === "ROLLBACK") this.staged = null;
        if (sql === "COMMIT") {
          const command = this.commit();
          if (command === "COMMIT") this.committed = this.staged!;
          this.staged = null;
          return { rows: [], command };
        }
        return { rows: this.answer(sql, values) };
      },
    };
  };

  private answer(sql: string, values: unknown[]): Array<Record<string, unknown>> {
    const state = this.staged ?? this.committed;
    const [first, second, third] = values as [string, string, string];
    const account = (id: string) => state.accounts.find((item) => item.id === id);
    const open = (id: string) => state.authorizations.find((item) => item.accountId === id && (item.state === "valid" || item.state === "expired"));
    // Prova do emissor: a senha é conferida antes da transação, como no login da API.
    switch (sql) {
      case COUNT_LOGIN_ATTEMPTS_SQL:
        this.passwordAttempts += 1;
        return ["login_email", "login_ip"].map((scope) => ({ scope, attempt_count: this.passwordAttempts, retry_after_ms: 1 }));
      case FIND_LOGIN_ACCOUNT_SQL: {
        const found = state.accounts.find((item) => item.email === first);
        if (!found) return [];
        return [{
          id: found.id, password_hash: found.hash === "" ? issuerHash : found.hash, password_algo: "argon2id", account_status: "active", locked: false, platform_admin_status: found.admin ?? null,
          has_active_membership: false, eligible_tenants: [], mfa_active: found.mfa === true,
        }];
      }
      case RECORD_LOGIN_FAILED_SQL:
        state.events.push(`login_failed:${first}`);
        return [];
    }
    const written = (event: string) => {
      if (this.auditWrites === 1) state.events.push(event);
      return [{ written: 1, audited: this.auditWrites }];
    };
    if (/INSERT|UPDATE|LOCK TABLE/.test(sql) && this.staged === null) throw new Error(`escrita fora de transação: ${sql}`);
    switch (sql) {
      case REMOTE_TARGET_CHECK_SQL: return [this.check];
      case EMAIL_EXISTS_SQL: return [{ taken: state.accounts.some((item) => item.email === first) }];
      case ANY_PLATFORM_ADMIN_SQL: return [{ taken: state.accounts.some((item) => item.admin) }];
      case TENANT_NAME_EXISTS_SQL: return [{ taken: state.tenants.some((item) => item.name.toLowerCase() === first.toLowerCase()) }];
      case ADMIN_WITH_MFA_SQL: return [{ exists: state.accounts.some((item) => item.admin === "active" && item.mfa) }];
      case BOOTSTRAP_ACCOUNT_SQL: {
        const found = state.accounts.find((item) => item.email === first);
        return found ? [{ id: found.id, pending: open(found.id)?.state ?? null }] : [];
      }
      case INSERT_ACCOUNT_SQL:
        if (state.accounts.some((item) => item.email === second)) throw pgError("23505", "accounts_email_key");
        state.accounts.push({ id: first, email: second, hash: third });
        return [{ id: first }];
      case INSERT_PLATFORM_ADMIN_SQL:
        account(first)!.admin = "active";
        return written(`platform_admin_granted:${first}`);
      case INSERT_TENANT_SQL:
        state.tenants.push({ id: first, status: second, name: third });
        return [{ id: first }];
      case INSERT_SUPER_ADMIN_SQL:
        state.memberships.push({ accountId: first, tenantId: second });
        return written(`tenant_provisioned:${first}:${second}`);
      case LOCK_BOOTSTRAP_TARGET_SQL: {
        const target = account(first);
        const administrator = target?.admin === "active" || state.memberships.some((item) => item.accountId === first);
        return target ? [{ active: true, administrator, has_mfa: target.mfa === true, has_open: open(first) !== undefined }] : [];
      }
      case LOCK_OPERATION_ACCOUNTS_SQL: return [];
      case LOCK_MFA_FACTOR_SQL: {
        const sealed = sealTotpSecret(ISSUER_SECRET, { accountId: first, factorId: FACTOR_ID }, fakeMfaKeyRing(1, [1, 31]));
        return account(first)?.mfa
          ? [{
              id: FACTOR_ID, account_id: first, status: "active", secret_ciphertext: sealed.ciphertext, secret_nonce: sealed.nonce, key_version: 1,
              created_at: new Date(0), pending_expires_at: new Date(1), confirmed_at: new Date(1), last_used_step: this.lastStep,
            }]
          : [];
      }
      case READ_MFA_ATTEMPT_STATE_SQL: return [{ exceeded: 0, last_exceeded_ms: null, ip_failures: 0, window_retry_ms: 1, now_ms: Date.now() }];
      case DATABASE_NOW_SQL: return [{ now_ms: Date.now() }];
      case RECORD_TOTP_STEP_SQL:
        this.lastStep = Number(third);
        return [{ last_used_step: third }];
      case RECORD_MFA_EVENT_SQL:
        state.events.push(`${second}:${first}`);
        return [];
      case COUNT_MFA_ATTEMPTS_SQL: return [{ scope: "mfa_account", attempt_count: 1, retry_after_ms: 1 }];
      case BOOTSTRAP_ISSUER_SQL: return [{ authorized: account(first)?.admin === "active" && account(first)?.mfa === true }];
      case REVOKE_BOOTSTRAP_SQL: {
        const current = open(first);
        if (!current) return [{ revoked: 0 }];
        if (current.issuer !== null && second === null) throw pgError("23514");
        current.state = "revoked";
        state.events.push(`mfa_bootstrap_revoked:${first}`);
        return [{ revoked: 1 }];
      }
      case ISSUE_BOOTSTRAP_SQL:
        if (open(first)) throw pgError("23505");
        state.authorizations.push({ accountId: first, tokenHash: (values[1] as Buffer).toString("hex"), issuer: third, state: "valid" });
        if (this.auditWrites === 1) state.events.push(`mfa_bootstrap_issued:${first}`);
        return [{ expires_at: new Date(Date.UTC(2027, 0, 1, 12)), audit_count: this.auditWrites }];
      case ADMIN_STATUS_SQL:
        return [{ admins_active: 1, admins_with_mfa: 0, admins_inactive: 0, tenants_operating: 2, tenants_stopped: 0, tenants_without_admin: 0, super_admins_without_mfa: 2, bootstraps_valid: 1, bootstraps_expired: 0 }];
      case "BEGIN": case "ROLLBACK": case "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY":
      case LOCK_PLATFORM_ADMINS_SQL: case LOCK_TENANTS_SQL: case LOCK_MFA_FACTORS_SQL: case LOCK_REVOCATION_ACCOUNTS_SQL:
        return [];
    }
    if (sql.includes("pg_try_advisory_lock")) {
      expect(values).toEqual([MIGRATION_LOCK_KEY]);
      return [{ locked: this.lockFree }];
    }
    if (sql.includes("to_regclass")) return [{ exists: true }];
    if (sql.startsWith("SELECT name FROM")) return this.history.map((name) => ({ name }));
    throw new Error(`consulta inesperada: ${sql}`);
  }
}

const CREATE_ADMIN = ["create-platform-admin", "--email", ` ${ADMIN.toUpperCase()} `];
const CREATE_TENANT = ["create-tenant", "--name", "Vistorias Ltda", "--status", "trial", "--admin-email", "dona@exemplo.test"];
const ISSUE = ["issue-mfa-bootstrap", "--email", ADMIN];
const phrase = (argv: readonly string[]) => confirmationPhrase(argv[0] as "status", TARGET);
/** Respostas certas do operador para cada comando. */
const answersFor = (argv: readonly string[]) => [phrase(argv), ...(argv[0] === "issue-mfa-bootstrap" ? [] : [PASSWORD, PASSWORD])];

let nextId = 0;
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
beforeEach(() => {
  nextId = 0;
});

interface RunOptions {
  answers?: readonly string[];
  interactive?: boolean;
  env?: Record<string, string | undefined>;
}
async function run(db: FakeDatabase, argv: readonly string[], options: RunOptions = {}) {
  const screen = fakeTerminal(options.answers ?? answersFor(argv), options.interactive);
  let error: unknown;
  await runRemoteAdmin({
    argv,
    env: options.env ?? env(),
    input: screen.input,
    output: screen.output,
    createClient: db.createClient,
    loadMigrations: async () => FILES,
    newId: () => id(++nextId),
  }).catch((e: unknown) => (error = e));
  const text = screen.text();
  // Vale para TODA execução: nem senha, nem hash, nem credencial, no terminal ou no erro.
  for (const visible of [text, String((error as Error | undefined)?.message)]) expect(visible).not.toMatch(new RegExp(`${PASSWORD}|${DB_PASSWORD}|\\$argon2|torres_owner|postgres(ql)?:`));
  return { error: error as Error | undefined, text, left: screen.left };
}

const admin = (over: Partial<Account> = {}): Account => ({ id: id(900), email: ADMIN, hash: "x", admin: "active", ...over });
const issuer: Account = { id: id(901), email: "chefe@exemplo.test", hash: "", admin: "active", mfa: true };
const COMMANDS: Array<[string, readonly string[], () => Partial<State>]> = [
  ["create-platform-admin", CREATE_ADMIN, () => ({})],
  ["create-tenant", CREATE_TENANT, () => ({})],
  ["issue-mfa-bootstrap", ISSUE, () => ({ accounts: [admin()] })],
];

/** Recusa sem nenhum efeito: nada confirmado e (salvo `began`) nenhuma instrução de escrita enviada. */
function expectNothingWritten(db: FakeDatabase, before: State, options: { began?: boolean } = {}) {
  expect(db.committed).toEqual(before);
  if (!options.began) expect(db.writes).toEqual([]);
}
const snapshot = (db: FakeDatabase) => structuredClone(db.committed);

// ---------------------------------------------------------------------------

describe("argumentos", () => {
  it("cada comando aceita só as próprias opções", () => {
    expect(parseAdminArgs(["status"])).toEqual({ command: "status" });
    expect(parseAdminArgs(CREATE_ADMIN)).toEqual({ command: "create-platform-admin", email: ADMIN, issuedBy: null });
    expect(parseAdminArgs([...CREATE_ADMIN, "--issued-by", "chefe@exemplo.test"])).toMatchObject({ issuedBy: "chefe@exemplo.test" });
    expect(parseAdminArgs(["reset-mfa", "--email", ADMIN, "--issued-by", "chefe@exemplo.test"])).toEqual({ command: "reset-mfa", email: ADMIN, issuedBy: "chefe@exemplo.test", ttlMs: 3_600_000 });
    expect(parseAdminArgs(["reset-mfa", "--email", ADMIN, "--emergency", "--ttl-minutes", "30"])).toEqual({ command: "reset-mfa", email: ADMIN, issuedBy: null, ttlMs: 1_800_000 });
    expect(parseAdminArgs(CREATE_TENANT)).toEqual({ command: "create-tenant", name: "Vistorias Ltda", status: "trial", email: "dona@exemplo.test" });
    expect(parseAdminArgs(["issue-mfa-bootstrap", `--email=${ADMIN}`, "--issued-by", "chefe@exemplo.test", "--ttl-minutes", "5", "--replace"])).toEqual({
      command: "issue-mfa-bootstrap", email: ADMIN, issuedBy: "chefe@exemplo.test", ttlMs: 300_000, replace: true,
    });
    expect(parseAdminArgs(ISSUE)).toMatchObject({ issuedBy: null, ttlMs: 3_600_000, replace: false });
  });

  it.each<[string, readonly string[]]>([
    ["sem comando", []],
    ["comando desconhecido", ["drop"]],
    ["nome herdado de Object", ["constructor"]],
    ["opção de outro comando", ["status", "--email", ADMIN]],
    ["valor solto", ["create-platform-admin", "valor-solto"]],
    ["sem e-mail", ["create-platform-admin"]],
    ["e-mail inválido", ["create-platform-admin", "--email", "valor-solto"]],
    ["opção repetida", [...CREATE_ADMIN, "--email", ADMIN]],
    ["opção sem valor", ["create-platform-admin", "--email"]],
    ["empresa sem status", ["create-tenant", "--name", "A", "--admin-email", ADMIN]],
    ["status fora da lista", ["create-tenant", "--name", "A", "--status", "suspended", "--admin-email", ADMIN]],
    ["empresa sem nome", ["create-tenant", "--status", "trial", "--admin-email", ADMIN]],
    ["prazo curto", [...ISSUE, "--ttl-minutes", "4"]],
    ["prazo longo", [...ISSUE, "--ttl-minutes", "1441"]],
    ["emissor igual ao alvo", [...ISSUE, "--issued-by", ADMIN]],
    ["--replace com valor", [...ISSUE, "--replace=sim"]],
    ["administrador que concede o próprio acesso", [...CREATE_ADMIN, "--issued-by", ADMIN]],
    ["recuperação sem dizer quem autoriza", ["reset-mfa", "--email", ADMIN]],
    ["recuperação com emissor e emergência juntos", ["reset-mfa", "--email", ADMIN, "--issued-by", "chefe@exemplo.test", "--emergency"]],
    ["recuperação autorizada pelo próprio alvo", ["reset-mfa", "--email", ADMIN, "--issued-by", ADMIN.toUpperCase()]],
    ["--emergency com valor", ["reset-mfa", "--email", ADMIN, "--emergency=sim"]],
    ["--emergency em outro comando", [...ISSUE, "--emergency"]],
    ["emissor sem as chaves da API", [...ISSUE, "--issued-by", "chefe@exemplo.test"]],
    ...["--password", "--senha=valor-solto", "-p", "--secret", "--pass=valor-solto"].map((option): [string, string[]] => [`senha por ${option.split("=")[0]}`, [...CREATE_ADMIN, option, "valor-solto"]]),
  ])("%s → recusado sem conectar e sem repetir o valor", async (_label, argv) => {
    const db = new FakeDatabase();
    const { error } = await run(db, argv, { answers: [] });
    expect(error).toBeInstanceOf(AdminRefusedError);
    expect(error!.message).not.toContain("valor-solto");
    expect(db.connections).toBe(0);
  });
});

describe("configuração", () => {
  it.each<[string, Record<string, string | undefined>, string]>([
    ["NODE_ENV development", { NODE_ENV: "development" }, "NODE_ENV=production"],
    ["sem TLS", { MIGRATION_DATABASE_TLS: "disable" }, "MIGRATION_DATABASE_TLS=verify"],
    ["host divergente", { MIGRATION_EXPECTED_HOST: "outro.exemplo.test" }, "host"],
    ["banco divergente", { MIGRATION_EXPECTED_DATABASE: "outro" }, "banco"],
    ["outro papel", { MIGRATION_DATABASE_URL: `postgresql://torres_app:${DB_PASSWORD}@${HOST}:5432/torres_prod` }, "papel dono"],
    ["credencial de outro processo", { AUTH_CLEANUP_DATABASE_URL: "" }, "AUTH_CLEANUP_DATABASE_URL"],
    ["PGOPTIONS", { PGOPTIONS: "-c role=x" }, "PG*"],
    ["parâmetro de hash fora da faixa", { PASSWORD_ARGON2_MEMORY_KIB: "1" }, "PASSWORD_ARGON2_MEMORY_KIB"],
    ...["ADMIN_PASSWORD", "PASSWORD", "TORRES_SENHA", "PASSWORD_FILE", "account_passwd"].map((name): [string, Record<string, string>, string] => [`senha em ${name}`, { [name]: PASSWORD }, "variável de senha"]),
  ])("%s → recusada sem conectar", async (_label, over, message) => {
    for (const argv of [["status"], CREATE_ADMIN]) {
      const db = new FakeDatabase();
      const { error } = await run(db, argv, { answers: [], env: env(over) });
      expect(error).toBeInstanceOf(ConfigError);
      expect(error!.message).toContain(message);
      expect(db.connections).toBe(0);
    }
  });

  it("parâmetros do hash são aceitos; sessão com TLS conferido e prazos", async () => {
    const db = new FakeDatabase();
    expect((await run(db, ["status"], { answers: [], env: env({ PASSWORD_ARGON2_PASSES: "3" }) })).error).toBeUndefined();
    expect(db.configs[0]).toMatchObject({ host: HOST, ssl: { rejectUnauthorized: true, ca: TEST_CA }, statement_timeout: 15_000, idle_in_transaction_session_timeout: 30_000, lock_timeout: 10_000 });
  });
});

describe("status", () => {
  it("só leitura, sem exigir terminal, só contagens", async () => {
    const db = new FakeDatabase({ accounts: [admin()] });
    const { error, text } = await run(db, ["status"], { answers: [], interactive: false });
    expect(error).toBeUndefined();
    expect(db.writes).toEqual([]);
    expect(db.queries).toContain("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
    expect(db.queries.join()).not.toContain("advisory");
    expect(text).toContain("Administradores da plataforma ativos: 1");
    expect(text).not.toMatch(/@|00000000-/);
    expect(ADMIN_STATUS_SQL).not.toMatch(/\bemail\b|display_name|token_hash/);
  });
});

describe.each(COMMANDS)("%s: recusas sem nenhuma escrita", (_name, argv, state) => {
  let db: FakeDatabase;
  let before: State;
  beforeEach(() => {
    db = new FakeDatabase(state());
    before = snapshot(db);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["destino incorreto", { database_matches: false }, "wrong_database"],
    ["papel incorreto", { role_matches: false }, "wrong_role"],
    ["não é dono do banco", { owns_database: false }, "not_database_owner"],
    ["privilégios excessivos", { admin_attributes: true }, "admin_attributes"],
    ["membro de papel administrativo", { admin_membership: true }, "admin_membership"],
    ["grupo ausente", { groups_found: 3 }, "missing_group"],
    ["verificação inconclusiva", { role_matches: null }, "verification_failed"],
  ])("%s", async (_label, change, reason) => {
    Object.assign(db.check, change);
    const { error } = await run(db, argv, { answers: [] });
    expect(error).toBeInstanceOf(AdminRefusedError);
    expect(error!.message).toContain(reason);
    expect(error!.message).not.toContain("Migrations remotas recusadas");
    expectNothingWritten(db, before);
  });

  it("sem terminal interativo → nem conecta", async () => {
    const { error } = await run(db, argv, { answers: [], interactive: false });
    expect(error!.message).toContain("terminal interativo");
    expect(db.connections).toBe(0);
  });

  it.each([["vazia", ""], ["sim", "sim"], ["outro banco", `${argv[0]} torres_dev@${HOST}`], ["outra operação", `status torres_prod@${HOST}`], ["cancelada", "\u0003"]])(
    "confirmação %s → antes de pedir a senha",
    async (_label, answer) => {
      const { error, text } = await run(db, argv, { answers: [answer, PASSWORD, PASSWORD] });
      expect(error).toBeInstanceOf(AdminRefusedError);
      expect(text).not.toContain("Senha");
      expectNothingWritten(db, before);
    },
  );

  it("migration pendente ou outra execução em andamento", async () => {
    db.history = [];
    expect((await run(db, argv, { answers: [] })).error!.message).toContain("pendente");
    db.history = [MIGRATION];
    db.lockFree = false;
    db.queries = [];
    expect((await run(db, argv, { answers: [] })).error!.message).toContain("em andamento");
    expect(db.queries).toHaveLength(1); // a trava vem antes de tudo
    expectNothingWritten(db, before);
  });

  it("falha em CADA instrução da transação → ROLLBACK, nada confirmado, sem texto do driver", async () => {
    await run(db, argv);
    const inside = db.queries.slice(db.queries.lastIndexOf("BEGIN") + 1, db.queries.lastIndexOf("COMMIT"));
    expect(inside.length).toBeGreaterThan(2);
    for (const statement of new Set(inside)) {
      const failing = new FakeDatabase(state());
      const start = snapshot(failing);
      failing.before = (sql) => {
        if (sql === statement && failing.queries.includes("BEGIN")) throw pgError("57014");
      };
      const { error } = await run(failing, argv);
      expect(error, statement).toBeInstanceOf(AdminRefusedError);
      expect(error!.message, statement).toContain("57014");
      expect(failing.queries.at(-1), statement).toBe("ROLLBACK");
      expectNothingWritten(failing, start, { began: true });
    }
  });

  it("auditoria não gravada → tudo desfeito e nenhum código exibido", async () => {
    db.auditWrites = 0;
    const { error, text } = await run(db, argv);
    expect(error).toBeInstanceOf(AdminRefusedError);
    expect(text).not.toMatch(/Código|criad[ao]\b.*:/);
    expect(db.queries).not.toContain("COMMIT");
    expectNothingWritten(db, before, { began: true });
  });

  it("COMMIT: resultado incerto é informado; recusa do servidor é recusa; nunca exibe código", async () => {
    const cases: Array<[() => string, unknown]> = [
      [() => { throw pgError("ECONNRESET"); }, AdminOutcomeUnknownError],
      [() => "", AdminOutcomeUnknownError],
      [() => "ROLLBACK", AdminRefusedError],
      [() => { throw pgError("23503"); }, AdminRefusedError],
    ];
    for (const [commit, type] of cases) {
      db.commit = commit;
      const { error, text } = await run(db, argv);
      expect(error).toBeInstanceOf(type);
      expect(text).not.toMatch(/Código|criad[ao]\b.*:/);
    }
    expectNothingWritten(db, before, { began: true });
  });

  it("repetir não duplica nem altera nada", async () => {
    expect((await run(db, argv)).error).toBeUndefined();
    const after = snapshot(db);
    db.queries = [];
    expect((await run(db, argv, { answers: [] })).error).toBeInstanceOf(AdminRefusedError);
    expectNothingWritten(db, after);
  });
});

describe("criar o primeiro administrador", () => {
  it("conta ativa com hash da política atual, administrador e auditoria, numa transação com a tabela travada", async () => {
    const db = new FakeDatabase();
    const { error, text, left } = await run(db, CREATE_ADMIN);
    expect(error).toBeUndefined();
    expect(left).toEqual([]);
    expect(db.writes).toEqual(["BEGIN", LOCK_PLATFORM_ADMINS_SQL, INSERT_ACCOUNT_SQL, INSERT_PLATFORM_ADMIN_SQL, "COMMIT"]);
    expect(db.committed).toMatchObject({ accounts: [{ id: id(1), email: ADMIN, admin: "active" }], memberships: [], events: [`platform_admin_granted:${id(1)}`] });
    const hasher = createPasswordHasher({ config: { argon2id: { memoryKib: 19_456, passes: 2, parallelism: 1 }, maxConcurrency: 1, maxQueued: 0 } });
    expect(await hasher.verify(PASSWORD, { hash: db.committed.accounts[0]!.hash, algorithm: "argon2id" })).toMatchObject({ ok: true });
    expect(text).toContain(`banco torres_prod em ${HOST}:5432`);
    // A senha não deixa rastro, nem como asteriscos.
    expect(text).toContain("Senha da conta (oculta): \n");
  });

  it.each<[string, Account]>([
    ["administrador ativo", admin({ email: "outro@exemplo.test" })],
    ["administrador revogado", admin({ email: "outro@exemplo.test", admin: "revoked" })],
    ["e-mail de uma conta comum (não é promovida)", { id: id(800), email: ADMIN, hash: "x" }],
  ])("%s → recusado", async (_label, existing) => {
    const db = new FakeDatabase({ accounts: [existing] });
    const before = snapshot(db);
    expect((await run(db, CREATE_ADMIN, { answers: [] })).error).toBeInstanceOf(AdminRefusedError);
    expectNothingWritten(db, before);
  });

  it("outro administrador ou a mesma conta criados enquanto o operador digitava → recusado dentro da transação", async () => {
    for (const other of [admin({ email: "outro@exemplo.test" }), { id: id(800), email: ADMIN, hash: "x" }]) {
      const db = new FakeDatabase();
      db.before = (sql) => {
        if (sql === "BEGIN") db.committed.accounts.push(other);
      };
      expect((await run(db, CREATE_ADMIN)).error).toBeInstanceOf(AdminRefusedError);
      expect(db.committed.accounts).toEqual([other]);
      expect(db.queries).not.toContain(INSERT_ACCOUNT_SQL);
    }
  });

  it("corrida pelo e-mail na própria inserção (índice único) → recusado", async () => {
    const db = new FakeDatabase();
    db.before = (sql) => {
      if (sql === INSERT_ACCOUNT_SQL) throw pgError("23505", "accounts_email_key");
    };
    expect((await run(db, CREATE_ADMIN)).error!.message).toContain("já existe uma conta");
    expect(db.committed.accounts).toEqual([]);
  });

  it.each([
    ["vazia", "", ""],
    ["confirmação diferente", PASSWORD, "Outra-Senha-1"],
    ["fraca", "senhafraca", "senhafraca"],
    ["longa demais", `Aa1-${"x".repeat(1024)}`, `Aa1-${"x".repeat(1024)}`],
  ])("senha %s → recusada, nada gravado", async (_label, password, confirmation) => {
    const db = new FakeDatabase();
    const { error, text } = await run(db, CREATE_ADMIN, { answers: [phrase(CREATE_ADMIN), password, confirmation] });
    expect(error).toBeInstanceOf(AdminRefusedError);
    if (password) expect(`${error!.message}${text}`).not.toContain(password);
    expect(db.writes).toEqual([]);
  });

  it("política de senha nova igual à dos cadastros existentes", () => {
    const source = readFileSync(path.resolve("src/core/auth/password-policy.ts"), "utf8");
    expect([...source.matchAll(/test: \(p\) => (.+?) \}/g)].map((match) => match[1])).toEqual([
      "p.length >= 8", "/[A-Z]/.test(p)", "/[^A-Za-z0-9]/.test(p)", "/[a-z]/.test(p)", "/[0-9]/.test(p)",
    ]);
    expect(isStrongNewPassword("Aa1-aaaa")).toBe(true);
    for (const weak of ["Aa1-aaa", "aa1-aaaa", "AA1-AAAA", "Aaa-aaaa", "Aa1aaaaa"]) expect(isStrongNewPassword(weak), weak).toBe(false);
  });
});

describe("criar empresa", () => {
  it("conta, empresa, vínculo SUPER_ADMIN e auditoria; a conta não vira administradora da plataforma", async () => {
    const db = new FakeDatabase({ accounts: [admin()] });
    expect((await run(db, CREATE_TENANT)).error).toBeUndefined();
    expect(db.writes).toEqual(["BEGIN", LOCK_TENANTS_SQL, INSERT_ACCOUNT_SQL, INSERT_TENANT_SQL, INSERT_SUPER_ADMIN_SQL, "COMMIT"]);
    expect(db.committed.tenants).toEqual([{ id: id(2), name: "Vistorias Ltda", status: "trial" }]);
    expect(db.committed.memberships).toEqual([{ accountId: id(1), tenantId: id(2) }]);
    expect(db.committed.accounts[1]).not.toHaveProperty("admin");
    expect(db.committed.events).toEqual([`tenant_provisioned:${id(1)}:${id(2)}`]);
    expect(INSERT_SUPER_ADMIN_SQL).toContain("'SUPER_ADMIN'");
  });

  it("nome já usado (sem diferenciar maiúsculas) ou e-mail existente → recusado, inclusive se surgir durante a digitação", async () => {
    const states: Array<Partial<State>> = [{ tenants: [{ id: id(700), name: "VISTORIAS LTDA", status: "active" }] }, { accounts: [{ id: id(700), email: "dona@exemplo.test", hash: "x" }] }];
    for (const state of states) {
      const db = new FakeDatabase(state);
      const before = snapshot(db);
      expect((await run(db, CREATE_TENANT, { answers: [] })).error).toBeInstanceOf(AdminRefusedError);
      expectNothingWritten(db, before);

      const late = new FakeDatabase();
      late.before = (sql) => {
        if (sql === "BEGIN") Object.assign(late.committed, structuredClone(state));
      };
      expect((await run(late, CREATE_TENANT)).error).toBeInstanceOf(AdminRefusedError);
      expect(late.committed).toEqual(before);
    }
  });
});

describe("autorizar o primeiro cadastro de MFA", () => {
  const code = (text: string) => /Código: (\S+)/.exec(text)?.[1];

  it("emergência: código exibido uma vez, só depois do COMMIT; no banco, só o hash; na auditoria, nada dele", async () => {
    const db = new FakeDatabase({ accounts: [admin()] });
    const { error, text } = await run(db, ISSUE);
    expect(error).toBeUndefined();
    const token = code(text)!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(text.split(token)).toHaveLength(2);
    const [authorization] = db.committed.authorizations;
    expect(authorization).toMatchObject({ accountId: id(900), issuer: null, state: "valid" });
    expect(authorization!.tokenHash).toBe(createHash("sha256").update(token, "ascii").digest("hex"));
    expect(JSON.stringify(db.committed)).not.toContain(token);
    expect(db.queries.join()).not.toContain(token);
    expect(db.committed.events).toEqual([`mfa_bootstrap_issued:${id(900)}`]);
    // A regra da emergência é conferida de novo com os fatores travados, depois de travar a conta.
    expect(db.queries.slice(-4)).toEqual([ISSUE_BOOTSTRAP_SQL, LOCK_MFA_FACTORS_SQL, ADMIN_WITH_MFA_SQL, "COMMIT"]);
  });

  it("com administrador com MFA: exige --issued-by, que fica registrado", async () => {
    const db = new FakeDatabase({ accounts: [admin(), issuer] });
    const before = snapshot(db);
    expect((await run(db, ISSUE, { answers: [] })).error!.message).toContain("--issued-by");
    expectNothingWritten(db, before);
    // Só o e-mail do emissor não autoriza: senha errada, código errado e código já usado são recusados.
    const command = [...ISSUE, "--issued-by", issuer.email];
    const now = totpAt(ISSUER_SECRET, Date.now());
    const wrong = await run(db, command, { answers: [phrase(ISSUE), "Senha-Errada-1"], env: env(ISSUER_KEYS) });
    expect(wrong.error!.message).toContain("não confere");
    const near = [-1, 0, 1, 2].map((step) => totpAt(ISSUER_SECRET, Date.now() + step * 30_000));
    const invalid = ["000000", "111111", "222222", "333333", "444444"].find((value) => !near.includes(value))!;
    const badCode = await run(db, command, { answers: [phrase(ISSUE), PASSWORD, invalid], env: env(ISSUER_KEYS) });
    expect(badCode.error!.message).toContain("não confere");
    expect(db.committed.authorizations).toEqual([]);
    expect(db.committed.events).toEqual([`login_failed:${issuer.id}`, `mfa_failed:${issuer.id}`]);

    const { error, text } = await run(db, command, { answers: [phrase(ISSUE), PASSWORD, now], env: env(ISSUER_KEYS) });
    expect(error).toBeUndefined();
    expect(code(text)).toBeDefined();
    expect(db.committed.authorizations[0]).toMatchObject({ issuer: issuer.id });
    expect(db.committed.events).toContain(`mfa_verified:${issuer.id}`);

    const replay = await run(db, [...command, "--replace"], { answers: [phrase(ISSUE), PASSWORD, now], env: env(ISSUER_KEYS) });
    expect(replay.error!.message).toContain("não confere");
    expect(db.committed.authorizations).toHaveLength(1);

    db.passwordAttempts = 10;
    const limited = await run(db, [...command, "--replace"], { answers: [phrase(ISSUE), PASSWORD], env: env(ISSUER_KEYS) });
    expect(limited.error!.message).toContain("muitas tentativas");
  });

  it("um administrador ativa o MFA durante a emissão emergencial → desfeita, sem exibir o código", async () => {
    const db = new FakeDatabase({ accounts: [admin(), { ...issuer, mfa: false }] });
    db.before = (sql) => {
      if (sql === "BEGIN") db.committed.accounts[1]!.mfa = true;
    };
    const { error, text } = await run(db, ISSUE);
    expect(error!.message).toContain("--issued-by");
    expect(code(text)).toBeUndefined();
    expect(db.committed.authorizations).toEqual([]);
  });

  it.each<[string, Account[], string[]]>([
    ["emissor inexistente", [admin()], ["--issued-by", "ninguem@exemplo.test"]],
    ["emissor sem MFA", [admin(), { ...issuer, mfa: false }], ["--issued-by", issuer.email]],
    ["emissor que não administra a plataforma", [admin(), { id: id(901), email: issuer.email, hash: "", mfa: true }], ["--issued-by", issuer.email]],
    ["conta inexistente", [], []],
    ["conta sem papel administrativo", [{ id: id(900), email: ADMIN, hash: "x" }], []],
    ["conta que já tem MFA", [admin({ mfa: true }), issuer], ["--issued-by", issuer.email]],
  ])("%s → recusado", async (_label, accounts, extra) => {
    const db = new FakeDatabase({ accounts });
    const before = snapshot(db);
    const withIssuer = extra.length > 0;
    const { error, text } = await run(db, [...ISSUE, ...extra], withIssuer ? { answers: [phrase(ISSUE), PASSWORD, totpAt(ISSUER_SECRET, Date.now())], env: env(ISSUER_KEYS) } : {});
    expect(error).toBeInstanceOf(AdminRefusedError);
    expect(error!.message).not.toContain("exige MFA_ENCRYPTION_KEYS");
    expect(code(text)).toBeUndefined();
    expect(db.committed.accounts).toEqual(before.accounts);
    expect(db.committed.authorizations).toEqual([]);
    // Só a auditoria de uma prova recusada pode ficar, nunca uma alteração.
    expect(db.committed.events.filter((event) => !event.startsWith("login_failed:"))).toEqual([]);
  });

  it("SUPER_ADMIN de empresa também pode ser autorizado", async () => {
    const db = new FakeDatabase({ accounts: [{ id: id(900), email: ADMIN, hash: "x" }], memberships: [{ accountId: id(900), tenantId: id(5) }] });
    expect((await run(db, ISSUE)).error).toBeUndefined();
  });

  const existing = (state: Authorization["state"], by: string | null = null): Partial<State> => ({
    accounts: by ? [admin(), issuer] : [admin()],
    authorizations: [{ accountId: id(900), issuer: by, tokenHash: null, state }],
  });

  it.each(["valid", "expired"] as const)("autorização anterior (%s): recusada sem --replace; com ele, revogar e emitir são uma coisa só", async (state) => {
    const db = new FakeDatabase(existing(state));
    const before = snapshot(db);
    expect((await run(db, ISSUE, { answers: [] })).error!.message).toContain("--replace");
    expectNothingWritten(db, before);

    const { error, text } = await run(db, [...ISSUE, "--replace"]);
    expect(error).toBeUndefined();
    expect(text).toContain(state === "valid" ? "AINDA VÁLIDA" : "vencida");
    expect(db.queries.filter((sql) => sql === "BEGIN")).toHaveLength(1);
    expect(db.committed.authorizations.map((item) => item.state)).toEqual(["revoked", "valid"]);
    expect(db.committed.events).toEqual([`mfa_bootstrap_revoked:${id(900)}`, `mfa_bootstrap_issued:${id(900)}`]);
  });

  it.each(["consumed", "revoked"] as const)("autorização já %s não é reaproveitada: nasce outra, com outro código", async (state) => {
    const db = new FakeDatabase(existing(state));
    const { error, text } = await run(db, ISSUE);
    expect(error).toBeUndefined();
    expect(code(text)).toBeDefined();
    expect(db.committed.authorizations.map((item) => item.state)).toEqual([state, "valid"]);
  });

  it("--replace com falha na emissão mantém a anterior", async () => {
    const db = new FakeDatabase(existing("valid"));
    const before = snapshot(db);
    db.before = (sql) => {
      if (sql === ISSUE_BOOTSTRAP_SQL) throw pgError("23514");
    };
    expect((await run(db, [...ISSUE, "--replace"])).error).toBeInstanceOf(AdminRefusedError);
    expectNothingWritten(db, before, { began: true });
  });

  it("autorização emitida por administrador não é revogada sem identificar quem revoga", async () => {
    const db = new FakeDatabase(existing("valid", issuer.id));
    db.committed.accounts[1]!.mfa = false;
    const before = snapshot(db);
    expect((await run(db, [...ISSUE, "--replace"])).error!.message).toContain("--issued-by");
    expectNothingWritten(db, before, { began: true });
  });

  it("outra emissão concorrente (índice único) → recusada, sem código", async () => {
    const db = new FakeDatabase({ accounts: [admin()] });
    db.before = (sql) => {
      if (sql === ISSUE_BOOTSTRAP_SQL) throw pgError("23505");
    };
    const { error, text } = await run(db, ISSUE);
    expect(error!.message).toContain("autorização não usada");
    expect(code(text)).toBeUndefined();
  });
});

describe("processo real (sem terminal, sem banco)", () => {
  const spawn = (args: string[], over: Record<string, string | undefined> = {}) => {
    const result = spawnSync(process.execPath, [path.resolve("server/src/admin-remote.ts"), ...args], {
      encoding: "utf8",
      input: `${PASSWORD}\n`,
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env(over) } as NodeJS.ProcessEnv,
    });
    return { status: result.status, output: result.stdout + result.stderr };
  };

  it.each<[string, string[], Record<string, string>, string]>([
    ["entrada por pipe", [...CREATE_ADMIN], {}, "terminal interativo"],
    ["senha por argumento", [...CREATE_ADMIN, `--password=${PASSWORD}`], {}, "nunca é aceita por argumento"],
    ["senha no ambiente", [...CREATE_ADMIN], { ADMIN_PASSWORD: PASSWORD }, "variável de senha"],
    ["comando desconhecido", ["revoke"], {}, "Uso: admin:remote"],
  ])("%s → código 1, sem vazar nada", (_label, args, over, message) => {
    const { status, output } = spawn(args, over);
    expect(status).toBe(1);
    expect(output).toContain(message);
    expect(output).not.toMatch(new RegExp(`${PASSWORD}|${DB_PASSWORD}|    at `));
  });
});
