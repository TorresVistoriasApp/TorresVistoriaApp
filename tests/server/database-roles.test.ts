import { readFileSync } from "node:fs";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { ConfigError, loadConfig, loadMigrationConfig, type ApiConfig } from "../../server/src/config/env.ts";
import type { Database, QueryResult } from "../../server/src/infra/database/postgres.ts";
import {
  APP_SCHEMAS,
  RLS_SCHEMAS,
  RUNTIME_ROLE_CHECK_SQL,
  RUNTIME_ROLE_REASONS,
  RuntimeRoleRejectedError,
  evaluateRuntimeRole,
  verifyRuntimeDatabaseRole,
} from "../../server/src/infra/database/runtime-role-guard.ts";
import { REQUIRED_SCHEMA_SQL, RequiredSchemaRejectedError, verifyRequiredSchema } from "../../server/src/infra/database/required-schema-guard.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import { prepareApi } from "../../server/src/startup.ts";

/**
 * P1.5.1 — papel restrito da API, SEM banco real: separação das conexões (runtime × migrations),
 * avaliação do papel, consulta de verificação e inicialização falha-fechada. A prova no PostgreSQL
 * real (privilégios, RLS, dono das tabelas, troca de papel) está em runtime-role.integration.test.ts.
 */

const ROOT = path.resolve(__dirname, "../..");
const API_SECRET = "senha-ficticia-do-papel-da-api";
const MIGRATION_SECRET = "senha-ficticia-do-papel-de-migracao";
const API_ROLE = "papel_api_ficticio";
const MIGRATION_ROLE = "papel_migracao_ficticio";
const apiUrl = (host = "127.0.0.1", port = "55432") => `postgresql://${API_ROLE}:${API_SECRET}@${host}:${port}/torres_dev`;
const migrationUrl = (user = MIGRATION_ROLE, host = "127.0.0.1", port = "55432") =>
  `postgresql://${user}:${MIGRATION_SECRET}@${host}:${port}/torres_dev`;

/** Linha da verificação de um papel de execução correto. */
const SAFE_ROW = Object.freeze({
  same_identity: true,
  identity_rows: 1,
  superuser: false,
  bypass_rls: false,
  admin_attributes: false,
  admin_membership: false,
  object_owner: false,
  admin_privileges: false,
  app_schemas: APP_SCHEMAS.length,
  rls_tables: 4,
  rls_not_enforced: false,
});

// ---------------------------------------------------------------------------
// Configuração: duas conexões, sem fallback
// ---------------------------------------------------------------------------

describe("configuração da API (DATABASE_URL = papel de execução)", () => {
  const issues = (env: Record<string, string | undefined>) => {
    try {
      loadConfig(env);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      return (error as ConfigError).issues.join("\n");
    }
    return "";
  };

  it("a conexão da API vem só de DATABASE_URL: MIGRATION_DATABASE_URL nunca vira alternativa", () => {
    const config = loadConfig({ NODE_ENV: "development", MIGRATION_DATABASE_URL: migrationUrl() });
    expect(config.database).toBeNull();
    const both = loadConfig({ NODE_ENV: "development", DATABASE_URL: apiUrl(), MIGRATION_DATABASE_URL: migrationUrl() });
    expect(both.database!.url.reveal()).toBe(apiUrl());
  });

  it.each([
    ["texto idêntico", apiUrl(), apiUrl()],
    ["host em maiúsculas", apiUrl("localhost"), `postgresql://${API_ROLE}:${API_SECRET}@LOCALHOST:55432/torres_dev`],
    ["porta implícita × explícita", `postgresql://${API_ROLE}:${API_SECRET}@127.0.0.1/torres_dev`, `postgresql://${API_ROLE}:outra@127.0.0.1:5432/torres_dev`],
    ["mesmo usuário, outra senha", apiUrl(), `postgresql://${API_ROLE}:outra-senha@127.0.0.1:55432/torres_dev`],
  ])("mesma conta nas duas conexões (%s) → recusado, sem repetir valores", (_label, databaseUrl, migrationDatabaseUrl) => {
    const text = issues({ NODE_ENV: "development", DATABASE_URL: databaseUrl, MIGRATION_DATABASE_URL: migrationDatabaseUrl });
    expect(text).toContain("DATABASE_URL e MIGRATION_DATABASE_URL não podem ser iguais");
    expect(text).not.toContain(API_SECRET);
    expect(text).not.toContain(API_ROLE);
  });

  it("production: a credencial de migrations não pode estar no ambiente da API", () => {
    const text = issues({ NODE_ENV: "production", DATABASE_URL: apiUrl(), MIGRATION_DATABASE_URL: migrationUrl() });
    expect(text).toContain("MIGRATION_DATABASE_URL não pode estar no ambiente da API em production");
    expect(text).not.toContain(MIGRATION_SECRET);
  });
});

