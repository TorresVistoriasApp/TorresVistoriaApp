import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import {
  LOCAL_DATABASE_HOSTS,
  MIGRATIONS_DIR,
  MigrationTargetError,
  assertLocalDatabaseTarget,
  buildMigrationClientConfig,
  buildRunnerOptions,
  createMigrationFile,
  getMigrationStatus,
  listMigrationFiles,
  runMigrations,
  scrubRunnerMessage,
} from "../../server/src/infra/database/migrations.ts";

const PASSWORD = "senhaMigracaoFicticia";

function dbConfig(url: string, env: Record<string, string> = {}): DatabaseConfig {
  return loadConfig({ NODE_ENV: "test", DATABASE_URL: url, ...env }).database!;
}

const silentLogger = { info: () => undefined, warn: () => undefined, error: () => undefined };

describe("assertLocalDatabaseTarget", () => {
  it.each([
    ["localhost", `postgresql://u:${PASSWORD}@localhost:55432/torres_dev`, "localhost"],
    ["127.0.0.1", `postgresql://u:${PASSWORD}@127.0.0.1:55432/torres_dev`, "127.0.0.1"],
    ["::1", `postgresql://u:${PASSWORD}@[::1]:55432/torres_dev`, "::1"],
    ["LOCALHOST (normalizado)", `postgres://u:${PASSWORD}@LOCALHOST/torres_dev`, "localhost"],
  ])("aceita %s", (_name, url, host) => {
    expect(assertLocalDatabaseTarget(dbConfig(url))).toMatchObject({ host, database: "torres_dev" });
  });

  it.each([
    ["Supabase", `postgresql://u:${PASSWORD}@db.abcdefghijklmnopqrst.supabase.co:5432/postgres`],
    ["pooler do Supabase", `postgresql://u:${PASSWORD}@aws-0-sa-east-1.pooler.supabase.com:6543/postgres`],
    ["IP privado", `postgresql://u:${PASSWORD}@10.0.0.5:5432/torres`],
    ["outro loopback", `postgresql://u:${PASSWORD}@127.0.0.2:5432/torres`],
    ["subdomínio enganoso", `postgresql://u:${PASSWORD}@localhost.exemplo.test:5432/torres`],
    ["IPv6 não loopback", `postgresql://u:${PASSWORD}@[2001:db8::1]:5432/torres`],
  ])("recusa host remoto: %s", (_name, url) => {
    const error = (() => {
      try {
        assertLocalDatabaseTarget(dbConfig(url));
      } catch (e) {
        return e as Error;
      }
      throw new Error("deveria ter recusado");
    })();
    expect(error).toBeInstanceOf(MigrationTargetError);
    expect(error.message).toContain("não é local");
    expect(error.message).not.toContain(PASSWORD);
    expect(error.message).not.toContain("supabase");
  });

  it.each(["host=remoto.exemplo.test", "hostaddr=10.0.0.5", "service=producao"])(
    "recusa parâmetro que redireciona o destino: ?%s",
    (param) => {
      expect(() =>
        assertLocalDatabaseTarget(dbConfig(`postgresql://u:${PASSWORD}@localhost:55432/torres_dev?${param}`)),
      ).toThrow(/redirecionar o destino/);
    },
  );

  it("recusa sem conexão de migrations e sem nome de banco", () => {
    expect(() => assertLocalDatabaseTarget(null)).toThrow(/não está configurada/);
    expect(() => assertLocalDatabaseTarget(dbConfig(`postgresql://u:${PASSWORD}@localhost:55432/`))).toThrow(
      /não indica um banco/,
    );
  });

  it("a lista de hosts é fechada", () => {
    expect([...LOCAL_DATABASE_HOSTS].sort()).toEqual(["127.0.0.1", "::1", "localhost"]);
  });
});

