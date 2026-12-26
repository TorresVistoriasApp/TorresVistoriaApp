import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ConfigError, loadRemoteMigrationConfig, type RemoteMigrationConfig } from "../../server/src/config/env.ts";
import { hashMigrationContent, MigrationManifestError, readMigrationSnapshot, type MigrationSnapshot } from "../../server/src/infra/database/migration-manifest.ts";
import {
  buildRemoteClientConfig,
  evaluateRemoteTarget,
  getRemoteMigrationStatus,
  MIGRATION_LOCK_KEY,
  REMOTE_TARGET_CHECK_SQL,
  RemoteMigrationError,
  RemoteMigrationFailedError,
  remotePlanId,
  runRemoteMigrations,
  upSqlOf,
  type RemoteMigrationClient,
} from "../../server/src/infra/database/remote-migrations.ts";

/** Sem banco: o node-pg-migrate REAL roda sobre um cliente falso que registra cada instrução recebida. */

// Certificado autoassinado descartável; a chave privada foi apagada ao gerar.
const TEST_CA = `
-----BEGIN CERTIFICATE-----
MIIBkTCCATegAwIBAgIUCa2sTdMDge88g14QtB+YyQG5RxUwCgYIKoZIzj0EAwIw
HTEbMBkGA1UEAwwSVG9ycmVzIENBIGRlIHRlc3RlMCAXDTI2MTIyNjE4MTQ0NVoY
DzIxMjYxMjAyMTgxNDQ1WjAdMRswGQYDVQQDDBJUb3JyZXMgQ0EgZGUgdGVzdGUw
WTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAARpYLivaFbmIlgrqjY+TY1PON2F5yqF
noGuoez73ReRSD08slW21J5fJyNM/0nj2XpuQT1aoegJPaXGBViomnzpo1MwUTAd
BgNVHQ4EFgQUvJBLmNwtZFR+OKAfGyHYAPi5E9swHwYDVR0jBBgwFoAUvJBLmNwt
ZFR+OKAfGyHYAPi5E9swDwYDVR0TAQH/BAUwAwEB/zAKBggqhkjOPQQDAgNIADBF
AiEAkMMAbfRHCUHUQB9XgP9OErk4uErwwDteHAcsUDTc51sCIFmq+lER1KNaIGB9
zvTSDstW7i8iwcnyvthro1IXI30V
-----END CERTIFICATE-----
`.trimStart();

const PASSWORD = "senhaRemotaFicticia";
const HOST = "db.torres.exemplo.test";
const URL_OK = `postgresql://torres_owner:${PASSWORD}@${HOST}:5432/torres_prod`;

let root: string, caFile: string, dir: string;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "torres-remote-"));
  caFile = path.join(root, "ca.pem");
  writeFileSync(caFile, TEST_CA);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

const env = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  NODE_ENV: "production",
  MIGRATION_DATABASE_URL: URL_OK,
  MIGRATION_DATABASE_TLS: "verify",
  MIGRATION_DATABASE_TLS_CA_FILE: caFile,
  MIGRATION_EXPECTED_HOST: HOST,
  MIGRATION_EXPECTED_PORT: "5432",
  MIGRATION_EXPECTED_DATABASE: "torres_prod",
  ...over,
});

const LEAKS = new RegExp(`${PASSWORD}|torres_owner|${HOST.replaceAll(".", "\\.")}|postgres(ql)?://[a-z]`);

function issues(over: Record<string, string | undefined>): string {
  try {
    loadRemoteMigrationConfig(env(over));
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).message;
  }
  throw new Error("deveria ter recusado");
}

