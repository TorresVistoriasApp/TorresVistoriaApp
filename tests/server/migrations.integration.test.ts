import { copyFile, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { PG_MIGRATE_LOCK_ID } from "node-pg-migrate";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import {
  MIGRATIONS_DIR,
  getMigrationStatus,
  runMigrations,
} from "../../server/src/infra/database/migrations.ts";
import {
  createTemporaryDatabase,
  requireTestTarget,
  resolveTestDatabaseUrl,
  type TemporaryDatabase,
} from "./support/test-database.ts";

/**
 * Integração REAL com o PostgreSQL LOCAL (infra/postgres/compose.yaml).
 *
 * Roda só com TORRES_TEST_DATABASE_URL apontando para localhost, validada e
 * desmontada em campos explícitos por support/test-database.ts (definida mas
 * recusada → os testes falham). Para não alterar o banco de desenvolvimento,
 * cria um banco temporário `torres_migtest_<aleatório>` no mesmo servidor e o
 * remove ao final.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);

const IAM_TABLES = ["accounts", "auth_attempts", "auth_events", "one_time_tokens", "sessions"];
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe.skipIf(resolution.status === "absent")("migrations IAM no PostgreSQL local (integração)", () => {
  let temp: TemporaryDatabase;
  let config: DatabaseConfig;
  let db: pg.Client;

  /** Objetos fora do esquema iam (para provar que a migration não toca neles). */
  const foreignObjects = async () =>
    (
      await db.query<{ object: string }>(
        `SELECT n.nspname || '.' || c.relname || ':' || c.relkind::text AS object
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname NOT IN ('iam', 'pg_catalog', 'information_schema', 'pg_toast')
           AND c.relname NOT LIKE 'pgmigrations%'
         ORDER BY 1`,
      )
    ).rows.map((row) => row.object);

  const iamSchemaExists = async () =>
    (await db.query("SELECT 1 FROM pg_namespace WHERE nspname = 'iam'")).rowCount === 1;

  const history = async () =>
    (await db.query<{ name: string }>("SELECT name FROM public.pgmigrations ORDER BY id")).rows.map((r) => r.name);

  /**
   * Esta suíte valida SOMENTE a migration IAM inicial: roda sobre uma cópia
   * dela num diretório temporário, para que migrations posteriores (ex.:
   * família de sessões, P1.3.3B) não alterem o histórico esperado aqui.
   */
  let iamOnlyDir: string;

  beforeAll(async () => {
    iamOnlyDir = await mkdtemp(path.join(tmpdir(), "torres-iam-only-"));
    const iamFile = (await readdir(MIGRATIONS_DIR)).find((file) => file.endsWith("_create-iam-schema.sql"))!;
    await copyFile(path.join(MIGRATIONS_DIR, iamFile), path.join(iamOnlyDir, iamFile));

    temp = await createTemporaryDatabase(requireTestTarget(resolution), "mig");
    config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
    db = new pg.Client(temp.clientConfig);
    await db.connect();
  });

  afterAll(async () => {
    try {
      if (iamOnlyDir) await rm(iamOnlyDir, { recursive: true, force: true });
      await db?.end();
    } finally {
      await temp?.drop();
    }
  });

  let objectsBefore: string[] = [];
  let migrationName = "";

  it("banco novo: migration IAM pendente e nenhum objeto iam", async () => {
    objectsBefore = await foreignObjects();
    const status = await getMigrationStatus({ config, dir: iamOnlyDir });
    expect(status.entries.length).toBeGreaterThan(0);
    expect(status.entries.every((entry) => entry.appliedAt === null)).toBe(true);
    migrationName = status.entries.find((entry) => entry.name.endsWith("_create-iam-schema"))!.name;
    expect(await iamSchemaExists()).toBe(false);
  });

  it("aplica a migration: esquema, tabelas vazias e histórico", async () => {
    const result = await runMigrations({ config, direction: "up", logger, dir: iamOnlyDir });
    expect(result.migrations).toContain(migrationName);
    expect(await history()).toEqual([migrationName]);

    const tables = await db.query<{ table_name: string }>(
      "SELECT table_name FROM information_schema.tables WHERE table_schema = 'iam' ORDER BY 1",
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual(IAM_TABLES);
    for (const table of IAM_TABLES) {
      expect((await db.query(`SELECT count(*)::int AS n FROM iam.${table}`)).rows[0].n, table).toBe(0);
    }
    // Nada fora do esquema iam foi criado ou alterado (exceto o histórico pgmigrations).
    expect(await foreignObjects()).toEqual(objectsBefore);

    const status = await getMigrationStatus({ config, dir: iamOnlyDir });
    expect(status.entries.find((entry) => entry.name === migrationName)?.appliedAt).not.toBeNull();
  });

  it("estrutura: tipos de colunas", async () => {
    const columns = await db.query<{ table_name: string; column_name: string; data_type: string; is_nullable: string }>(
      `SELECT table_name, column_name, data_type, is_nullable FROM information_schema.columns
       WHERE table_schema = 'iam' ORDER BY table_name, ordinal_position`,
    );
    const map = new Map(columns.rows.map((c) => [`${c.table_name}.${c.column_name}`, c]));
    const expectColumn = (key: string, type: string, nullable: "YES" | "NO") =>
      expect(map.get(key), key).toMatchObject({ data_type: type, is_nullable: nullable });

    expectColumn("accounts.id", "uuid", "NO");
    expectColumn("accounts.email", "text", "NO");
    expectColumn("accounts.password_hash", "text", "YES");
    expectColumn("accounts.locked_until", "timestamp with time zone", "YES");
    expectColumn("sessions.token_hash", "bytea", "NO");
    expectColumn("sessions.active_tenant_id", "uuid", "YES");
    expectColumn("sessions.absolute_expires_at", "timestamp with time zone", "NO");
    expectColumn("one_time_tokens.token_hash", "bytea", "NO");
    expectColumn("auth_events.account_id", "uuid", "YES");
    expectColumn("auth_attempts.key_hash", "bytea", "NO");
    // Todas as datas com fuso horário.
    const dateColumns = columns.rows.filter((c) => /_at$|_until$|window_start/.test(c.column_name));
    expect(dateColumns.length).toBeGreaterThan(10);
    for (const column of dateColumns) expect(column.data_type, column.column_name).toBe("timestamp with time zone");
    // Sem colunas de dados pessoais na identidade.
    for (const forbidden of ["name", "full_name", "cpf", "document", "role", "tenant_id", "phone"]) {
      expect(map.has(`accounts.${forbidden}`), forbidden).toBe(false);
    }
  });

  it("estrutura: índices e ações das chaves estrangeiras", async () => {
    const indexes = (
      await db.query<{ indexname: string }>("SELECT indexname FROM pg_indexes WHERE schemaname = 'iam'")
    ).rows.map((row) => row.indexname);
    for (const name of [
      "accounts_email_key",
      "sessions_token_hash_key",
      "sessions_account_active_idx",
      "sessions_absolute_expires_at_idx",
      "one_time_tokens_token_hash_key",
      "one_time_tokens_account_pending_idx",
      "auth_events_account_created_idx",
      "auth_attempts_pkey",
      "auth_attempts_expires_at_idx",
    ]) {
      expect(indexes, name).toContain(name);
    }
    expect(indexes.some((name) => name.includes("last_seen"))).toBe(false);

    const fks = await db.query<{ table: string; action: string }>(
      `SELECT conrelid::regclass::text AS table, confdeltype AS action
       FROM pg_constraint WHERE contype = 'f' AND connamespace = 'iam'::regnamespace ORDER BY 1`,
    );
    expect(Object.fromEntries(fks.rows.map((row) => [row.table, row.action]))).toEqual({
      "iam.auth_events": "n", // ON DELETE SET NULL — auditoria preservada
      "iam.one_time_tokens": "c", // CASCADE — efêmero
      "iam.sessions": "c", // CASCADE — efêmero
    });
  });

  it("restrições: CHECK e UNIQUE recusam dados inválidos (tudo revertido)", async () => {
    const expectViolation = async (sql: string, params: unknown[], code: string) => {
      await db.query("SAVEPOINT s");
      await expect(db.query(sql, params)).rejects.toMatchObject({ code });
      await db.query("ROLLBACK TO SAVEPOINT s");
    };
    const hash32 = Buffer.alloc(32, 1);
    await db.query("BEGIN");
    try {
      const id = "00000000-0000-4000-8000-000000000001";
      await db.query("INSERT INTO iam.accounts (id, email) VALUES ($1, 'teste@exemplo.test')", [id]);

      await expectViolation("INSERT INTO iam.accounts (id, email) VALUES (gen_random_uuid(), 'teste@exemplo.test')", [], "23505");
      await expectViolation("INSERT INTO iam.accounts (id, email) VALUES (gen_random_uuid(), 'Teste@Exemplo.test')", [], "23514");
      await expectViolation("INSERT INTO iam.accounts (id, email) VALUES (gen_random_uuid(), ' a@b.test')", [], "23514");
      await expectViolation(
        "INSERT INTO iam.accounts (id, email, password_hash) VALUES (gen_random_uuid(), 'x@exemplo.test', repeat('a', 60))",
        [],
        "23514",
      );
      await expectViolation(
        "INSERT INTO iam.accounts (id, email, password_hash, password_algo) VALUES (gen_random_uuid(), 'y@exemplo.test', repeat('a', 60), 'md5')",
        [],
        "23514",
      );
      await expectViolation("UPDATE iam.accounts SET status = 'banido' WHERE id = $1", [id], "23514");
      await expectViolation("UPDATE iam.accounts SET failed_login_count = -1 WHERE id = $1", [id], "23514");

      const session = (columns: string, values: string) =>
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at${columns})
         VALUES ($1, $2, 'CUSTOMER', now() + interval '1 hour', now() + interval '7 days'${values})`;
      await db.query(session("", ""), [id, hash32]);
      await expectViolation(session("", ""), [id, hash32], "23505"); // token_hash único
      await expectViolation(session("", ""), [id, Buffer.alloc(31, 2)], "23514"); // tamanho do hash
      await expectViolation(session(", revoked_at", ", now()"), [id, Buffer.alloc(32, 3)], "23514"); // sem motivo
      await expectViolation(session(", active_tenant_id", ", gen_random_uuid()"), [id, Buffer.alloc(32, 4)], "23514");
      await expectViolation(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, 'ROOT', now() + interval '1 hour', now() + interval '1 day')`,
        [id, Buffer.alloc(32, 5)],
        "23514",
      );
      await expectViolation(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, 'CUSTOMER', now() + interval '2 days', now() + interval '1 day')`,
        [id, Buffer.alloc(32, 6)],
        "23514",
      );
      await expectViolation(
        "INSERT INTO iam.one_time_tokens (account_id, purpose, token_hash, expires_at) VALUES ($1, 'login', $2, now() + interval '1 hour')",
        [id, Buffer.alloc(32, 7)],
        "23514",
      );
      await expectViolation(
        "INSERT INTO iam.auth_events (event) VALUES ('senha_digitada')",
        [],
        "23514",
      );
      await expectViolation(
        "INSERT INTO iam.auth_attempts (scope, key_hash, window_start, expires_at) VALUES ('login_ip', $1, now(), now() - interval '1 minute')",
        [hash32],
        "23514",
      );

      // Exclusão da conta: sessões/tokens somem; auditoria fica, sem vínculo.
      await db.query(
        "INSERT INTO iam.one_time_tokens (account_id, purpose, token_hash, expires_at) VALUES ($1, 'password_reset', $2, now() + interval '1 hour')",
        [id, Buffer.alloc(32, 8)],
      );
      await db.query("INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'login_succeeded')", [id]);
      await db.query("DELETE FROM iam.accounts WHERE id = $1", [id]);
      expect((await db.query("SELECT count(*)::int AS n FROM iam.sessions")).rows[0].n).toBe(0);
      expect((await db.query("SELECT count(*)::int AS n FROM iam.one_time_tokens")).rows[0].n).toBe(0);
      expect((await db.query("SELECT account_id FROM iam.auth_events")).rows).toEqual([{ account_id: null }]);
    } finally {
      await db.query("ROLLBACK");
    }
    for (const table of IAM_TABLES) {
      expect((await db.query(`SELECT count(*)::int AS n FROM iam.${table}`)).rows[0].n, table).toBe(0);
    }
  });

  it("auth_attempts: INSERT ... ON CONFLICT soma corretamente sob concorrência", async () => {
    const pool = new pg.Pool({ ...temp.clientConfig, max: 10 });
    const key = Buffer.alloc(32, 9);
    try {
      const results = await Promise.all(
        Array.from({ length: 25 }, () =>
          pool.query<{ attempt_count: number }>(
            `INSERT INTO iam.auth_attempts (scope, key_hash, window_start, expires_at)
             VALUES ('login_email', $1, date_trunc('minute', now()), date_trunc('minute', now()) + interval '15 minutes')
             ON CONFLICT (scope, key_hash, window_start)
             DO UPDATE SET attempt_count = iam.auth_attempts.attempt_count + 1, last_attempt_at = now()
             RETURNING attempt_count`,
            [key],
          ),
        ),
      );
      const counts = results.map((r) => r.rows[0]!.attempt_count).sort((a, b) => a - b);
      expect(Math.max(...counts)).toBe(25);
      expect(new Set(counts).size).toBe(25); // cada tentativa viu um valor distinto
    } finally {
      await pool.query("DELETE FROM iam.auth_attempts WHERE key_hash = $1", [key]);
      await pool.end();
    }
    expect((await db.query("SELECT count(*)::int AS n FROM iam.auth_attempts")).rows[0].n).toBe(0);
  });

  it("bloqueio: recusa execução simultânea enquanto outro processo detém o lock", async () => {
    const holder = new pg.Client(temp.clientConfig);
    await holder.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(${PG_MIGRATE_LOCK_ID})`);
      await expect(runMigrations({ config, direction: "up", logger, dir: iamOnlyDir })).rejects.toThrow(/Another migration is already running/);
    } finally {
      await holder.query(`SELECT pg_advisory_unlock(${PG_MIGRATE_LOCK_ID})`);
      await holder.end();
    }
    // Liberado o lock, o runner volta a funcionar (nada pendente).
    await expect(runMigrations({ config, direction: "up", logger, dir: iamOnlyDir })).resolves.toMatchObject({ migrations: [] });
  });

  it("ordem: recusa migration nova com prefixo anterior a uma já aplicada", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "torres-order-"));
    try {
      for (const file of await readdir(iamOnlyDir)) {
        if (file.endsWith(".sql")) await copyFile(path.join(iamOnlyDir, file), path.join(dir, file));
      }
      await writeFile(
        path.join(dir, "20200101000000000_fora-de-ordem.sql"),
        "-- Up Migration\nSELECT 1;\n-- Down Migration\nSELECT 1;\n",
      );
      await expect(runMigrations({ config, direction: "up", logger, dir })).rejects.toThrow(/preceding already run migration/);
      expect(await history()).toEqual([migrationName]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rollback remove somente os objetos IAM e o registro no histórico", async () => {
    const result = await runMigrations({ config, direction: "down", logger, dir: iamOnlyDir });
    expect(result.migrations).toEqual([migrationName]);
    expect(await iamSchemaExists()).toBe(false);
    const iamFunctions = await db.query(
      "SELECT count(*)::int AS n FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'iam'",
    );
    expect(iamFunctions.rows[0].n).toBe(0);
    expect(await history()).toEqual([]);
    expect(await foreignObjects()).toEqual(objectsBefore);
  });

  it("reaplicação: estrutura recriada e histórico com uma única entrada", async () => {
    await runMigrations({ config, direction: "up", logger, dir: iamOnlyDir });
    expect(await iamSchemaExists()).toBe(true);
    expect(await history()).toEqual([migrationName]);
    const tables = await db.query("SELECT count(*)::int AS n FROM information_schema.tables WHERE table_schema = 'iam'");
    expect(tables.rows[0].n).toBe(IAM_TABLES.length);
    for (const table of IAM_TABLES) {
      expect((await db.query(`SELECT count(*)::int AS n FROM iam.${table}`)).rows[0].n, table).toBe(0);
    }
  });
});