describe("runMigrations / getMigrationStatus — recusa antes de conectar", () => {
  const remote = () => dbConfig(`postgresql://u:${PASSWORD}@db.exemplo.supabase.co:5432/postgres`);

  it("não cria cliente nem conecta quando o destino é remoto", async () => {
    const createClient = vi.fn();
    await expect(
      runMigrations({ config: remote(), direction: "up", logger: silentLogger, createClient }),
    ).rejects.toBeInstanceOf(MigrationTargetError);
    await expect(getMigrationStatus({ config: remote(), createClient })).rejects.toBeInstanceOf(
      MigrationTargetError,
    );
    expect(createClient).not.toHaveBeenCalled();
  });

  it("valida --count antes de conectar", async () => {
    const createClient = vi.fn();
    await expect(
      runMigrations({
        config: dbConfig(`postgresql://u:${PASSWORD}@localhost:55432/torres_dev`),
        direction: "down",
        count: 0,
        logger: silentLogger,
        createClient,
      }),
    ).rejects.toThrow(/--count/);
    expect(createClient).not.toHaveBeenCalled();
  });
});

describe("configuração do runner", () => {
  it("bloqueio, ordem e transação por migration nunca são relaxados", () => {
    const options = buildRunnerOptions({ dbClient: {} as never, direction: "up", logger: silentLogger });
    expect(options).toMatchObject({
      dir: MIGRATIONS_DIR,
      migrationsTable: "pgmigrations",
      migrationsSchema: "public",
      checkOrder: true,
      noLock: false,
      advisoryLockMode: "fail",
      singleTransaction: false,
      createSchema: false,
      createMigrationsSchema: false,
      decamelize: false,
    });
  });

  it("logger do runner passa pela sanitização", () => {
    const info = vi.fn();
    const options = buildRunnerOptions({
      dbClient: {} as never,
      direction: "up",
      logger: { ...silentLogger, info },
    });
    options.logger!.info(`conexão postgresql://u:${PASSWORD}@localhost/db password=${PASSWORD}`);
    expect(info.mock.calls[0]![0]).not.toContain(PASSWORD);
  });

  it("mensagens do runner preservam o nome da migration (prefixo de 17 dígitos)", () => {
    expect(scrubRunnerMessage("### MIGRATION 20261201183951375_create-iam-schema (UP) ###")).toBe(
      "### MIGRATION 20261201183951375_create-iam-schema (UP) ###",
    );
    expect(scrubRunnerMessage("x".repeat(400))).toContain("[truncated]");
  });

  it("cliente de migration reusa a DatabaseConfig: TLS, timeout de conexão, sem statement_timeout", () => {
    const config = dbConfig(`postgresql://u:${PASSWORD}@localhost:55432/torres_dev`, {
      DATABASE_TLS: "disable",
      DATABASE_CONNECT_TIMEOUT_MS: "3000",
    });
    const clientConfig = buildMigrationClientConfig(config);
    expect(clientConfig).toMatchObject({
      ssl: false,
      application_name: "torres-api-migrate",
      connectionTimeoutMillis: 3_000,
    });
    expect(clientConfig).not.toHaveProperty("statement_timeout");
  });
});