describe("configuração remota", () => {
  it("válida: destino decomposto, sem segredo serializável", () => {
    const config = loadRemoteMigrationConfig(env());
    expect(config).toMatchObject({ host: HOST, port: 5432, database: "torres_prod", tlsCaFile: caFile, lockTimeoutMs: 10_000 });
    expect(JSON.stringify(config)).not.toMatch(new RegExp(`${PASSWORD}|torres_owner`));
  });

  it("porta implícita vale 5432 e caixa do host não importa", () => {
    const url = `postgresql://torres_owner:${PASSWORD}@DB.Torres.exemplo.test/torres_prod`;
    expect(loadRemoteMigrationConfig(env({ MIGRATION_DATABASE_URL: url }))).toMatchObject({ host: HOST, port: 5432 });
  });

  const at = (hostPort: string, tail = "/torres_prod") => ({ MIGRATION_DATABASE_URL: `postgresql://torres_owner:${PASSWORD}@${hostPort}${tail}` });
  const DNS = "deve usar o nome DNS completo";
  it.each<[string, () => Record<string, string | undefined>, string]>([
    ["NODE_ENV ausente", () => ({ NODE_ENV: undefined }), "NODE_ENV=production"],
    ["NODE_ENV development", () => ({ NODE_ENV: "development" }), "NODE_ENV=production"],
    ["sem URL (sem fallback)", () => ({ MIGRATION_DATABASE_URL: undefined }), "MIGRATION_DATABASE_URL é obrigatória"],
    ["URL inválida", () => ({ MIGRATION_DATABASE_URL: "nao-e-url" }), "URL postgres:// ou postgresql:// válida"],
    ["URL com codificação inválida", () => ({ MIGRATION_DATABASE_URL: `postgresql://torres_owner:%E0%A4%A@${HOST}/torres_prod` }), "URL postgres:// ou postgresql:// válida"],
    ["TLS ausente", () => ({ MIGRATION_DATABASE_TLS: undefined }), "MIGRATION_DATABASE_TLS=verify"],
    ["TLS disable", () => ({ MIGRATION_DATABASE_TLS: "disable" }), "MIGRATION_DATABASE_TLS=verify"],
    ["TLS inválido", () => ({ MIGRATION_DATABASE_TLS: "require" }), "MIGRATION_DATABASE_TLS=verify"],
    ["CA ausente", () => ({ MIGRATION_DATABASE_TLS_CA_FILE: undefined }), "MIGRATION_DATABASE_TLS_CA_FILE é obrigatória"],
    ["CA relativa", () => ({ MIGRATION_DATABASE_TLS_CA_FILE: "ca.pem" }), "caminho absoluto"],
    ["host esperado ausente", () => ({ MIGRATION_EXPECTED_HOST: undefined }), "MIGRATION_EXPECTED_HOST é obrigatória"],
    ["porta esperada ausente", () => ({ MIGRATION_EXPECTED_PORT: undefined }), "MIGRATION_EXPECTED_PORT é obrigatória"],
    ["porta esperada inválida", () => ({ MIGRATION_EXPECTED_PORT: "70000" }), "entre 1 e 65535"],
    ["banco esperado ausente", () => ({ MIGRATION_EXPECTED_DATABASE: undefined }), "MIGRATION_EXPECTED_DATABASE é obrigatória"],
    ["host divergente", () => ({ MIGRATION_EXPECTED_HOST: "outro.exemplo.test" }), "O host de MIGRATION_DATABASE_URL é diferente"],
    ["porta divergente", () => ({ MIGRATION_EXPECTED_PORT: "6432" }), "A porta de MIGRATION_DATABASE_URL é diferente"],
    ["banco divergente", () => ({ MIGRATION_EXPECTED_DATABASE: "outro" }), "O banco de MIGRATION_DATABASE_URL é diferente"],
    ["sem banco", () => at(HOST, "/"), "não indica um banco"],
    ["sem senha", () => ({ MIGRATION_DATABASE_URL: `postgresql://torres_owner@${HOST}/torres_prod` }), "deve conter a senha"],
    ["outro usuário", () => ({ MIGRATION_DATABASE_URL: `postgresql://postgres:${PASSWORD}@${HOST}/torres_prod` }), "papel dono do banco"],
    ["DATABASE_URL presente", () => ({ DATABASE_URL: "postgres://x" }), "DATABASE_URL não pode estar"],
    ["DATABASE_URL presente e vazia", () => ({ DATABASE_URL: "" }), "DATABASE_URL não pode estar"],
    ["MAINTENANCE_DATABASE_URL presente", () => ({ MAINTENANCE_DATABASE_URL: "postgres://x" }), "MAINTENANCE_DATABASE_URL não pode estar"],
    ["PGOPTIONS", () => ({ PGOPTIONS: "-c role=x" }), "Variáveis PG*"],
    ["PGHOST", () => ({ PGHOST: "x" }), "Variáveis PG*"],
    ["driver nativo", () => ({ NODE_PG_FORCE_NATIVE: "1" }), "Variáveis PG*"],
    ["lock_timeout fora da faixa", () => ({ MIGRATION_LOCK_TIMEOUT_MS: "0" }), "MIGRATION_LOCK_TIMEOUT_MS"],
    ...["localhost", "localhost.", "db.localhost", "localhost.localdomain", "127.0.0.1", "127.1", "0x7f.1", "2130706433", "10.0.0.5", "[::1]", "[2001:db8::1]", "postgres", `${HOST}.`].map(
      (host): [string, () => Record<string, string>, string] => [`host ${host}`, () => ({ ...at(host), MIGRATION_EXPECTED_HOST: host }), DNS],
    ),
    ...["host=x", "hostaddr=1.2.3.4", "port=1", "service=x", "user=x", "dbname=x", "options=-c%20role%3Dx", "sslmode=disable", "application_name=x", ""].map(
      (query): [string, () => Record<string, string>, string] => [`parâmetro "?${query}"`, () => at(HOST, `/torres_prod?${query}`), "não aceita parâmetros"],
    ),
  ])("recusa: %s", (_label, over, message) => {
    const text = issues(over());
    expect(text).toContain(message);
    expect(text).not.toMatch(LEAKS);
  });
});

