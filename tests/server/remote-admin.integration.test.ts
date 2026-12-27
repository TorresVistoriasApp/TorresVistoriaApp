import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { REMOTE_TARGET_CHECK_SQL, type RemoteMigrationClient } from "../../server/src/infra/database/remote-migrations.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { AdminRefusedError, confirmationPhrase, INSERT_PLATFORM_ADMIN_SQL, runRemoteAdmin } from "../../server/src/modules/platform-admin/remote-admin.ts";
import { fakeTerminal } from "./support/fake-terminal.ts";
import { migrationsUpTo } from "./support/migration-subset.ts";
import { migrationsLogger, newAccount, openSessionDbHarness, sqlState, waitForLockWaiters, type SessionDbHarness } from "./support/session-db.ts";
import { TEST_CA } from "./support/test-ca.ts";
import { resolveTestDatabaseUrl } from "./support/test-database.ts";

/**
 * Administração inicial no PostgreSQL real, só em banco TEMPORÁRIO. O fluxo é o de production; duas coisas são
 * substituídas, porque dependem do servidor de production: a conexão com TLS e a resposta da verificação de destino e
 * papel (o login de teste não é torres_owner). Essas recusas são cobertas em remote-admin.test.ts.
 *
 * Pré-requisito: torres_auth_maintenance provisionado (docs/backend-database-roles.md, "Testes de integração").
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const PASSWORD = "Senha-Conta-Ficticia-1";
const TARGET = { host: "db.torres.exemplo.test", database: "torres_prod" };
const APPROVED = {
  database_matches: true, role_matches: true, owns_database: true, admin_attributes: false, admin_membership: false, groups_found: 4, unsafe_group: false, can_set_laudo_verifier: true,
};

describe.skipIf(resolution.status === "absent")("administração inicial no PostgreSQL (integração, banco temporário)", () => {
  let h: SessionDbHarness;
  let root: string;
  let env: Record<string, string>;
  const tag = Date.now();
  const ADMIN = `primeiro-${tag}@exemplo.test`;
  const OWNER = `dona-${tag}@exemplo.test`;

  beforeAll(async () => {
    h = await openSessionDbHarness(resolution, "login");
    root = mkdtempSync(path.join(tmpdir(), "torres-admin-int-"));
    writeFileSync(path.join(root, "ca.pem"), TEST_CA);
    env = {
      NODE_ENV: "production",
      MIGRATION_DATABASE_URL: `postgresql://torres_owner:senha-ficticia@${TARGET.host}:5432/${TARGET.database}`,
      MIGRATION_DATABASE_TLS: "verify",
      MIGRATION_DATABASE_TLS_CA_FILE: path.join(root, "ca.pem"),
      MIGRATION_EXPECTED_HOST: TARGET.host,
      MIGRATION_EXPECTED_PORT: "5432",
      MIGRATION_EXPECTED_DATABASE: TARGET.database,
    };
  }, 60_000);
  afterAll(async () => {
    if (root) rmSync(root, { recursive: true, force: true });
    await h?.close();
  });

  async function run(argv: string[], options: { before?: (sql: string) => Promise<void> | void } = {}) {
    const answers = [confirmationPhrase(argv[0] as "status", TARGET), ...(argv[0] === "issue-mfa-bootstrap" ? [] : [PASSWORD, PASSWORD])];
    const screen = fakeTerminal(answers);
    let error: unknown;
    await runRemoteAdmin({
      argv,
      env,
      input: screen.input,
      output: screen.output,
      createClient: (config) => {
        const real = new pg.Client({ ...h.temp.clientConfig, statement_timeout: Number(config.statement_timeout), lock_timeout: 5_000 });
        return {
          connect: () => real.connect(),
          end: () => real.end(),
          on: (event: "error", listener: (error: Error) => void) => real.on(event, listener),
          query: async (sql: string, values?: unknown[]) => {
            await options.before?.(sql);
            return sql === REMOTE_TARGET_CHECK_SQL ? { rows: [APPROVED] } : real.query(sql, values);
          },
        } satisfies RemoteMigrationClient;
      },
    }).catch((e: unknown) => (error = e));
    return { error: error as Error | undefined, text: screen.text() };
  }
  const accountOf = async (email: string) => (await h.owner.query("SELECT id::text, status, password_hash, password_algo FROM iam.accounts WHERE email = $1", [email])).rows[0];
  const eventsOf = async (accountId: string) =>
    (await h.owner.query<{ event: string; tenant_id: string | null }>("SELECT event, tenant_id::text FROM iam.auth_events WHERE account_id = $1 ORDER BY created_at, event", [accountId])).rows;
  const count = async (sql: string, values: unknown[] = []) => (await h.owner.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${sql}`, values)).rows[0]!.n;

  it("falha no meio e escrita concorrente: nada fica; a trava de tabela segura quem insere por fora", async () => {
    const failed = await run(["create-platform-admin", "--email", ADMIN], {
      before: (sql) => {
        if (sql === INSERT_PLATFORM_ADMIN_SQL) throw Object.assign(new Error("simulada"), { code: "57014" });
      },
    });
    expect(failed.error).toBeInstanceOf(AdminRefusedError);
    expect(await accountOf(ADMIN)).toBeUndefined();

    // Outra sessão tenta inserir enquanto a transação do comando está aberta: espera, e só entra depois dela.
    const other = await newAccount(h.owner, { factor: "none", tag: "externo" });
    const outside = new pg.Client(h.temp.clientConfig);
    await outside.connect();
    try {
      let inserting: Promise<unknown> | undefined;
      const created = await run(["create-platform-admin", "--email", ADMIN], {
        before: async (sql) => {
          if (sql !== INSERT_PLATFORM_ADMIN_SQL) return;
          inserting = outside.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [other]);
          await waitForLockWaiters(h.owner, 1);
        },
      });
      expect(created.error).toBeUndefined();
      await inserting;
      await h.owner.query("DELETE FROM iam.platform_admins WHERE account_id = $1", [other]);
    } finally {
      await outside.end();
    }
  });

  it("primeiro administrador: conta ativa, hash da política atual, granted_by nulo e um evento; repetir é recusado", async () => {
    const account = await accountOf(ADMIN);
    expect(account).toMatchObject({ status: "active", password_algo: "argon2id" });
    const hasher = createPasswordHasher({ config: h.config.passwordHashing });
    expect(await hasher.verify(PASSWORD, { hash: account.password_hash, algorithm: "argon2id" })).toMatchObject({ ok: true });
    expect((await h.owner.query("SELECT status, granted_by, revoked_by FROM iam.platform_admins")).rows).toEqual([{ status: "active", granted_by: null, revoked_by: null }]);
    expect(await count("iam.memberships WHERE account_id = $1", [account.id])).toBe(0);
    expect(await eventsOf(account.id)).toEqual([{ event: "platform_admin_granted", tenant_id: null }]);

    expect((await run(["create-platform-admin", "--email", `segundo-${tag}@exemplo.test`])).error).toBeInstanceOf(AdminRefusedError);
    expect(await count("iam.platform_admins")).toBe(1);
  });

  const TENANT = ["create-tenant", "--name", `Vistorias ${tag}`, "--status", "active", "--admin-email", OWNER];

  it("empresa: duas execuções simultâneas criam uma só; auditoria com a empresa; nome repetido recusado", async () => {
    const results = await Promise.all([run(TENANT), run(TENANT)]);
    expect(results.filter((result) => result.error === undefined)).toHaveLength(1);
    const account = await accountOf(OWNER);
    const tenants = (await h.owner.query("SELECT id::text, status FROM tenancy.tenants WHERE display_name = $1", [`Vistorias ${tag}`])).rows;
    expect(tenants).toEqual([{ id: expect.any(String), status: "active" }]);
    expect((await h.owner.query("SELECT role, status, tenant_id::text FROM iam.memberships WHERE account_id = $1", [account.id])).rows).toEqual([
      { role: "SUPER_ADMIN", status: "active", tenant_id: tenants[0].id },
    ]);
    expect(await eventsOf(account.id)).toEqual([{ event: "tenant_provisioned", tenant_id: tenants[0].id }]);
    expect((await run(["create-tenant", "--name", `VISTORIAS ${tag}`, "--status", "trial", "--admin-email", `outra-${tag}@exemplo.test`])).error).toBeInstanceOf(AdminRefusedError);
  });

  const authorizations = async (accountId: string) =>
    (await h.owner.query("SELECT encode(token_hash, 'hex') AS hash, issued_by_account_id::text AS issuer, revoked_at IS NOT NULL AS revoked FROM iam.mfa_bootstrap_authorizations WHERE account_id = $1 ORDER BY created_at", [accountId])).rows;

  it("bootstrap: emergencial, vencido substituído, e emissor obrigatório depois que um administrador tem MFA", async () => {
    const { id: adminId } = await accountOf(ADMIN);
    const first = await run(["issue-mfa-bootstrap", "--email", ADMIN]);
    expect(first.error).toBeUndefined();
    const code = /Código: (\S+)/.exec(first.text)![1]!;
    expect(await authorizations(adminId)).toEqual([{ hash: createHash("sha256").update(code, "ascii").digest("hex"), issuer: null, revoked: false }]);

    // Vencida: continua ocupando a vaga. O dono recua as datas (o gatilho não deixaria), só no banco temporário.
    await h.owner.query("ALTER TABLE iam.mfa_bootstrap_authorizations DISABLE TRIGGER USER");
    await h.owner.query("UPDATE iam.mfa_bootstrap_authorizations SET created_at = now() - interval '3 hours', expires_at = now() - interval '2 hours'");
    await h.owner.query("ALTER TABLE iam.mfa_bootstrap_authorizations ENABLE TRIGGER USER");
    expect((await run(["issue-mfa-bootstrap", "--email", ADMIN])).error!.message).toContain("--replace");
    expect((await run(["issue-mfa-bootstrap", "--email", ADMIN, "--replace"])).error).toBeUndefined();
    expect((await authorizations(adminId)).map((row) => row.revoked)).toEqual([true, false]);
    expect((await eventsOf(adminId)).map((row) => row.event).sort()).toEqual(["mfa_bootstrap_issued", "mfa_bootstrap_issued", "mfa_bootstrap_revoked", "platform_admin_granted"]);

    // O administrador passa a ter MFA (preparado pelo dono; o cadastro por HTTP é de outra etapa).
    const factor = await h.owner.query<{ id: string }>(
      "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, decode(repeat('ab', 48), 'hex'), decode(repeat('cd', 12), 'hex'), 1) RETURNING id",
      [adminId],
    );
    await h.owner.query("UPDATE iam.mfa_totp_factors SET status = 'active', last_used_step = 1 WHERE id = $1", [factor.rows[0]!.id]);

    expect((await run(["issue-mfa-bootstrap", "--email", OWNER])).error!.message).toContain("--issued-by");
    expect((await run(["issue-mfa-bootstrap", "--email", OWNER, "--issued-by", ADMIN])).error).toBeUndefined();
    const { id: ownerId } = await accountOf(OWNER);
    expect(await authorizations(ownerId)).toEqual([{ hash: expect.any(String), issuer: adminId, revoked: false }]);
  });

  it("status: contagens do estado real, sem gravar", async () => {
    const before = await count("iam.auth_events");
    const { error, text } = await run(["status"]);
    expect(error).toBeUndefined();
    expect(text).toContain("Administradores da plataforma ativos: 1\n  destes, com MFA ativo: 1");
    expect(text).toContain("Empresas em operação (trial ou active): 1");
    expect(text).toContain("SUPER_ADMIN ativos sem MFA: 1");
    expect(await count("iam.auth_events")).toBe(before);
  });

  it("a API não grava os eventos novos nem cria administrador ou empresa", async () => {
    const { id } = await accountOf(OWNER);
    for (const event of ["platform_admin_granted", "platform_admin_revoked"]) {
      expect(await sqlState(h.runtime, "INSERT INTO iam.auth_events (account_id, event) VALUES ($1, $2)", [id, event]), event).toBe("42501");
    }
    expect(await sqlState(h.runtime, "INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [id])).toBe("42501");
    expect(await sqlState(h.runtime, "INSERT INTO tenancy.tenants (id, status, display_name) VALUES (gen_random_uuid(), 'trial', 'X')")).toBe("42501");
    // Evento de empresa exige a empresa; os demais seguem sem ela.
    expect(await sqlState(h.owner, "INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'tenant_provisioned')", [id])).toBe("23514");
    expect(await sqlState(h.owner, "INSERT INTO iam.auth_events (account_id, event, tenant_id) SELECT $1::uuid, 'logout', id FROM tenancy.tenants LIMIT 1", [id])).toBe("23514");
    expect(await sqlState(h.owner, "UPDATE iam.platform_admins SET revoked_by = $1", [id])).toBe("23514");
  });

  it("o Down da auditoria recusa enquanto houver provisionamento registrado", async () => {
    const subset = await migrationsUpTo("add-admin-provisioning-audit");
    try {
      const down = (dir?: string) => runMigrations({ config: h.config.database, direction: "down", count: 1, logger: migrationsLogger, ...(dir ? { dir } : {}) });
      // As duas posteriores à da auditoria, as mais recentes na data deste teste: consumo do bootstrap e papel da limpeza.
      await down();
      await down();
      await expect(down(subset.dir)).rejects.toThrow();
      expect(await count("iam.auth_events WHERE event = 'platform_admin_granted'")).toBe(1);
    } finally {
      await subset.remove();
      await runMigrations({ config: h.config.database, direction: "up", logger: migrationsLogger });
    }
  });
});
