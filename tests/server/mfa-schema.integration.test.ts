import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import type { Database } from "../../server/src/infra/database/postgres.ts";
import { verifyRuntimeDatabaseRole } from "../../server/src/infra/database/runtime-role-guard.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.5.2.2 — estrutura do MFA no PostgreSQL REAL, só em bancos TEMPORÁRIOS `torres_mfastest_<aleatório>`
 * (nunca torres_dev), removidos ao final. Runner e credencial de sempre (TORRES_TEST_DATABASE_URL).
 *
 * O papel de teste aplica as migrations (dono, como o papel de migrations) e exercita a estrutura como
 * DONO e como o papel de EXECUÇÃO (`options=-c role=torres_runtime`, current_user = torres_runtime):
 * privilégios efetivos, restrições, gatilhos, horários carimbados pelo banco, rotação de chave,
 * integridade conta × fator × autorização, CONCORRÊNCIA (duas sessões reais; a segunda instrução
 * comprovadamente bloqueada pela primeira, via pg_blocking_pids) e o Down guardado.
 *
 * Pré-condições (P1.5.1, docs/backend-database-roles.md): grupo torres_runtime existente e o papel de
 * teste com SET para ele. Sem elas a suíte FALHA.
 *
 * Escopo (P1.5.2.3): as migrations são aplicadas ATÉ create-iam-mfa, para exercitar os gatilhos e os
 * GRANTs DESTA migration como foram desenhados (inclusive UPDATEs de colunas carimbadas pelo banco, que
 * a migration revoke-runtime-mfa-stamped-columns retirou depois do papel de execução). Os privilégios
 * FINAIS, com todas as migrations, são verificados em mfa-service.integration.test.ts.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const RUNTIME_GROUP = "torres_runtime";
const NAME = "create-iam-mfa";
const OK = "ok";
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

const nonce = () => randomBytes(12);
const ciphertext = () => randomBytes(36); // segredo de 20 bytes + etiqueta de 16
const hash32 = () => randomBytes(32);

/** SQLSTATE de uma instrução (OK se ela passar). */
async function sqlState(client: pg.Client, text: string, values: unknown[] = []): Promise<string> {
  try {
    await client.query(text, values);
  } catch (error) {
    return (error as { code?: string }).code ?? "sem-codigo";
  }
  return OK;
}