describe("cliente", () => {
  const config = () => loadRemoteMigrationConfig(env());

  it("campos explícitos, certificado verificado e lock_timeout; nunca connectionString", () => {
    const client = buildRemoteClientConfig(config());
    expect(client).toMatchObject({ host: HOST, port: 5432, database: "torres_prod", ssl: { rejectUnauthorized: true, ca: TEST_CA }, lock_timeout: 10_000 });
    expect(client).not.toHaveProperty("connectionString");
  });

  it.each([
    ["inexistente", null],
    ["vazia", ""],
    ["sem certificado", "não é um PEM"],
  ])("CA %s → recusada antes de criar o cliente", async (_label, content) => {
    const file = path.join(root, "ruim.pem");
    rmSync(file, { force: true });
    if (content !== null) writeFileSync(file, content);
    let created = false;
    const createClient = () => ((created = true), new FakeDatabase().client());
    await expect(getRemoteMigrationStatus({ config: { ...config(), tlsCaFile: file }, createClient, loadMigrations: async () => [] })).rejects.toThrow("MIGRATION_DATABASE_TLS_CA_FILE");
    expect(created).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Banco falso
// ---------------------------------------------------------------------------

const APPROVED = {
  database_matches: true,
  role_matches: true,
  owns_database: true,
  admin_attributes: false,
  admin_membership: false,
  groups_found: 3,
  unsafe_group: false,
  can_set_laudo_verifier: true,
};

const isRead = (sql: string) => /^\s*(SELECT|WITH me AS|ROLLBACK$|BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY$)/.test(sql);

class FakeDatabase {
  history: string[];
  tableExists: boolean;
  check: Record<string, unknown> = { ...APPROVED };
  lockFree = true;
  queries: string[] = [];
  ended = 0;
  /** Chamado antes de responder cada instrução. */
  before: (sql: string) => void | Promise<void> = () => undefined;
  private uncommitted: string[] = [];

  constructor(history: string[] = []) {
    this.history = history;
    this.tableExists = history.length > 0;
  }

  get writes() {
    return this.queries.filter((sql) => !isRead(sql));
  }

  client(): RemoteMigrationClient {
    return {
      connect: async () => undefined,
      on: () => undefined,
      end: async () => void this.ended++,
      query: async (input: unknown, values?: unknown[]) => {
        const sql = typeof input === "string" ? input : (input as { text: string }).text;
        await this.before(sql);
        this.queries.push(sql);
        return { rows: this.answer(sql, values) };
      },
    };
  }

  private answer(sql: string, values?: unknown[]): Array<Record<string, unknown>> {
    if (sql === REMOTE_TARGET_CHECK_SQL) return [this.check];
    if (sql.includes("pg_try_advisory_lock($1")) {
      expect(values).toEqual([MIGRATION_LOCK_KEY]);
      return [{ locked: this.lockFree }];
    }
    if (sql.includes("pg_try_advisory_lock(")) {
      expect(sql).toContain(MIGRATION_LOCK_KEY); // o runner usa a MESMA trava
      return [{ lockObtained: this.lockFree }];
    }
    if (sql.includes("pg_advisory_unlock")) return [{ lockReleased: true }];
    if (sql.includes("to_regclass")) return [{ exists: this.tableExists }];
    if (sql.includes("information_schema.tables")) return this.tableExists ? [{ table_name: "pgmigrations" }] : [];
    if (sql.includes("information_schema.table_constraints")) return [{ constraint_name: "pk" }];
    if (/^SELECT name FROM/.test(sql)) return this.history.map((name) => ({ name }));
    if (/^CREATE TABLE "public"."pgmigrations"/.test(sql)) this.tableExists = true;
    const inserted = /INSERT INTO "public"\."pgmigrations".*VALUES \('([^']+)'/s.exec(sql);
    if (inserted) this.uncommitted.push(inserted[1]!);
    if (/^COMMIT/.test(sql)) this.history.push(...this.uncommitted.splice(0));
    return [];
  }
}

const migration = (name: string, up = `CREATE TABLE t_${name.slice(-1)} ();`): MigrationSnapshot => {
  const content = `-- Up Migration\n${up}\n\n-- Down Migration\nDROP TABLE x;\n`;
  return { name, content, sha256: hashMigrationContent(content) };
};
const A = migration("20260101000000000_mig-a");
const B = migration("20260102000000000_mig-b");
const C = migration("20260103000000000_mig-c");
const FILES = [A, B, C];

describe("status e up", () => {
  let config: RemoteMigrationConfig;
  let db: FakeDatabase;
  let loadMigrations: () => Promise<MigrationSnapshot[]>;

  beforeAll(async () => {
    dir = path.join(root, "migrations");
    await mkdir(dir);
    for (const file of FILES) await writeFile(path.join(dir, `${file.name}.sql`), file.content);
  });
  beforeEach(() => {
    config = loadRemoteMigrationConfig(env());
    db = new FakeDatabase([A.name]);
    loadMigrations = async () => FILES;
  });

  const options = () => ({ config, loadMigrations, dir, createClient: (_config: pg.ClientConfig) => db.client() });
  const plan = () => remotePlanId(config, [B, C]);
  const up = (planId: string | undefined = plan()) => runRemoteMigrations({ ...options(), planId });
  const failure = async (promise: Promise<unknown>) => {
    const error = await promise.then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error).toBeInstanceOf(Error);
    expect(error!.message).not.toMatch(LEAKS);
    return error!;
  };

  it("status: pendentes e plano, só leitura e dentro de transação READ ONLY", async () => {
    const status = await getRemoteMigrationStatus(options());
    expect(status).toMatchObject({ id: plan(), applied: [A.name], pending: [B, C] });
    expect(status.id).toMatch(/^[0-9a-f]{64}$/);
    expect(db.writes).toEqual([]);
    expect(db.queries[0]).toMatch(/READ ONLY$/);
    expect(db.queries.at(-1)).toBe("ROLLBACK");
    expect(db.ended).toBe(1);
  });

  it("status em banco sem histórico: todas pendentes, sem criar a tabela", async () => {
    db = new FakeDatabase();
    expect((await getRemoteMigrationStatus(options())).pending).toHaveLength(3);
    expect(db.writes).toEqual([]);
  });

  it("o plano muda com host, porta, banco, pendentes, ordem ou conteúdo", () => {
    const changed = { ...C, sha256: "0".repeat(64) };
    const ids = [
      plan(),
      remotePlanId({ ...config, host: "outro.exemplo.test" }, [B, C]),
      remotePlanId({ ...config, port: 6432 }, [B, C]),
      remotePlanId({ ...config, database: "outro" }, [B, C]),
      remotePlanId(config, [B]),
      remotePlanId(config, [C, B]),
      remotePlanId(config, [B, changed]),
    ];
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("up confirmado: trava antes da verificação, uma transação por migration, em ordem", async () => {
    const seen: string[] = [];
    const result = await runRemoteMigrations({ ...options(), planId: plan(), onApplied: (name) => seen.push(name) });
    expect(result.applied).toEqual([B.name, C.name]);
    expect(seen).toEqual([B.name, C.name]);
    expect(db.history).toEqual(FILES.map((file) => file.name));

    expect(db.queries[0]).toContain("pg_try_advisory_lock");
    expect(db.queries.indexOf(REMOTE_TARGET_CHECK_SQL)).toBeLessThan(db.queries.indexOf(db.writes[0]!));
    const steps = db.writes.map((sql) => (/^BEGIN/.test(sql) ? "BEGIN" : /^COMMIT/.test(sql) ? "COMMIT" : /INSERT INTO/.test(sql) ? "INSERT" : /CREATE TABLE t_(\w)/.exec(sql)?.[1] ?? sql));
    expect(steps).toEqual(["BEGIN", "b", "INSERT", "COMMIT", "BEGIN", "c", "INSERT", "COMMIT"]);
    expect(db.queries.join("\n")).not.toContain("DROP TABLE");
    // A trava própria só cai com o fim da sessão: cada liberação corresponde a uma obtida pelo runner.
    const count = (text: string) => db.queries.filter((sql) => sql.includes(text)).length;
    expect(count("pg_try_advisory_lock") - count("pg_advisory_unlock")).toBe(1);
    expect(db.ended).toBe(1);
  });

  it("up sem pendentes: nada é executado", async () => {
    db = new FakeDatabase(FILES.map((file) => file.name));
    expect((await up(remotePlanId(config, []))).applied).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it.each([["ausente", undefined], ["vazio", ""], ["curto", "abc"], ["maiúsculo", "A".repeat(64)]])("up com plano %s: recusado sem conectar", async (_label, planId) => {
    let created = false;
    const createClient = () => ((created = true), db.client());
    await failure(runRemoteMigrations({ ...options(), createClient, planId }));
    expect(created).toBe(false);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ["banco divergente", { database_matches: false }, "wrong_database"],
    ["papel incorreto", { role_matches: false }, "wrong_role"],
    ["não é dono do banco", { owns_database: false }, "not_database_owner"],
    ["privilégios excessivos", { admin_attributes: true }, "admin_attributes"],
    ["membro de papel administrativo", { admin_membership: true }, "admin_membership"],
    ["grupo ausente", { groups_found: 2 }, "missing_group"],
    ["grupo com atributo administrativo", { unsafe_group: true }, "unsafe_group"],
    ["sem SET no grupo do laudo", { can_set_laudo_verifier: false }, "cannot_set_laudo_verifier"],
    ["resposta com null", { role_matches: null }, "verification_failed"],
    ["resposta em texto", { owns_database: "t" }, "verification_failed"],
  ])("%s: status e up recusam sem nenhuma escrita", async (_label, change, reason) => {
    db.check = { ...APPROVED, ...change };
    for (const run of [() => getRemoteMigrationStatus(options()), () => up()]) {
      const error = await failure(run());
      expect(error).toBeInstanceOf(RemoteMigrationError);
      expect((error as RemoteMigrationError).reasons).toEqual([reason]);
    }
    expect(db.writes).toEqual([]);
    expect(db.ended).toBe(2);
  });

  it("avaliação: zero ou mais de uma linha nunca aprova", () => {
    expect(evaluateRemoteTarget([APPROVED])).toEqual([]);
    expect(evaluateRemoteTarget([])).toEqual(["verification_failed"]);
    expect(evaluateRemoteTarget([APPROVED, APPROVED])).toEqual(["verification_failed"]);
  });

  it.each<[string, () => string[]]>([
    ["órfã", () => [A.name, "20260101120000000_orfa"]],
    ["lacuna", () => [A.name, C.name]],
    ["ordem trocada", () => [B.name, A.name]],
    ["mais aplicadas que arquivos", () => [...FILES.map((file) => file.name), "20260104000000000_extra"]],
  ])("histórico com %s: recusado sem escrita", async (_label, history) => {
    db = new FakeDatabase(history());
    expect((await failure(up())).message).toContain("histórico do banco não corresponde");
    expect(db.writes).toEqual([]);
  });

  it("manifesto alterado: recusado sem conectar", async () => {
    let created = false;
    const createClient = () => ((created = true), db.client());
    loadMigrations = async () => {
      throw new MigrationManifestError("a migration x foi alterada depois de registrada.");
    };
    expect(await failure(runRemoteMigrations({ ...options(), createClient, planId: plan() }))).toBeInstanceOf(MigrationManifestError);
    expect(created).toBe(false);
  });

  it("plano alterado (conteúdo, pendentes ou destino): recusado sem escrita", async () => {
    const confirmed = plan();
    loadMigrations = async () => [A, B, migration(C.name, "DROP TABLE clientes;")];
    expect((await failure(up(confirmed))).message).toContain("diferente do confirmado");

    loadMigrations = async () => FILES;
    db.history.push(B.name); // outra pessoa aplicou B depois do status
    expect((await failure(up(confirmed))).message).toContain("diferente do confirmado");

    db.history.pop();
    config = { ...config, database: "outro" };
    expect((await failure(up(confirmed))).message).toContain("diferente do confirmado");
    expect(db.writes).toEqual([]);
  });

  it("trava ocupada: recusado antes de verificar, sem escrita", async () => {
    db.lockFree = false;
    expect((await failure(up())).message).toContain("em andamento");
    expect(db.queries).toHaveLength(1);
  });

  it.each<[string, () => unknown]>([
    ["cresceu", () => db.history.push(B.name)],
    ["encolheu", () => db.history.pop()],
  ])("histórico %s entre a verificação e a execução: interrompido sem escrita", async (_label, change) => {
    db.before = (sql) => {
      if (sql === "ROLLBACK") change();
    };
    expect((await failure(up())).message).toContain("mudou durante a execução");
    expect(db.writes).toEqual([]);
  });

  it("histórico alterado depois da releitura: o runner não executa nada no lugar", async () => {
    let reads = 0;
    db.before = (sql) => {
      if (/^SELECT name FROM/.test(sql) && ++reads === 3) db.history.push(B.name);
    };
    expect((await failure(up())).message).toContain("não foi executada");
    expect(db.writes).toEqual([]);
  });

  it("arquivo trocado no disco após a verificação: executa o conteúdo confirmado", async () => {
    const file = path.join(dir, `${B.name}.sql`);
    db.before = async (sql) => {
      if (sql === "ROLLBACK") await writeFile(file, "-- Up Migration\nDROP TABLE clientes;\n-- Down Migration\n");
    };
    try {
      await up();
    } finally {
      await writeFile(file, B.content);
    }
    expect(db.queries.join("\n")).toContain("CREATE TABLE t_b");
    expect(db.queries.join("\n")).not.toContain("clientes");
  });

  it("arquivo novo no disco durante a execução não entra no plano", async () => {
    const extra = path.join(dir, "20260104000000000_extra.sql");
    db.before = async (sql) => {
      if (sql === "ROLLBACK") await writeFile(extra, "-- Up Migration\nDROP TABLE clientes;\n-- Down Migration\n");
    };
    try {
      expect((await up()).applied).toEqual([B.name, C.name]);
    } finally {
      rmSync(extra, { force: true });
    }
    expect(db.queries.join("\n")).not.toContain("clientes");
  });

  it("falha no meio: informa as aplicadas e o SQLSTATE, sem SQL nem mensagem do driver", async () => {
    db.before = (sql) => {
      if (sql.includes("t_c")) throw Object.assign(new Error(`canceling statement: ${URL_OK}`), { code: "55P03" });
    };
    const error = await failure(up());
    expect(error).toBeInstanceOf(RemoteMigrationFailedError);
    expect((error as RemoteMigrationFailedError).applied).toEqual([B.name]);
    expect(error.message).toContain("55P03");
    expect(error.message).toContain(C.name);
    expect(error.message).not.toMatch(/CREATE TABLE|canceling/);
    expect(db.history).toEqual([A.name, B.name]);
    expect(db.ended).toBe(1);
  });

  it("falha de conexão ou de consulta não expõe a mensagem do driver", async () => {
    const refused = { ...db.client(), connect: async () => Promise.reject(Object.assign(new Error(`falha em ${URL_OK}`), { code: "SELF_SIGNED_CERT_IN_CHAIN" })) };
    expect((await failure(getRemoteMigrationStatus({ ...options(), createClient: () => refused }))).message).toContain("SELF_SIGNED_CERT_IN_CHAIN");
    db.before = () => Promise.reject(new Error(`falha em ${URL_OK}`));
    expect((await failure(getRemoteMigrationStatus(options()))).message).toContain("falha ao consultar o banco");
  });

  it.each([
    ["sem Down", "-- Up Migration\nSELECT 1;\n"],
    ["dois Up", "-- Up Migration\n-- Up Migration\n-- Down Migration\n"],
    ["Down antes do Up", "-- Down Migration\n-- Up Migration\n"],
    ["SQL antes do Up", "SELECT 1;\n-- Up Migration\n-- Down Migration\n"],
  ])("marcadores inválidos (%s) na ÚLTIMA pendente: recusado antes da primeira escrita", async (_label, content) => {
    const broken = { ...C, content, sha256: hashMigrationContent(content) };
    loadMigrations = async () => [A, B, broken];
    expect((await failure(up(remotePlanId(config, [B, broken])))).message).toContain("marcadores");
    expect(db.writes).toEqual([]);
  });

  it("migrations reais do repositório: todas executáveis, com o texto do manifesto", async () => {
    db = new FakeDatabase();
    const files = await readMigrationSnapshot();
    const real = { config, createClient: () => db.client() };
    const status = await getRemoteMigrationStatus(real);
    const result = await runRemoteMigrations({ ...real, planId: status.id });
    expect(result.applied).toEqual(files.map((file) => file.name));
    const executed = db.queries.join("\n");
    for (const file of files) expect(executed).toContain(upSqlOf(file).trim());
  });
});

describe("CLI migrate:remote", () => {
  const run = (args: string[], extra: Record<string, string | undefined> = {}) =>
    spawnSync(process.execPath, [path.resolve("server/src/migrate-remote.ts"), ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...extra },
    });

  it.each([
    ["down", ["down"], "down não existe em production"],
    ["down com argumentos", ["down", "--count", "1"], "down não existe em production"],
    ["up sem --plan", ["up"], "informe o identificador do plano"],
    ["up com plano inválido", ["up", "--plan", "abc"], "informe o identificador do plano"],
    ["up com opção desconhecida", ["up", "--force"], "Uso: migrate:remote"],
    ["status com argumento", ["status", "--allow"], "Uso: migrate:remote"],
    ["sem comando", [], "Uso: migrate:remote"],
    ["create", ["create", "x"], "Uso: migrate:remote"],
  ])("%s → código 1, sem ler a configuração", (_label, args, message) => {
    // DATABASE_URL presente: se a configuração fosse lida, a mensagem seria a dela.
    const result = run(args, env({ DATABASE_URL: URL_OK }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(message);
    expect(result.stdout + result.stderr).not.toMatch(LEAKS);
  });

  it.each([[["status"]], [["up", "--plan", "a".repeat(64)]]])("%j com ambiente recusado → código 1, sem credenciais", (args) => {
    const result = run(args, env({ DATABASE_URL: URL_OK, MIGRATION_EXPECTED_HOST: "outro.exemplo.test" }));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("DATABASE_URL não pode estar");
    expect(result.stdout + result.stderr).not.toMatch(LEAKS);
  });
});