describe("loadMigrationConfig (MIGRATION_DATABASE_URL = papel de migrations)", () => {
  const issues = (env: Record<string, string | undefined>) => {
    try {
      loadMigrationConfig(env);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      return (error as ConfigError).issues.join("\n");
    }
    return "";
  };

  it("usa só MIGRATION_DATABASE_URL e suas próprias opções; a URL fica mascarada", () => {
    const config = loadMigrationConfig({
      MIGRATION_DATABASE_URL: migrationUrl(),
      MIGRATION_DATABASE_TLS: "disable",
      MIGRATION_DATABASE_CONNECT_TIMEOUT_MS: "3000",
      DATABASE_URL: apiUrl(),
      DATABASE_TLS: "verify",
    });
    expect(config.url.reveal()).toBe(migrationUrl());
    expect(config).toMatchObject({ tls: "disable", tlsCaFile: null, connectTimeoutMs: 3_000 });
    expect(JSON.stringify(config)).not.toContain(MIGRATION_SECRET);
  });

  it("sem MIGRATION_DATABASE_URL → recusado, mesmo com DATABASE_URL presente (sem fallback)", () => {
    for (const env of [{}, { DATABASE_URL: apiUrl(), DATABASE_TLS: "disable" }]) {
      const text = issues(env);
      expect(text).toContain("MIGRATION_DATABASE_URL é obrigatória");
      expect(text).not.toContain(API_SECRET);
    }
  });

  it.each([
    ["URL inválida", { MIGRATION_DATABASE_URL: "nao-e-url" }, "URL postgres:// ou postgresql:// válida"],
    ["TLS na URL", { MIGRATION_DATABASE_URL: `${migrationUrl()}?sslmode=disable` }, "não deve conter parâmetros de TLS"],
    ["CA sem verify", { MIGRATION_DATABASE_URL: migrationUrl(), MIGRATION_DATABASE_TLS_CA_FILE: "ca.pem" }, "exige MIGRATION_DATABASE_TLS=verify"],
    ["TLS desconhecido", { MIGRATION_DATABASE_URL: migrationUrl(), MIGRATION_DATABASE_TLS: "prefer" }, "deve ser disable ou verify"],
    ["igual à da API", { MIGRATION_DATABASE_URL: apiUrl(), DATABASE_URL: apiUrl() }, "não podem ser iguais"],
  ])("%s → recusado sem repetir valores", (_label, env, message) => {
    const text = issues(env);
    expect(text).toContain(message);
    expect(text).not.toMatch(new RegExp(`${MIGRATION_SECRET}|${API_SECRET}`));
  });
});