describe.skipIf(resolution.status === "absent")("estrutura do MFA no PostgreSQL (integração, banco temporário)", () => {
  let subset: MigrationSubset;
  let temp: TemporaryDatabase;
  let owner: pg.Client;
  let runtime: pg.Client;
  let config: DatabaseConfig;
  const extraClients: pg.Client[] = [];
  const tag = Date.now();
  let accountSeq = 0;

  async function newAccount(): Promise<string> {
    const id = randomUUID();
    await owner.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [id, `mfas-${tag}-${accountSeq++}@exemplo.test`]);
    return id;
  }

  async function connectRuntime(): Promise<pg.Client> {
    const client = new pg.Client({ ...temp.clientConfig, options: `-c role=${RUNTIME_GROUP}` });
    await client.connect();
    extraClients.push(client);
    return client;
  }

  async function connectOwner(): Promise<pg.Client> {
    const client = new pg.Client(temp.clientConfig);
    await client.connect();
    extraClients.push(client);
    return client;
  }

  /** Espera a sessão `pid` ficar BLOQUEADA por outra (prova de que a corrida realmente aconteceu). */
  async function waitBlocked(pid: number): Promise<void> {
    const deadline = Date.now() + 3_000; // abaixo do tempo-limite padrão de cada teste (5 s)
    while (Date.now() < deadline) {
      const result = await owner.query<{ n: number }>("SELECT cardinality(pg_blocking_pids($1))::int AS n", [pid]);
      if (result.rows[0]!.n > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("A segunda sessão não ficou bloqueada: a corrida não foi exercitada.");
  }

  const backendPid = async (client: pg.Client) => (await client.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;

  /**
   * Corrida real: `first` abre transação e executa `firstSql` (fica com a trava); `second` executa
   * `secondSql` e PRECISA ficar bloqueada; então `first` termina (COMMIT ou ROLLBACK) e o resultado da
   * segunda é devolvido.
   */
  async function race(
    first: pg.Client,
    firstSql: [string, unknown[]],
    second: pg.Client,
    secondSql: [string, unknown[]],
    end: "COMMIT" | "ROLLBACK" = "COMMIT",
  ): Promise<string> {
    // PID ANTES: o cliente enfileira consultas e ficará ocupado com a instrução bloqueada.
    const secondPid = await backendPid(second);
    await first.query("BEGIN");
    try {
      await first.query(firstSql[0], firstSql[1]);
      const pending = sqlState(second, secondSql[0], secondSql[1]);
      await waitBlocked(secondPid);
      await first.query(end);
      return await pending;
    } catch (error) {
      await first.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
  }

  const insertFactor = async (client: pg.Client, account: string) =>
    (
      await client.query<{ id: string }>(
        "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, 1) RETURNING id",
        [account, ciphertext(), nonce()],
      )
    ).rows[0]!.id;

  const activate = (client: pg.Client, factor: string, step = 1000) =>
    client.query("UPDATE iam.mfa_totp_factors SET status = 'active', confirmed_at = now(), last_used_step = $2, last_used_at = now() WHERE id = $1", [
      factor,
      step,
    ]);

  const activeFactor = async (account: string, step = 1000) => {
    const factor = await insertFactor(runtime, account);
    await activate(runtime, factor, step);
    return factor;
  };

  const factorRow = async (id: string) =>
    (
      await owner.query<{
        status: string;
        confirmed_at: Date | null;
        last_used_step: string | null;
        last_used_at: Date | null;
        disabled_at: Date | null;
        key_version: number;
        not_future: boolean;
      }>(
        `SELECT status, confirmed_at, last_used_step, last_used_at, disabled_at, key_version,
                coalesce(confirmed_at, '-infinity') <= clock_timestamp() AND coalesce(last_used_at, '-infinity') <= clock_timestamp()
                  AND coalesce(disabled_at, '-infinity') <= clock_timestamp() AS not_future
           FROM iam.mfa_totp_factors WHERE id = $1`,
        [id],
      )
    ).rows[0]!;

  const insertCode = async (account: string, factor: string) =>
    (
      await runtime.query<{ id: string }>(
        "INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1) RETURNING id",
        [account, factor, hash32()],
      )
    ).rows[0]!.id;

  const insertBootstrap = async (account: string, expiresIn = "1 hour", issuedBy: string | null = null) =>
    (
      await owner.query<{ id: string }>(
        "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, expires_at, issued_by_account_id) VALUES ($1, $2, now() + $3::interval, $4) RETURNING id",
        [account, hash32(), expiresIn, issuedBy],
      )
    ).rows[0]!.id;

  const ENROLL = "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, bootstrap_id) VALUES ($1, 'enroll', $2, $3) RETURNING id";
  const insertEnroll = async (client: pg.Client, account: string, bootstrap: string) =>
    (await client.query<{ id: string }>(ENROLL, [account, hash32(), bootstrap])).rows[0]!.id;

  const insertLogin = async (account: string) =>
    (
      await runtime.query<{ id: string }>("INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash) VALUES ($1, 'login', $2) RETURNING id", [
        account,
        hash32(),
      ])
    ).rows[0]!.id;

  /** Desafio de cadastro JÁ expirado (só o dono informa created_at no passado). */
  const insertExpiredEnroll = async (account: string, bootstrap: string) =>
    (
      await owner.query<{ id: string }>(
        `INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, bootstrap_id, created_at, expires_at)
         VALUES ($1, 'enroll', $2, $3, now() - interval '10 minutes', now() - interval '6 minutes') RETURNING id`,
        [account, hash32(), bootstrap],
      )
    ).rows[0]!.id;

  beforeAll(async () => {
    const target = requireTestTarget(resolution);
    temp = await createTemporaryDatabase(target, "mfas");
    owner = new pg.Client(temp.clientConfig);
    await owner.connect();

    const group = await owner.query<{ can_set: boolean; rolcanlogin: boolean }>(
      "SELECT pg_has_role(current_user, r.oid, 'SET') AS can_set, r.rolcanlogin FROM pg_roles r WHERE r.rolname = $1",
      [RUNTIME_GROUP],
    );
    if (group.rows.length === 0 || group.rows[0]!.rolcanlogin) {
      throw new Error("Pré-condição: o grupo torres_runtime precisa existir e ser NOLOGIN (docs/backend-database-roles.md).");
    }
    if (!group.rows[0]!.can_set) throw new Error("Pré-condição: o papel de teste precisa de SET para torres_runtime.");

    config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    // Até create-iam-mfa (ver o cabeçalho): gatilhos e GRANTs desta migration, como desenhados.
    subset = await migrationsUpTo(NAME);
    await runMigrations({ config, direction: "up", logger, dir: subset.dir });
    runtime = new pg.Client({ ...temp.clientConfig, options: `-c role=${RUNTIME_GROUP}` });
    await runtime.connect();
  });

  afterAll(async () => {
    try {
      for (const client of extraClients) await client.end().catch(() => undefined);
      await runtime?.end();
      await owner?.end();
      await subset?.remove();
    } finally {
      await temp?.drop();
    }
  });

  it("pré-condições: conexão de execução com current_user = torres_runtime; papel de teste sem SUPERUSER/BYPASSRLS", async () => {
    expect((await runtime.query<{ u: string }>("SELECT current_user::text AS u")).rows[0]!.u).toBe(RUNTIME_GROUP);
    const self = await owner.query<{ rolsuper: boolean; rolbypassrls: boolean }>("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    expect(self.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("as quatro tabelas existem, vazias; a verificação de inicialização continua recusando só a troca de papel", async () => {
    for (const table of ["mfa_totp_factors", "mfa_recovery_codes", "mfa_challenges", "mfa_bootstrap_authorizations"]) {
      expect((await owner.query(`SELECT count(*)::int AS n FROM iam.${table}`)).rows[0].n, table).toBe(0);
    }
    const db = { query: (text: string, values?: unknown[]) => runtime.query(text, values) } as unknown as Pick<Database, "query">;
    await expect(verifyRuntimeDatabaseRole(db)).resolves.toEqual({ ok: false, reasons: ["role_switched"] });
  });

  describe("privilégios efetivos", () => {
    const TABLES = ["iam.mfa_totp_factors", "iam.mfa_recovery_codes", "iam.mfa_challenges", "iam.mfa_bootstrap_authorizations"];

    it("nenhum privilégio para PUBLIC; nas ACLs (tabela e coluna) só aparecem o dono e torres_runtime", async () => {
      const grantees = await owner.query<{ grantee: string }>(
        `SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END AS grantee
           FROM pg_class c CROSS JOIN LATERAL aclexplode(c.relacl) a WHERE c.oid = ANY($1::regclass[])
         UNION
         SELECT DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
           FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a WHERE t.attrelid = ANY($1::regclass[])`,
        [TABLES],
      );
      const ownerName = (await owner.query<{ u: string }>("SELECT current_user::text AS u")).rows[0]!.u;
      const names = grantees.rows.map((row) => row.grantee);
      // Privilégios só por COLUNA: relacl pode ficar nulo (o dono nem aparece); torres_runtime aparece em attacl.
      expect(names).toContain(RUNTIME_GROUP);
      for (const name of names) expect([ownerName, RUNTIME_GROUP], name).toContain(name);
    });

    it("torres_runtime: sem DELETE/TRUNCATE/REFERENCES/TRIGGER; não emite bootstrap; não grava segredo, hash, token nem prazos", async () => {
      const check = async (sql: string, values: unknown[]) => (await owner.query<{ ok: boolean }>(`SELECT ${sql} AS ok`, values)).rows[0]!.ok;
      for (const table of TABLES) {
        for (const privilege of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
          expect(await check("has_table_privilege($1, $2, $3)", [RUNTIME_GROUP, table, privilege]), `${table} ${privilege}`).toBe(false);
        }
        expect(await check("has_any_column_privilege($1, $2, 'REFERENCES')", [RUNTIME_GROUP, table]), `${table} REFERENCES (coluna)`).toBe(false);
      }
      // Nem por tabela nem por coluna: a API não emite autorização de bootstrap.
      expect(await check("has_any_column_privilege($1, 'iam.mfa_bootstrap_authorizations', 'INSERT')", [RUNTIME_GROUP])).toBe(false);
      expect(await check("has_column_privilege($1, 'iam.mfa_bootstrap_authorizations', 'revoked_at', 'UPDATE')", [RUNTIME_GROUP])).toBe(false);
      expect(await check("has_column_privilege($1, 'iam.mfa_bootstrap_authorizations', 'issued_by_account_id', 'SELECT')", [RUNTIME_GROUP])).toBe(false);
      for (const [table, column] of [
        ["iam.mfa_totp_factors", "secret_ciphertext"],
        ["iam.mfa_totp_factors", "secret_nonce"],
        ["iam.mfa_totp_factors", "key_version"],
        ["iam.mfa_totp_factors", "account_id"],
        ["iam.mfa_totp_factors", "pending_expires_at"],
        ["iam.mfa_recovery_codes", "code_hash"],
        ["iam.mfa_recovery_codes", "factor_id"],
        ["iam.mfa_challenges", "token_hash"],
        ["iam.mfa_challenges", "expires_at"],
        ["iam.mfa_challenges", "bootstrap_id"],
        ["iam.mfa_bootstrap_authorizations", "expires_at"],
      ] as const) {
        expect(await check("has_column_privilege($1, $2, $3, 'UPDATE')", [RUNTIME_GROUP, table, column]), `${table}.${column}`).toBe(false);
      }
      expect(await check("has_column_privilege($1, 'iam.mfa_challenges', 'ip_hash', 'SELECT')", [RUNTIME_GROUP])).toBe(false);
      expect(await sqlState(runtime, "SELECT ip_hash FROM iam.mfa_challenges")).toBe("42501");
    });

    it("torres_app (se provisionado): herda exatamente o que torres_runtime tem, sem privilégio direto", async () => {
      const app = await owner.query("SELECT 1 FROM pg_roles WHERE rolname = 'torres_app'");
      if (app.rows.length === 0) return; // papel de login da API não provisionado neste servidor
      const pairs: [string, string, string, boolean][] = [
        ["iam.mfa_totp_factors", "last_used_step", "UPDATE", true],
        ["iam.mfa_totp_factors", "secret_ciphertext", "UPDATE", false],
        ["iam.mfa_challenges", "closed_at", "UPDATE", true],
        ["iam.mfa_challenges", "ip_hash", "SELECT", false],
        ["iam.mfa_bootstrap_authorizations", "consumed_at", "UPDATE", true],
        ["iam.mfa_bootstrap_authorizations", "revoked_at", "UPDATE", false],
      ];
      for (const [table, column, privilege, expected] of pairs) {
        const result = await owner.query<{ ok: boolean }>("SELECT has_column_privilege('torres_app', $1, $2, $3) AS ok", [table, column, privilege]);
        expect(result.rows[0]!.ok, `${table}.${column} ${privilege}`).toBe(expected);
      }
      expect((await owner.query<{ ok: boolean }>("SELECT has_any_column_privilege('torres_app', 'iam.mfa_bootstrap_authorizations', 'INSERT') AS ok")).rows[0]!.ok).toBe(false);
      // Herança, não concessão direta: torres_app não aparece em nenhuma ACL das tabelas novas.
      const direct = await owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_attribute t CROSS JOIN LATERAL aclexplode(t.attacl) a
          WHERE t.attrelid = ANY($1::regclass[]) AND a.grantee = 'torres_app'::regrole`,
        [["iam.mfa_totp_factors", "iam.mfa_recovery_codes", "iam.mfa_challenges", "iam.mfa_bootstrap_authorizations"]],
      );
      expect(direct.rows[0]!.n).toBe(0);
    });
  });

  describe("fatores TOTP", () => {
    it("API cria pendente; segundo pendente da mesma conta → 23505; ativa; segundo ativo → 23505", async () => {
      const account = await newAccount();
      const first = await insertFactor(runtime, account);
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, 1)", [account, ciphertext(), nonce()])).toBe("23505");
      await activate(runtime, first);
      const second = await insertFactor(runtime, account);
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET status = 'active', last_used_step = 5 WHERE id = $1", [second])).toBe("23505");
      await runtime.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [second]);
    });

    it("I1: ativação exige o passo; passo só avança, inclusive como alteração nula (replay); confirmação não muda sem status", async () => {
      const account = await newAccount();
      const factor = await insertFactor(runtime, account);
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET status = 'active', confirmed_at = now() WHERE id = $1", [factor])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET last_used_step = 10, last_used_at = now() WHERE id = $1", [factor])).toBe("23514");
      await activate(runtime, factor, 500);
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET last_used_step = 499 WHERE id = $1", [factor])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET last_used_step = 500 WHERE id = $1", [factor])).toBe("23514");
      // Alteração nula do passo (mesmo valor, mesmo horário): recusada pelo gatilho por coluna.
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET last_used_step = last_used_step, last_used_at = last_used_at WHERE id = $1", [factor])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET last_used_at = now() + interval '1 second' WHERE id = $1", [factor])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET confirmed_at = confirmed_at - interval '1 second' WHERE id = $1", [factor])).toBe("23514");
      await runtime.query("UPDATE iam.mfa_totp_factors SET last_used_step = 501 WHERE id = $1", [factor]);
      expect((await factorRow(factor)).last_used_step).toBe("501");
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET status = 'pending' WHERE id = $1", [factor])).toBe("23514");
    });

    it("I1: desativação preserva confirmação e último uso; pendente desativado não ganha confirmação nem uso; desativado é terminal", async () => {
      const account = await newAccount();
      const pending = await insertFactor(runtime, account);
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET status = 'disabled', confirmed_at = now() WHERE id = $1", [pending])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET status = 'disabled', last_used_step = 7, last_used_at = now() WHERE id = $1", [pending])).toBe("23514");
      await runtime.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [pending]);
      expect(await factorRow(pending)).toMatchObject({ status: "disabled", confirmed_at: null, last_used_step: null });

      const factor = await activeFactor(account, 900);
      const before = await factorRow(factor);
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET status = 'disabled', confirmed_at = NULL WHERE id = $1", [factor])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET status = 'disabled', last_used_step = 901 WHERE id = $1", [factor])).toBe("23514");
      await runtime.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [factor]);
      const after = await factorRow(factor);
      expect(after).toMatchObject({ status: "disabled", confirmed_at: before.confirmed_at, last_used_step: "900", last_used_at: before.last_used_at });
      expect(after.disabled_at).not.toBeNull();
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET last_used_step = 1000 WHERE id = $1", [factor])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET status = 'active' WHERE id = $1", [factor])).toBe("23514");
    });

    it("M1: horários carimbados pelo banco (valor futuro enviado é ignorado); criação no futuro recusada", async () => {
      const account = await newAccount();
      const factor = await insertFactor(runtime, account);
      await runtime.query(
        "UPDATE iam.mfa_totp_factors SET status = 'active', confirmed_at = now() + interval '1 day', last_used_step = 3, last_used_at = now() + interval '1 day' WHERE id = $1",
        [factor],
      );
      expect((await factorRow(factor)).not_future).toBe(true);
      await runtime.query("UPDATE iam.mfa_totp_factors SET last_used_step = 4, last_used_at = now() + interval '1 year' WHERE id = $1", [factor]);
      expect((await factorRow(factor)).not_future).toBe(true);
      await runtime.query("UPDATE iam.mfa_totp_factors SET status = 'disabled', disabled_at = now() + interval '1 day' WHERE id = $1", [factor]);
      expect((await factorRow(factor)).not_future).toBe(true);
      expect(
        await sqlState(owner, "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version, created_at, pending_expires_at) VALUES ($1, $2, $3, 1, now() + interval '1 hour', now() + interval '70 minutes')", [account, ciphertext(), nonce()]),
      ).toBe("23514");
    });

    it("cadastro pendente expirado não pode ser ativado (15 min); prazo acima de 15 min recusado", async () => {
      const account = await newAccount();
      const factor = (
        await owner.query<{ id: string }>(
          `INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version, created_at, pending_expires_at)
           VALUES ($1, $2, $3, 1, now() - interval '20 minutes', now() - interval '5 minutes') RETURNING id`,
          [account, ciphertext(), nonce()],
        )
      ).rows[0]!.id;
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET status = 'active', last_used_step = 1 WHERE id = $1", [factor])).toBe("23514");
      // Expirado ainda pode ser desativado (libera a vaga de pendente da conta).
      await runtime.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [factor]);
      expect(
        await sqlState(owner, "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version, pending_expires_at) VALUES ($1, $2, $3, 1, now() + interval '16 minutes')", [account, ciphertext(), nonce()]),
      ).toBe("23514");
    });

    it("M4: API não recifra (42501); dono recifra com versão, nonce e ciphertext novos, em fator ativo E desativado, sem outra alteração", async () => {
      const account = await newAccount();
      const factor = await activeFactor(account);
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET secret_ciphertext = $2 WHERE id = $1", [factor, ciphertext()])).toBe("42501");
      expect(await sqlState(runtime, "UPDATE iam.mfa_totp_factors SET key_version = 2 WHERE id = $1", [factor])).toBe("42501");
      expect(await sqlState(owner, "UPDATE iam.mfa_totp_factors SET secret_ciphertext = $2 WHERE id = $1", [factor, ciphertext()])).toBe("23514");
      expect(await sqlState(owner, "UPDATE iam.mfa_totp_factors SET secret_ciphertext = $2, key_version = 2 WHERE id = $1", [factor, ciphertext()])).toBe("23514");
      expect(await sqlState(owner, "UPDATE iam.mfa_totp_factors SET secret_nonce = $2, key_version = 2 WHERE id = $1", [factor, nonce()])).toBe("23514");
      expect(
        await sqlState(owner, "UPDATE iam.mfa_totp_factors SET secret_ciphertext = $2, secret_nonce = $3, key_version = 2, status = 'disabled' WHERE id = $1", [factor, ciphertext(), nonce()]),
      ).toBe("23514");
      await owner.query("UPDATE iam.mfa_totp_factors SET secret_ciphertext = $2, secret_nonce = $3, key_version = 2 WHERE id = $1", [factor, ciphertext(), nonce()]);
      expect((await factorRow(factor)).key_version).toBe(2);

      await runtime.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [factor]);
      const disabledBefore = await factorRow(factor);
      await owner.query("UPDATE iam.mfa_totp_factors SET secret_ciphertext = $2, secret_nonce = $3, key_version = 3 WHERE id = $1", [factor, ciphertext(), nonce()]);
      expect(await factorRow(factor)).toMatchObject({ ...disabledBefore, key_version: 3 });
      // No desativado, só a recifragem: nada mais muda.
      expect(await sqlState(owner, "UPDATE iam.mfa_totp_factors SET disabled_at = disabled_at + interval '1 second' WHERE id = $1", [factor])).toBe("23514");
    });

    it("API não cria fator já ativo nem informa datas (privilégio por coluna) e não apaga; formatos inválidos recusados", async () => {
      const account = await newAccount();
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version, status) VALUES ($1, $2, $3, 1, 'active')", [account, ciphertext(), nonce()])).toBe("42501");
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version, created_at) VALUES ($1, $2, $3, 1, now())", [account, ciphertext(), nonce()])).toBe("42501");
      expect(await sqlState(owner, "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version, status, confirmed_at, last_used_step, last_used_at) VALUES ($1, $2, $3, 1, 'active', now(), 1, now())", [account, ciphertext(), nonce()])).toBe("23514");
      expect(await sqlState(runtime, "DELETE FROM iam.mfa_totp_factors")).toBe("42501");
      expect(await sqlState(runtime, "TRUNCATE iam.mfa_totp_factors")).toBe("42501");
      expect(await sqlState(owner, "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, 1)", [account, ciphertext(), randomBytes(11)])).toBe("23514");
      expect(await sqlState(owner, "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, 1)", [account, randomBytes(20), nonce()])).toBe("23514");
      expect(await sqlState(owner, "INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, 0)", [account, ciphertext(), nonce()])).toBe("23514");
    });

    it("concorrência: o MESMO passo gravado por duas sessões → a segunda espera e é recusada (replay)", async () => {
      const factor = await activeFactor(await newAccount(), 700);
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      const sql = "UPDATE iam.mfa_totp_factors SET last_used_step = 701 WHERE id = $1";
      expect(await race(a, [sql, [factor]], b, [sql, [factor]])).toBe("23514");
      expect((await factorRow(factor)).last_used_step).toBe("701");
    });

    it("concorrência: uso do TOTP durante a desativação → espera e é recusado", async () => {
      const factor = await activeFactor(await newAccount(), 800);
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      const result = await race(
        a,
        ["UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [factor]],
        b,
        ["UPDATE iam.mfa_totp_factors SET last_used_step = 801 WHERE id = $1", [factor]],
      );
      expect(result).toBe("23514");
      expect(await factorRow(factor)).toMatchObject({ status: "disabled", last_used_step: "800" });
    });
  });

  describe("códigos de recuperação", () => {
    it("API grava hash para fator ativo; fator de OUTRA conta, fator pendente e hash de 31 bytes → 23514; duplicado → 23505", async () => {
      const [a, b] = [await newAccount(), await newAccount()];
      const factorA = await activeFactor(a);
      const code = hash32();
      await runtime.query("INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1)", [a, factorA, code]);
      // Conta B com o fator de A: o gatilho BEFORE (fator ativo DA MESMA conta) recusa antes da FK composta.
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1)", [b, factorA, hash32()])).toBe("23514");
      const pending = await insertFactor(runtime, b);
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1)", [b, pending, hash32()])).toBe("23514");
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1)", [a, factorA, randomBytes(31)])).toBe("23514");
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1)", [a, factorA, code])).toBe("23505");
    });

    it("uso único e terminal (horário do banco); uso e revogação juntos recusados; API não altera hash nem apaga", async () => {
      const account = await newAccount();
      const factor = await activeFactor(account);
      const id = await insertCode(account, factor);
      expect(await sqlState(runtime, "UPDATE iam.mfa_recovery_codes SET used_at = now(), revoked_at = now() WHERE id = $1", [id])).toBe("23514");
      await runtime.query("UPDATE iam.mfa_recovery_codes SET used_at = now() + interval '1 day' WHERE id = $1", [id]);
      expect((await owner.query<{ ok: boolean }>("SELECT used_at <= clock_timestamp() AS ok FROM iam.mfa_recovery_codes WHERE id = $1", [id])).rows[0]!.ok).toBe(true);
      expect(await sqlState(runtime, "UPDATE iam.mfa_recovery_codes SET used_at = NULL WHERE id = $1", [id])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_recovery_codes SET used_at = now() WHERE id = $1", [id])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_recovery_codes SET revoked_at = now() WHERE id = $1", [id])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_recovery_codes SET code_hash = $2 WHERE id = $1", [id, hash32()])).toBe("42501");
      expect(await sqlState(runtime, "DELETE FROM iam.mfa_recovery_codes")).toBe("42501");
      expect(
        await sqlState(owner, "INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version, created_at) VALUES ($1, $2, $3, 1, now() + interval '1 hour')", [account, factor, hash32()]),
      ).toBe("23514");
    });

    it("fator desativado: código não é usado nem criado; revogação continua possível", async () => {
      const account = await newAccount();
      const factor = await activeFactor(account);
      const [toUse, toRevoke] = [await insertCode(account, factor), await insertCode(account, factor)];
      await runtime.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [factor]);
      expect(await sqlState(runtime, "UPDATE iam.mfa_recovery_codes SET used_at = now() WHERE id = $1", [toUse])).toBe("23514");
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1)", [account, factor, hash32()])).toBe("23514");
      await runtime.query("UPDATE iam.mfa_recovery_codes SET revoked_at = now() WHERE id = $1", [toRevoke]);
    });

    it("concorrência M2: uso de código durante a desativação do fator → espera e é recusado; o código continua sem uso", async () => {
      const account = await newAccount();
      const factor = await activeFactor(account);
      const code = await insertCode(account, factor);
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      const result = await race(
        a,
        ["UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [factor]],
        b,
        ["UPDATE iam.mfa_recovery_codes SET used_at = now() WHERE id = $1", [code]],
      );
      expect(result).toBe("23514");
      expect((await owner.query("SELECT used_at FROM iam.mfa_recovery_codes WHERE id = $1", [code])).rows[0].used_at).toBeNull();
    });

    it("concorrência M2: desativação desfeita (ROLLBACK) → o uso que esperava prossegue", async () => {
      const account = await newAccount();
      const factor = await activeFactor(account);
      const code = await insertCode(account, factor);
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      const result = await race(
        a,
        ["UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [factor]],
        b,
        ["UPDATE iam.mfa_recovery_codes SET used_at = now() WHERE id = $1", [code]],
        "ROLLBACK",
      );
      expect(result).toBe(OK);
    });
  });

  describe("autorizações de bootstrap", () => {
    it("API não emite (42501); uma aberta por conta; até 24 h; API consome uma vez (horário do banco); não revoga", async () => {
      const [account, other] = [await newAccount(), await newAccount()];
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [account, hash32()])).toBe("42501");
      const id = await insertBootstrap(account);
      expect(await sqlState(owner, "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [account, hash32()])).toBe("23505");
      expect(await sqlState(owner, "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '25 hours')", [other, hash32()])).toBe("23514");
      expect(
        await sqlState(owner, "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, created_at, expires_at) VALUES ($1, $2, now() + interval '1 hour', now() + interval '2 hours')", [other, hash32()]),
      ).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now() WHERE id = $1", [id])).toBe("42501");
      await runtime.query("UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() + interval '30 minutes' WHERE id = $1", [id]);
      expect((await owner.query<{ ok: boolean }>("SELECT consumed_at <= clock_timestamp() AS ok FROM iam.mfa_bootstrap_authorizations WHERE id = $1", [id])).rows[0]!.ok).toBe(true);
      expect(await sqlState(runtime, "UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() WHERE id = $1", [id])).toBe("23514");
      expect(await sqlState(owner, "UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = NULL WHERE id = $1", [id])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_bootstrap_authorizations SET token_hash = $2 WHERE id = $1", [id, hash32()])).toBe("42501");
    });

    it("autorização expirada não pode ser consumida", async () => {
      const account = await newAccount();
      const id = (
        await owner.query<{ id: string }>(
          "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, created_at, expires_at) VALUES ($1, $2, now() - interval '2 hours', now() - interval '1 hour') RETURNING id",
          [account, hash32()],
        )
      ).rows[0]!.id;
      expect(await sqlState(runtime, "UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() WHERE id = $1", [id])).toBe("23514");
    });

    it("emissor excluído: o vínculo vira NULL pelo gatilho (ON DELETE SET NULL); fora disso o emissor é imutável", async () => {
      const [target, issuer, another] = [await newAccount(), await newAccount(), await newAccount()];
      const id = await insertBootstrap(target, "1 hour", issuer);
      expect(await sqlState(owner, "UPDATE iam.mfa_bootstrap_authorizations SET issued_by_account_id = $2 WHERE id = $1", [id, another])).toBe("23514");
      await runtime.query("UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() WHERE id = $1", [id]);
      await owner.query("DELETE FROM iam.accounts WHERE id = $1", [issuer]);
      const row = (await owner.query("SELECT issued_by_account_id, consumed_at FROM iam.mfa_bootstrap_authorizations WHERE id = $1", [id])).rows[0];
      expect(row.issued_by_account_id).toBeNull();
      expect(row.consumed_at).not.toBeNull();
    });
  });

  describe("desafios", () => {
    it("login sem bootstrap; 'enroll' exige bootstrap aberto da MESMA conta; login não leva autorização", async () => {
      const [account, admin] = [await newAccount(), await newAccount()];
      await insertLogin(account);
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash) VALUES ($1, 'enroll', $2)", [account, hash32()])).toBe("23514");
      const bootstrap = await insertBootstrap(admin);
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, bootstrap_id) VALUES ($1, 'login', $2, $3)", [admin, hash32(), bootstrap])).toBe("23514");
      // Autorização de OUTRA conta: o gatilho BEFORE (autorização aberta DA MESMA conta) recusa antes da FK composta.
      expect(await sqlState(runtime, ENROLL, [account, hash32(), bootstrap])).toBe("23514");
      await insertEnroll(runtime, admin, bootstrap);
    });

    it("I2 (decisão a): um desafio válido por autorização; novo só após o anterior expirar (encerrado na hora) ou ser consumido", async () => {
      const admin = await newAccount();
      const bootstrap = await insertBootstrap(admin);
      const expired = await insertExpiredEnroll(admin, bootstrap);
      const second = await insertEnroll(runtime, admin, bootstrap);
      const closed = (await owner.query("SELECT closed_at, consumed_at FROM iam.mfa_challenges WHERE id = $1", [expired])).rows[0];
      expect(closed.closed_at).not.toBeNull();
      expect(closed.consumed_at).toBeNull();
      // O segundo ainda é válido: um terceiro é recusado.
      expect(await sqlState(runtime, ENROLL, [admin, hash32(), bootstrap])).toBe("23514");
      await runtime.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [second]);
      const third = await insertEnroll(runtime, admin, bootstrap);
      const open = await owner.query<{ id: string }>(
        "SELECT id FROM iam.mfa_challenges WHERE bootstrap_id = $1 AND consumed_at IS NULL AND closed_at IS NULL",
        [bootstrap],
      );
      expect(open.rows.map((row) => row.id)).toEqual([third]);
      // Autorização consumida: nenhum desafio novo.
      await runtime.query("UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() WHERE id = $1", [bootstrap]);
      expect(await sqlState(runtime, ENROLL, [admin, hash32(), bootstrap])).toBe("23514");
    });

    it("encerramento: só de desafio expirado e não consumido; encerrado é terminal; horário do banco", async () => {
      const admin = await newAccount();
      const bootstrap = await insertBootstrap(admin);
      const expired = await insertExpiredEnroll(admin, bootstrap);
      const valid = await insertEnroll(runtime, admin, bootstrap); // encerra o expirado
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET closed_at = now() WHERE id = $1", [valid])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET closed_at = now() WHERE id = $1", [expired])).toBe("23514");

      const account = await newAccount();
      const login = (
        await owner.query<{ id: string }>(
          "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, created_at, expires_at) VALUES ($1, 'login', $2, now() - interval '10 minutes', now() - interval '6 minutes') RETURNING id",
          [account, hash32()],
        )
      ).rows[0]!.id;
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET closed_at = now(), consumed_at = now() WHERE id = $1", [login])).toBe("23514");
      await runtime.query("UPDATE iam.mfa_challenges SET closed_at = now() + interval '1 day' WHERE id = $1", [login]);
      expect((await owner.query<{ ok: boolean }>("SELECT closed_at <= clock_timestamp() AS ok FROM iam.mfa_challenges WHERE id = $1", [login])).rows[0]!.ok).toBe(true);
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [login])).toBe("23514");
    });

    it("concorrência I2: dois desafios de cadastro simultâneos para a mesma autorização → o segundo espera e é recusado (23505)", async () => {
      const admin = await newAccount();
      const bootstrap = await insertBootstrap(admin);
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      const result = await race(a, [ENROLL, [admin, hash32(), bootstrap]], b, [ENROLL, [admin, hash32(), bootstrap]]);
      expect(result).toBe("23505");
      const open = await owner.query("SELECT count(*)::int AS n FROM iam.mfa_challenges WHERE bootstrap_id = $1 AND consumed_at IS NULL AND closed_at IS NULL", [bootstrap]);
      expect(open.rows[0].n).toBe(1);
    });

    it("concorrência I2: com um anterior EXPIRADO, duas criações simultâneas → só uma vale", async () => {
      const admin = await newAccount();
      const bootstrap = await insertBootstrap(admin);
      await insertExpiredEnroll(admin, bootstrap);
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      const result = await race(a, [ENROLL, [admin, hash32(), bootstrap]], b, [ENROLL, [admin, hash32(), bootstrap]]);
      expect(["23505", "23514"]).toContain(result);
      const open = await owner.query("SELECT count(*)::int AS n FROM iam.mfa_challenges WHERE bootstrap_id = $1 AND consumed_at IS NULL AND closed_at IS NULL", [bootstrap]);
      expect(open.rows[0].n).toBe(1);
    });

    it("concorrência I2: primeira criação desfeita (ROLLBACK) → a segunda prossegue", async () => {
      const admin = await newAccount();
      const bootstrap = await insertBootstrap(admin);
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      expect(await race(a, [ENROLL, [admin, hash32(), bootstrap]], b, [ENROLL, [admin, hash32(), bootstrap]], "ROLLBACK")).toBe(OK);
    });

    it("concorrência M2: desafio de cadastro durante a revogação da autorização → espera e é recusado", async () => {
      const admin = await newAccount();
      const bootstrap = await insertBootstrap(admin);
      const [a, b] = [await connectOwner(), await connectRuntime()];
      const result = await race(a, ["UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now() WHERE id = $1", [bootstrap]], b, [ENROLL, [admin, hash32(), bootstrap]]);
      expect(result).toBe("23514");
      expect((await owner.query("SELECT count(*)::int AS n FROM iam.mfa_challenges WHERE bootstrap_id = $1", [bootstrap])).rows[0].n).toBe(0);
    });

    it("tentativas de uma em uma até 5 (sempre sobre o valor ATUAL); sem tentativas não consome; consumo único; nada muda depois", async () => {
      const account = await newAccount();
      const id = await insertLogin(account);
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET attempt_count = attempt_count + 2 WHERE id = $1", [id])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET attempt_count = attempt_count WHERE id = $1", [id])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET attempt_count = attempt_count + 1, consumed_at = now() WHERE id = $1", [id])).toBe("23514");
      for (let attempt = 0; attempt < 5; attempt++) await runtime.query("UPDATE iam.mfa_challenges SET attempt_count = attempt_count + 1 WHERE id = $1", [id]);
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET attempt_count = attempt_count + 1 WHERE id = $1", [id])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [id])).toBe("23514");

      const other = await insertLogin(account);
      await runtime.query("UPDATE iam.mfa_challenges SET consumed_at = now() + interval '1 day' WHERE id = $1", [other]);
      expect((await owner.query<{ ok: boolean }>("SELECT consumed_at <= clock_timestamp() AS ok FROM iam.mfa_challenges WHERE id = $1", [other])).rows[0]!.ok).toBe(true);
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [other])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET attempt_count = attempt_count + 1 WHERE id = $1", [other])).toBe("23514");
    });

    it("concorrência: tentativa gravada com valor ABSOLUTO desatualizado durante outra tentativa → espera e é recusada", async () => {
      const id = await insertLogin(await newAccount());
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      const result = await race(
        a,
        ["UPDATE iam.mfa_challenges SET attempt_count = attempt_count + 1 WHERE id = $1", [id]],
        b,
        ["UPDATE iam.mfa_challenges SET attempt_count = 1 WHERE id = $1", [id]],
      );
      expect(result).toBe("23514");
      expect((await owner.query("SELECT attempt_count FROM iam.mfa_challenges WHERE id = $1", [id])).rows[0].attempt_count).toBe(1);
    });

    it("concorrência: duas tentativas relativas simultâneas → as duas contam", async () => {
      const id = await insertLogin(await newAccount());
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      const sql = "UPDATE iam.mfa_challenges SET attempt_count = attempt_count + 1 WHERE id = $1";
      expect(await race(a, [sql, [id]], b, [sql, [id]])).toBe(OK);
      expect((await owner.query("SELECT attempt_count FROM iam.mfa_challenges WHERE id = $1", [id])).rows[0].attempt_count).toBe(2);
    });

    it("concorrência: consumo duplo do mesmo desafio → o segundo espera e é recusado", async () => {
      const id = await insertLogin(await newAccount());
      const [a, b] = [await connectRuntime(), await connectRuntime()];
      const sql = "UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1";
      expect(await race(a, [sql, [id]], b, [sql, [id]])).toBe("23514");
    });

    it("desafio expirado não muda; prazo acima de 5 min e criação no futuro recusados; API não altera token nem apaga", async () => {
      const account = await newAccount();
      const expired = (
        await owner.query<{ id: string }>(
          "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, created_at, expires_at) VALUES ($1, 'login', $2, now() - interval '10 minutes', now() - interval '6 minutes') RETURNING id",
          [account, hash32()],
        )
      ).rows[0]!.id;
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET attempt_count = attempt_count + 1 WHERE id = $1", [expired])).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [expired])).toBe("23514");
      expect(await sqlState(runtime, "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, expires_at) VALUES ($1, 'login', $2, now() + interval '6 minutes')", [account, hash32()])).toBe("23514");
      expect(
        await sqlState(owner, "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, created_at, expires_at) VALUES ($1, 'login', $2, now() + interval '1 hour', now() + interval '62 minutes')", [account, hash32()]),
      ).toBe("23514");
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET token_hash = $2 WHERE id = $1", [expired, hash32()])).toBe("42501");
      expect(await sqlState(runtime, "UPDATE iam.mfa_challenges SET ip_hash = $2 WHERE id = $1", [expired, hash32()])).toBe("42501");
      expect(await sqlState(runtime, "DELETE FROM iam.mfa_challenges")).toBe("42501");
    });
  });

  it("integridade conta × fator e conta × autorização: FKs compostas presentes no catálogo", async () => {
    const fks = await owner.query<{ name: string; def: string }>(
      `SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE contype = 'f' AND conname IN ('mfa_recovery_codes_factor_fkey', 'mfa_challenges_bootstrap_fkey') ORDER BY 1`,
    );
    expect(fks.rows).toEqual([
      { name: "mfa_challenges_bootstrap_fkey", def: expect.stringContaining("FOREIGN KEY (account_id, bootstrap_id) REFERENCES iam.mfa_bootstrap_authorizations(account_id, id)") },
      { name: "mfa_recovery_codes_factor_fkey", def: expect.stringContaining("FOREIGN KEY (account_id, factor_id) REFERENCES iam.mfa_totp_factors(account_id, id)") },
    ]);
  });

  it("CHECKs ampliados aceitam os valores novos e continuam aceitando os antigos", async () => {
    const account = await newAccount();
    const definition = async (name: string) =>
      (await owner.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = $1", [name])).rows[0]!.def;
    expect(await definition("sessions_revoked_reason_check")).toMatch(/'token_reuse'.*'mfa_changed'/);
    expect(await definition("auth_attempts_scope_check")).toMatch(/'reset_email'.*'mfa_account'.*'mfa_ip'/);
    for (const event of ["tenant_switched", "mfa_enrollment_started", "mfa_disabled", "mfa_recovery_used", "mfa_recovery_regenerated", "mfa_bootstrap_issued", "mfa_bootstrap_consumed", "mfa_bootstrap_revoked"]) {
      expect(await definition("auth_events_event_check"), event).toContain(`'${event}'`);
    }
    await runtime.query("INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'mfa_disabled')", [account]);
    expect(await sqlState(runtime, "INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'mfa_inventado')", [account])).toBe("23514");
  });
});

describe.skipIf(resolution.status === "absent")("migration create-iam-mfa: Down guardado (integração, banco temporário)", () => {
  let subset: MigrationSubset;
  let temp: TemporaryDatabase;
  let client: pg.Client;
  let config: DatabaseConfig;
  let account: string;
  const down = () => runMigrations({ config, direction: "down", count: 1, logger, dir: subset.dir });
  const tables = async () =>
    (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'iam' AND table_name LIKE 'mfa\\_%'")).rows[0]!.n;
  const functions = async () =>
    (await client.query<{ n: number }>("SELECT count(*)::int AS n FROM pg_proc WHERE pronamespace = 'iam'::regnamespace AND proname LIKE 'mfa\\_%'")).rows[0]!.n;

  beforeAll(async () => {
    subset = await migrationsUpTo(NAME);
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "mfas");
    config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    await runMigrations({ config, direction: "up", logger, dir: subset.dir });
    client = new pg.Client(temp.clientConfig);
    await client.connect();
    account = randomUUID();
    await client.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [account, `mfas-down-${Date.now()}@exemplo.test`]);
  });

  afterAll(async () => {
    try {
      await client?.end();
      await subset?.remove();
    } finally {
      await temp?.drop();
    }
  });

  const refused = async () => {
    await expect(down()).rejects.toThrow(/Rollback de create-iam-mfa interrompido/);
    expect(await tables()).toBe(4);
    expect(await functions()).toBe(6);
  };

  it("com dado de MFA: rollback interrompido com mensagem clara e NADA alterado", async () => {
    await client.query("INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, 1)", [
      account,
      randomBytes(36),
      randomBytes(12),
    ]);
    await refused();
    expect((await client.query("SELECT count(*)::int AS n FROM iam.mfa_totp_factors")).rows[0].n).toBe(1);
    await client.query("DELETE FROM iam.mfa_totp_factors");
  });

  it("com evento novo: também recusa", async () => {
    await client.query("INSERT INTO iam.auth_events (event) VALUES ('mfa_bootstrap_issued')");
    await refused();
    await client.query("DELETE FROM iam.auth_events WHERE event = 'mfa_bootstrap_issued'");
  });

  it("com escopo de tentativa novo: também recusa", async () => {
    await client.query("INSERT INTO iam.auth_attempts (scope, key_hash, window_start, expires_at) VALUES ('mfa_ip', $1, now(), now() + interval '1 hour')", [randomBytes(32)]);
    await refused();
    await client.query("DELETE FROM iam.auth_attempts WHERE scope = 'mfa_ip'");
  });

  it("com sessão revogada por mfa_changed: também recusa", async () => {
    await client.query(
      `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at, revoked_at, revoked_reason)
       VALUES ($1, $2, 'CUSTOMER', now() + interval '30 minutes', now() + interval '12 hours', now(), 'mfa_changed')`,
      [account, randomBytes(32)],
    );
    await refused();
    await client.query("DELETE FROM iam.sessions WHERE revoked_reason = 'mfa_changed'");
  });

  it("sem dados de MFA: rollback remove tabelas e funções e restaura os CHECKs; Up de novo reaplica", async () => {
    await down();
    expect(await tables()).toBe(0);
    expect(await functions()).toBe(0);
    const def = (await client.query<{ def: string }>("SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'sessions_revoked_reason_check'")).rows[0]!.def;
    expect(def).toContain("'token_reuse'");
    expect(def).not.toContain("mfa_changed");
    expect(await sqlState(client, "INSERT INTO iam.auth_events (event) VALUES ('mfa_disabled')")).toBe("23514");
    expect(await sqlState(client, "INSERT INTO iam.auth_attempts (scope, key_hash, window_start, expires_at) VALUES ('mfa_ip', $1, now(), now() + interval '1 hour')", [randomBytes(32)])).toBe("23514");
    await runMigrations({ config, direction: "up", logger, dir: subset.dir });
    expect(await tables()).toBe(4);
    expect(await functions()).toBe(6);
  });
});