describe("arquivos de migration do repositório", () => {
  it("nomes com prefixo UTC de 17 dígitos, únicos e em ordem", async () => {
    const files = await listMigrationFiles();
    expect(files.length).toBeGreaterThan(0);
    for (const name of files) expect(name).toMatch(/^\d{17}_[a-z0-9][a-z0-9_-]+$/);
    expect(new Set(files.map((name) => name.slice(0, 17))).size).toBe(files.length);
    expect([...files].sort()).toEqual(files);
  });

  it("cada arquivo tem exatamente um bloco Up e um Down", async () => {
    for (const file of await readdir(MIGRATIONS_DIR)) {
      if (!file.endsWith(".sql")) continue;
      const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
      expect(sql.match(/^\s*--[\s-]*up\s+migration/gim), file).toHaveLength(1);
      expect(sql.match(/^\s*--[\s-]*down\s+migration/gim), file).toHaveLength(1);
    }
  });

  it("migration IAM: rollback sem CASCADE e restrito ao esquema iam", async () => {
    const file = (await readdir(MIGRATIONS_DIR)).find((name) => name.endsWith("_create-iam-schema.sql"))!;
    const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
    const down = sql.slice(sql.search(/^\s*--[\s-]*down\s+migration/im));
    const statements = down
      .split("\n")
      .filter((line) => !line.trim().startsWith("--") && line.trim())
      .join("\n");
    expect(statements).not.toMatch(/cascade/i);
    for (const statement of statements.split(";").map((s) => s.trim()).filter(Boolean)) {
      expect(statement, statement).toMatch(/^DROP (TABLE|FUNCTION|SCHEMA) iam(\.|$)/);
    }
    // Sem dados de demonstração (ignora comentários, que documentam o uso previsto).
    const executable = sql
      .split("\n")
      .filter((line) => !line.trim().startsWith("--"))
      .join("\n");
    expect(executable).not.toMatch(/\b(INSERT|COPY)\s+(INTO\s+)?iam\./i);
  });
});

describe("createMigrationFile", () => {
  const dirs: string[] = [];
  afterEach(async () => {
    await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
  });

  it("cria arquivo SQL com prefixo UTC e marcadores Up/Down", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "torres-mig-"));
    dirs.push(dir);
    const file = await createMigrationFile("add-sessions-product", dir);
    expect(path.basename(file)).toMatch(/^\d{17}_add-sessions-product\.sql$/);
    const content = await readFile(file, "utf8");
    expect(content).toMatch(/-- Up Migration/);
    expect(content).toMatch(/-- Down Migration/);
  });

  it.each(["", "ab", "Nome Inválido", "../fora", "x".repeat(70)])("recusa nome inválido: %j", async (name) => {
    await expect(createMigrationFile(name, tmpdir())).rejects.toBeInstanceOf(MigrationTargetError);
  });
});

describe("CLI api:migrate", () => {
  const cli = path.resolve("server/src/migrate.ts");
  const run = (args: string[], env: Record<string, string>) =>
    spawnSync(process.execPath, [cli, ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...env },
    });

  it("recusa host remoto com código de saída 1 e sem expor credenciais", () => {
    const result = run(["up"], {
      NODE_ENV: "development",
      MIGRATION_DATABASE_URL: `postgresql://u:${PASSWORD}@db.exemplo.supabase.co:5432/postgres`,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("não é local");
    expect(result.stdout + result.stderr).not.toContain(PASSWORD);
  });

  it("não existe opção para desligar a proteção", () => {
    const result = run(["up", "--allow-remote", "--force", "--unsafe"], {
      NODE_ENV: "development",
      MIGRATION_DATABASE_URL: `postgresql://u:${PASSWORD}@10.0.0.5:5432/torres`,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("não é local");
  });

  // P1.5.1: a conexão da API (papel restrito) nunca serve de alternativa para migrations.
  it.each(["up", "status", "down"])("%s só com DATABASE_URL → recusado, sem fallback e sem expor credenciais", (command) => {
    const result = run([command], {
      NODE_ENV: "development",
      DATABASE_URL: `postgresql://u:${PASSWORD}@127.0.0.1:55432/torres_dev`,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("MIGRATION_DATABASE_URL é obrigatória");
    expect(result.stdout + result.stderr).not.toContain(PASSWORD);
  });

  it("MIGRATION_DATABASE_URL igual à DATABASE_URL → recusado antes de conectar", () => {
    const url = `postgresql://u:${PASSWORD}@127.0.0.1:55432/torres_dev`;
    const result = run(["status"], { NODE_ENV: "development", DATABASE_URL: url, MIGRATION_DATABASE_URL: url });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("não podem ser iguais");
    expect(result.stdout + result.stderr).not.toContain(PASSWORD);
  });

  it("comando desconhecido mostra o uso e falha", () => {
    const result = run(["apagar-tudo"], { NODE_ENV: "development" });
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Uso: migrate");
  });
});