describe("separação no código: quem usa cada conexão", () => {
  const source = (relative: string) => readFileSync(path.join(ROOT, relative), "utf8");

  it("CLI de migrations e seed administrativo leem só a conexão de migrations", () => {
    const migrate = source("server/src/migrate.ts");
    expect(migrate).toContain("loadMigrationConfig(process.env)");
    expect(migrate).not.toMatch(/\bloadConfig\(/);
    const seed = source("server/scripts/seed-dev-account-core.ts");
    expect(seed).toContain("loadMigrationConfig(env)");
    expect(seed).not.toMatch(/config\.database\b/);
  });

  it("a API (pool e rotas) só conhece config.database, derivada de DATABASE_URL; nada de MIGRATION_* fora de env.ts", () => {
    for (const file of ["server/src/app.ts", "server/src/main.ts", "server/src/startup.ts", "server/src/infra/database/database-plugin.ts", "server/src/infra/database/postgres.ts"]) {
      expect(source(file), file).not.toMatch(/MIGRATION_DATABASE|loadMigrationConfig/);
    }
    expect(source("server/src/infra/database/database-plugin.ts")).toContain("createPostgresDatabase(options.config.database");
  });

  it("main.ts verifica o papel (prepareApi) antes de listen", () => {
    const main = source("server/src/main.ts");
    expect(main.indexOf("prepareApi(config)")).toBeGreaterThan(-1);
    expect(main.indexOf("prepareApi(config)")).toBeLessThan(main.indexOf("app.listen("));
    expect(main).not.toMatch(/\bbuildApp\(/);
  });
});

// ---------------------------------------------------------------------------
// Avaliação do papel
// ---------------------------------------------------------------------------

describe("evaluateRuntimeRole", () => {
  it("papel de execução correto → aprovado", () => {
    expect(evaluateRuntimeRole({ ...SAFE_ROW })).toEqual({ ok: true });
  });

  it.each([
    ["superuser", { superuser: true }],
    ["bypass_rls", { bypass_rls: true }],
    ["admin_attributes", { admin_attributes: true }],
    ["admin_membership", { admin_membership: true }],
    ["object_owner", { object_owner: true }],
    ["admin_privileges", { admin_privileges: true }],
    ["role_switched", { same_identity: false }],
    ["rls_not_enforced", { rls_not_enforced: true }],
    ["schema_not_ready", { app_schemas: APP_SCHEMAS.length - 1 }],
    ["schema_not_ready", { rls_tables: 0 }],
  ])("%s → recusado com essa categoria", (reason, overrides) => {
    expect(evaluateRuntimeRole({ ...SAFE_ROW, ...overrides })).toEqual({ ok: false, reasons: [reason] });
  });

  it("vários problemas → todas as categorias, na ordem fixa", () => {
    expect(evaluateRuntimeRole({ ...SAFE_ROW, superuser: true, bypass_rls: true, object_owner: true, same_identity: false })).toEqual({
      ok: false,
      reasons: ["role_switched", "superuser", "bypass_rls", "object_owner"],
    });
  });

  it.each([
    ["nulo", null],
    ["lista", [SAFE_ROW]],
    ["texto", "ok"],
    ["coluna ausente", (({ superuser: _omit, ...rest }) => rest)(SAFE_ROW)],
    ["booleano nulo (NULL do banco)", { ...SAFE_ROW, bypass_rls: null }],
    ["booleano em texto", { ...SAFE_ROW, superuser: "false" }],
    ["contagem em texto (bigint do driver)", { ...SAFE_ROW, rls_tables: "4" }],
    ["papel não encontrado", { ...SAFE_ROW, identity_rows: 0 }],
  ])("resultado inesperado (%s) → verification_failed, nunca aprovado", (_label, row) => {
    expect(evaluateRuntimeRole(row)).toEqual({ ok: false, reasons: ["verification_failed"] });
  });

  it("categorias conhecidas e estáveis", () => {
    expect(RUNTIME_ROLE_REASONS).toEqual([
      "verification_failed",
      "role_switched",
      "superuser",
      "bypass_rls",
      "admin_attributes",
      "admin_membership",
      "object_owner",
      "admin_privileges",
      "schema_not_ready",
      "rls_not_enforced",
    ]);
  });
});

describe("consulta de verificação", () => {
  const executable = RUNTIME_ROLE_CHECK_SQL.replace(/\s+/g, " ");

  it("uma instrução, aceita pela guarda do pool, somente leitura do catálogo", () => {
    expect(inspectStatement(RUNTIME_ROLE_CHECK_SQL, "pool")).toBeNull();
    // Fora dos literais ('CREATE', 'TRUNCATE'... são nomes de privilégio consultados, não comandos).
    const outsideLiterals = executable.replace(/'[^']*'/g, "''");
    expect(outsideLiterals).not.toMatch(/\b(INSERT|UPDATE|DELETE|TRUNCATE|ALTER|CREATE|DROP|GRANT|REVOKE|SET|RESET)\b/i);
    expect(outsideLiterals).not.toMatch(/;/);
  });

  it("compara session_user com current_user e usa pertencimento indireto (MEMBER)", () => {
    expect(executable).toContain("(session_user = current_user) AS same_identity");
    expect(executable).toContain("WHERE r.rolname = current_user");
    expect(executable.match(/pg_has_role\(current_user, [a-z.]+, 'MEMBER'\)/g)?.length).toBeGreaterThanOrEqual(5);
    for (const attribute of ["rolsuper", "rolbypassrls", "rolcreaterole", "rolcreatedb", "rolreplication"]) {
      expect(executable, attribute).toContain(attribute);
    }
    expect(executable).toContain("starts_with(rolname, 'pg_')");
  });

  it("donos e privilégios administrativos: banco, esquemas (e public), tabelas e funções", () => {
    for (const fragment of ["d.datdba", "n.nspowner", "t.relowner", "p.proowner", "has_database_privilege(pg_catalog.current_database(), 'CREATE')", "has_schema_privilege(n.oid, 'CREATE')", "'TRUNCATE'", "'TRIGGER'", "'REFERENCES'", "relforcerowsecurity"]) {
      expect(executable, fragment).toContain(fragment);
    }
  });

  it("esquemas verificados", () => {
    expect(APP_SCHEMAS).toEqual(["iam", "tenancy", "vistoria"]);
    expect(RLS_SCHEMAS).toEqual(["vistoria"]);
  });
});

describe("verifyRuntimeDatabaseRole", () => {
  const db = (answer: () => Promise<QueryResult>) => ({ query: vi.fn(answer) as unknown as Database["query"] });

  it("envia a consulta com os esquemas e avalia a única linha", async () => {
    const fake = db(async () => ({ rows: [{ ...SAFE_ROW }], rowCount: 1 }));
    await expect(verifyRuntimeDatabaseRole(fake)).resolves.toEqual({ ok: true });
    expect(fake.query).toHaveBeenCalledWith(RUNTIME_ROLE_CHECK_SQL, [["iam", "tenancy", "vistoria"], ["vistoria"]]);
  });

  it.each([
    ["erro do banco", async () => Promise.reject(new Error(`falha com ${API_SECRET}`))],
    ["nenhuma linha", async () => ({ rows: [], rowCount: 0 })],
    ["duas linhas", async () => ({ rows: [{ ...SAFE_ROW }, { ...SAFE_ROW }], rowCount: 2 })],
  ])("%s → verification_failed (nunca lança)", async (_label, answer) => {
    await expect(verifyRuntimeDatabaseRole(db(answer as () => Promise<QueryResult>))).resolves.toEqual({
      ok: false,
      reasons: ["verification_failed"],
    });
  });

  it("erro de recusa só com categorias", () => {
    const error = new RuntimeRoleRejectedError(["superuser", "object_owner"]);
    expect(error.message).toContain("superuser, object_owner");
    expect(error.code).toBe("DATABASE_ROLE_REJECTED");
  });
});

// ---------------------------------------------------------------------------
// Inicialização (prepareApi)
// ---------------------------------------------------------------------------

describe("prepareApi — verificação na inicialização, falha fechada", () => {
  const apps: FastifyInstance[] = [];
  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close().catch(() => undefined)));
  });

  function fakeDatabase(answer: () => Promise<QueryResult>) {
    const database: Database = {
      query: vi.fn(answer) as unknown as Database["query"],
      transaction: vi.fn(async () => {
        throw new Error("sem transações neste teste");
      }) as unknown as Database["transaction"],
      ping: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    return database;
  }

  function setup(database: Database | null) {
    const config: ApiConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: apiUrl(), DATABASE_TLS: "disable", API_LOG_LEVEL: "info" });
    const lines: string[] = [];
    const dependencies = {
      buildApp: async (options: { config: ApiConfig }) => {
        const app = await buildApp({ ...options, database, logDestination: { write: (chunk: string) => void lines.push(chunk) } });
        apps.push(app);
        return app;
      },
      verifyDatabaseRole: vi.fn(verifyRuntimeDatabaseRole),
    };
    const log = () => lines.join("");
    return { config, dependencies, log };
  }

  it("papel seguro: aplicação pronta (sem listen), verificação UMA vez, nunca por requisição", async () => {
    const database = fakeDatabase(async () => ({ rows: [{ ...SAFE_ROW }], rowCount: 1 }));
    const { config, dependencies, log } = setup(database);
    const app = await prepareApi(config, dependencies);
    expect(app.server.listening).toBe(false);
    expect(dependencies.verifyDatabaseRole).toHaveBeenCalledTimes(1);
    for (let index = 0; index < 3; index++) await app.inject({ method: "GET", url: "/health" });
    await app.inject({ method: "GET", url: "/health/ready" });
    expect(dependencies.verifyDatabaseRole).toHaveBeenCalledTimes(1);
    expect(database.query).toHaveBeenCalledTimes(1);
    expect(log()).toContain('"code":"DATABASE_ROLE_VERIFIED"');
    expect(database.close).not.toHaveBeenCalled();
  });

  it.each([
    ["SUPERUSER", { superuser: true }, ["superuser"]],
    ["BYPASSRLS", { bypass_rls: true }, ["bypass_rls"]],
    ["membro de papel administrativo", { admin_membership: true }, ["admin_membership"]],
    ["dono das tabelas protegidas", { object_owner: true }, ["object_owner"]],
    ["troca de papel na sessão", { same_identity: false }, ["role_switched"]],
    ["CREATE/TRUNCATE disponíveis", { admin_privileges: true }, ["admin_privileges"]],
  ])("%s → recusa, fecha a aplicação e o pool", async (_label, overrides, reasons) => {
    const database = fakeDatabase(async () => ({ rows: [{ ...SAFE_ROW, ...overrides }], rowCount: 1 }));
    const { config, dependencies } = setup(database);
    const error = await prepareApi(config, dependencies).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RuntimeRoleRejectedError);
    expect((error as RuntimeRoleRejectedError).reasons).toEqual(reasons);
    expect(database.close).toHaveBeenCalledTimes(1);
    expect(apps[0]!.server.listening).toBe(false);
  });

  it.each([
    ["banco fora do ar", async () => Promise.reject(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }))],
    ["resultado vazio", async () => ({ rows: [], rowCount: 0 })],
  ])("verificação inconclusiva (%s) → não inicia", async (_label, answer) => {
    const database = fakeDatabase(answer as () => Promise<QueryResult>);
    const { config, dependencies } = setup(database);
    await expect(prepareApi(config, dependencies)).rejects.toMatchObject({ reasons: ["verification_failed"] });
    expect(database.close).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["migrations aplicadas", async () => ({ rows: [{ emissions: true, emission_required: true }], rowCount: 1 }), null],
    ["tabela das emissões ausente", async () => ({ rows: [{ emissions: false, emission_required: false }], rowCount: 1 }), "migration_missing"],
    ["gatilho ausente ou desligado", async () => ({ rows: [{ emissions: true, emission_required: false }], rowCount: 1 }), "migration_missing"],
    ["resultado vazio", async () => ({ rows: [], rowCount: 0 }), "verification_failed"],
    ["formato inesperado", async () => ({ rows: [{ emissions: "t", emission_required: true }], rowCount: 1 }), "verification_failed"],
    ["banco cai na verificação", async () => Promise.reject(new Error(`falha com ${API_SECRET}`)), "verification_failed"],
  ])("migrations obrigatórias: %s", async (_label, answer, reason) => {
    const schemaAnswer = answer as unknown as () => Promise<QueryResult>;
    const database = fakeDatabase(async () => ({ rows: [{ ...SAFE_ROW }], rowCount: 1 }));
    database.query = vi.fn(async (text: string) => (text === REQUIRED_SCHEMA_SQL ? schemaAnswer() : { rows: [{ ...SAFE_ROW }], rowCount: 1 })) as never;
    const { config, dependencies, log } = setup(database);
    const outcome = await prepareApi(config, { ...dependencies, verifySchema: verifyRequiredSchema }).catch((caught: unknown) => caught);
    if (reason === null) {
      expect(outcome).not.toBeInstanceOf(Error);
      expect(database.close).not.toHaveBeenCalled();
      return;
    }
    expect(outcome).toBeInstanceOf(RequiredSchemaRejectedError);
    expect(outcome).toMatchObject({ reason });
    expect(database.close).toHaveBeenCalledTimes(1);
    expect(apps[0]!.server.listening).toBe(false);
    expect(log()).toContain('"code":"DATABASE_SCHEMA_REJECTED"');
    expect(log() + (outcome as Error).message).not.toContain(API_SECRET);
  });

  it("a API real verifica as migrations obrigatórias (dependências padrão)", () => {
    expect(readFileSync(path.join(ROOT, "server/src/startup.ts"), "utf8")).toMatch(/DEFAULT_DEPENDENCIES[^}]+verifySchema: verifyRequiredSchema/);
  });

  it("DATABASE_URL configurada mas sem banco na aplicação → não inicia (nada a provar)", async () => {
    const { config, dependencies } = setup(null);
    await expect(prepareApi(config, dependencies)).rejects.toMatchObject({ reasons: ["verification_failed"] });
    expect(dependencies.verifyDatabaseRole).not.toHaveBeenCalled();
  });

  it("sem DATABASE_URL (development/test sem banco) → sobe sem verificação, não há conexão a proteger", async () => {
    const lines: string[] = [];
    const config = loadConfig({ NODE_ENV: "test" });
    const verifyDatabaseRole = vi.fn(verifyRuntimeDatabaseRole);
    const app = await prepareApi(config, {
      buildApp: async (options) => {
        const built = await buildApp({ ...options, logDestination: { write: (chunk: string) => void lines.push(chunk) } });
        apps.push(built);
        return built;
      },
      verifyDatabaseRole,
    });
    expect(app.db).toBeNull();
    expect(verifyDatabaseRole).not.toHaveBeenCalled();
  });

  it("log da recusa: só código e categorias; nem URL, senha, usuário nem mensagem do driver", async () => {
    const database = fakeDatabase(async () => ({ rows: [{ ...SAFE_ROW, superuser: true, bypass_rls: true }], rowCount: 1 }));
    const { config, dependencies, log } = setup(database);
    const error = (await prepareApi(config, dependencies).catch((caught: unknown) => caught)) as Error;
    const output = log();
    const entry = output
      .split("\n")
      .filter((line) => line.includes('"code":"DATABASE_ROLE_REJECTED"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entry).toHaveLength(1);
    expect(entry[0]).toMatchObject({ code: "DATABASE_ROLE_REJECTED", reasons: ["superuser", "bypass_rls"] });
    for (const text of [output, error.message]) {
      expect(text).not.toContain(API_SECRET);
      expect(text).not.toContain(API_ROLE);
      expect(text).not.toMatch(/postgres(ql)?:\/\//);
    }
  });

  it("log de banco fora do ar: a mensagem original do driver (que pode ter dados) não aparece", async () => {
    const database = fakeDatabase(async () => Promise.reject(new Error(`password authentication failed for user "${API_ROLE}" ${API_SECRET}`)));
    const { config, dependencies, log } = setup(database);
    await expect(prepareApi(config, dependencies)).rejects.toBeInstanceOf(RuntimeRoleRejectedError);
    expect(log()).not.toContain(API_SECRET);
    expect(log()).not.toContain(API_ROLE);
  });
});
