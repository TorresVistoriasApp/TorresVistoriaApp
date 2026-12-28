import { spawnSync } from "node:child_process";
import type fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfigError, describeConfig, loadAuthCleanupConfig, loadConfig, loadFileBackupConfig, loadRecoveryConfig, loadMigrationConfig, loadPhotoMaintenanceConfig, loadRemoteAdminConfig, loadRemoteMigrationConfig } from "../../server/src/config/env.ts";
import { PROCESS_SECRETS, resolveSecrets, SECRET_FILE_MAX_BYTES, SECRET_NAMES, type SecretName } from "../../server/src/config/secrets.ts";
import { assertDevSeedTarget } from "../../server/scripts/seed-dev-account-core.ts";
import { fakeMfaKey } from "./support/mfa-keys.ts";
import { PRODUCTION_MFA, PRODUCTION_R2 } from "./support/production-env.ts";

/** Segredos por variável ou por arquivo (`*_FILE`), só com arquivos temporários e valores fictícios. */

const denied = vi.hoisted(() => ({ file: "" }));
// Permissão negada não é reproduzível com chmod no Windows: simula o erro real do sistema (que cita o caminho).
vi.mock("node:fs", async (original) => {
  const real = await original<typeof fs>();
  const openSync: typeof real.openSync = (file, ...rest) => {
    if (file === denied.file) throw Object.assign(new Error(`EACCES: permission denied, open '${String(file)}'`), { code: "EACCES" });
    return real.openSync(file, ...rest);
  };
  return { ...real, default: { ...real, openSync }, openSync };
});

const url = (user: string) => `postgresql://${user}:senha-ficticia-de-${user}@db.exemplo.test:5432/torres_exemplo`;
const VALUES: Record<SecretName, string> = {
  DATABASE_URL: url("torres_app"),
  MAINTENANCE_DATABASE_URL: url("torres_photo_maintenance"),
  MIGRATION_DATABASE_URL: url("torres_owner"),
  AUTH_CLEANUP_DATABASE_URL: url("torres_auth_cleanup"),
  R2_ACCESS_KEY_ID: PRODUCTION_R2.R2_ACCESS_KEY_ID,
  R2_SECRET_ACCESS_KEY: PRODUCTION_R2.R2_SECRET_ACCESS_KEY,
  AUTH_RATE_LIMIT_HMAC_KEY: fakeMfaKey(103).toString("base64url"),
  MFA_ENCRYPTION_KEYS: PRODUCTION_MFA.MFA_ENCRYPTION_KEYS,
  MFA_RECOVERY_HMAC_KEYS: PRODUCTION_MFA.MFA_RECOVERY_HMAC_KEYS,
  FILE_BACKUP_ACCESS_KEY_ID: "fedcba9876543210fedcba9876543210",
  FILE_BACKUP_SECRET_ACCESS_KEY: "senha-ficticia-do-destino-do-backup-0123456789",
  FILE_BACKUP_KEYS: `1:${fakeMfaKey(104).toString("base64url")}`,
};

type Env = Record<string, string | undefined>;
const BACKUP_PUBLIC = { FILE_BACKUP_ENDPOINT: "https://s3.exemplo.test", FILE_BACKUP_BUCKET: "torres-copia", FILE_BACKUP_REGION: "eu-central-1", FILE_BACKUP_KEY_VERSION: "1" };
const R2_PUBLIC = { R2_ENDPOINT: PRODUCTION_R2.R2_ENDPOINT, R2_BUCKET: PRODUCTION_R2.R2_BUCKET };

let root: string;
let counter = 0;
beforeAll(() => {
  root = mkdtempSync(path.join(tmpdir(), "torres-segredos-"));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));
beforeEach(() => {
  denied.file = "";
});

const secretFile = (content: string | Uint8Array) => {
  const file = path.join(root, `caminho-sigiloso-${++counter}`);
  writeFileSync(file, content);
  return file;
};
const direct = (names: readonly SecretName[]): Env => Object.fromEntries(names.map((name) => [name, VALUES[name]]));
const byFile = (names: readonly SecretName[]): Env => Object.fromEntries(names.map((name) => [`${name}_FILE`, secretFile(`${VALUES[name]}\n`)]));

/** Cada processo em production: variáveis comuns e carregador. */
const PROCESSES = {
  api: {
    plain: {
      NODE_ENV: "production",
      DATABASE_TLS: "verify",
      AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
      MFA_ENCRYPTION_KEY_VERSION: "1",
      MFA_RECOVERY_HMAC_KEY_VERSION: "1",
      ...R2_PUBLIC,
    },
    load: (env: Env): unknown => loadConfig(env),
  },
  maintenance: { plain: { NODE_ENV: "production", MAINTENANCE_DATABASE_TLS: "verify", ...R2_PUBLIC }, load: (env: Env): unknown => loadPhotoMaintenanceConfig(env) },
  migrations: {
    plain: {
      NODE_ENV: "production",
      MIGRATION_DATABASE_TLS: "verify",
      MIGRATION_DATABASE_TLS_CA_FILE: path.resolve("/ca-ficticia.pem"),
      MIGRATION_EXPECTED_HOST: "db.exemplo.test",
      MIGRATION_EXPECTED_PORT: "5432",
      MIGRATION_EXPECTED_DATABASE: "torres_exemplo",
    },
    load: (env: Env): unknown => loadRemoteMigrationConfig(env),
  },
  adminRemote: {
    plain: {
      NODE_ENV: "production",
      MIGRATION_DATABASE_TLS: "verify",
      MIGRATION_DATABASE_TLS_CA_FILE: path.resolve("/ca-ficticia.pem"),
      MIGRATION_EXPECTED_HOST: "db.exemplo.test",
      MIGRATION_EXPECTED_PORT: "5432",
      MIGRATION_EXPECTED_DATABASE: "torres_exemplo",
      MFA_ENCRYPTION_KEY_VERSION: "1",
    },
    load: (env: Env): unknown => loadRemoteAdminConfig(env),
  },
  authCleanup: { plain: { NODE_ENV: "production", AUTH_CLEANUP_DATABASE_TLS: "verify" }, load: (env: Env): unknown => loadAuthCleanupConfig(env) },
  fileBackup: { plain: { NODE_ENV: "production", ...R2_PUBLIC, ...BACKUP_PUBLIC }, load: (env: Env): unknown => loadFileBackupConfig(env) },
  recovery: {
    plain: {
      NODE_ENV: "production",
      MIGRATION_DATABASE_TLS: "verify",
      MIGRATION_DATABASE_TLS_CA_FILE: path.resolve("/ca-ficticia.pem"),
      MIGRATION_EXPECTED_HOST: "db.exemplo.test",
      MIGRATION_EXPECTED_PORT: "5432",
      MIGRATION_EXPECTED_DATABASE: "torres_exemplo",
      ...R2_PUBLIC,
      ...BACKUP_PUBLIC,
    },
    load: (env: Env): unknown => loadRecoveryConfig(env),
  },
} as const;
const PROCESS_NAMES = ["api", "maintenance", "migrations", "adminRemote", "authCleanup", "fileBackup", "recovery"] as const;

function issuesOf(load: () => unknown): string {
  try {
    load();
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    const { message } = error as ConfigError;
    // Nenhuma recusa mostra conteúdo nem caminho.
    for (const value of Object.values(VALUES)) expect(message).not.toContain(value);
    expect(message).not.toMatch(/senha-ficticia|caminho-sigiloso|torres-segredos|EACCES|ENOENT/);
    return message;
  }
  throw new Error("deveria ter recusado");
}

/** Valores revelados, para comparar as duas origens. */
const reveal = (config: unknown): string =>
  JSON.stringify(config, function (this: Record<string, unknown>, key: string, value: unknown) {
    const raw = key === "" ? value : this[key];
    if (raw instanceof Map) return [...raw];
    return typeof raw === "object" && raw !== null && "reveal" in raw ? String((raw as { reveal(): unknown }).reveal()) : value;
  });

describe.each(PROCESS_NAMES)("processo %s em production", (name) => {
  const { plain, load } = PROCESSES[name];
  const own: readonly SecretName[] = PROCESS_SECRETS[name];
  const foreign = SECRET_NAMES.filter((secret) => !own.includes(secret));

  it("todos os segredos por arquivo equivalem aos mesmos segredos por variável", () => {
    const fromFiles = load({ ...plain, ...byFile(own) });
    expect(reveal(fromFiles)).toBe(reveal(load({ ...plain, ...direct(own) })));
    expect(reveal(fromFiles)).toContain("senha-ficticia"); // a comparação acima é mesmo dos valores
    for (const secret of own) expect(JSON.stringify(fromFiles)).not.toContain(VALUES[secret]);
  });

  it.each(own)("%s: variável e _FILE juntas → recusadas, mesmo com valores iguais", (secret) => {
    expect(issuesOf(() => load({ ...plain, ...direct(own), ...byFile([secret]) }))).toContain(`${secret} e ${secret}_FILE não podem ser definidas juntas`);
  });

  it.each(own)("%s: ausente → recusado", (secret) => {
    expect(issuesOf(() => load({ ...plain, ...direct(own.filter((other) => other !== secret)) }))).toContain(secret);
  });

  it.each(own)("%s_FILE: arquivo recusado interrompe, sem alternativa", (secret) => {
    const others = direct(own.filter((other) => other !== secret));
    expect(issuesOf(() => load({ ...plain, ...others, [`${secret}_FILE`]: path.join(root, "caminho-sigiloso-ausente") }))).toContain(`O arquivo de ${secret}_FILE não existe.`);
  });

  it.each(foreign)("%s de outro processo → recusado, por variável ou arquivo (sem ler o arquivo)", (secret) => {
    const env = { ...plain, ...direct(own) };
    expect(issuesOf(() => load({ ...env, [secret]: VALUES[secret] }))).toContain(`${secret} não pode estar no ambiente`);
    const text = issuesOf(() => load({ ...env, [`${secret}_FILE`]: path.join(root, "caminho-sigiloso-ausente") }));
    expect(text).toContain(`${secret}_FILE não pode estar no ambiente`);
    expect(text).not.toContain("não existe");
  });
});

describe("regras do arquivo", () => {
  const load = (file: string) => loadConfig({ NODE_ENV: "test", AUTH_RATE_LIMIT_HMAC_KEY_FILE: file });
  const VAR = "AUTH_RATE_LIMIT_HMAC_KEY_FILE";

  it.each<[string, () => string, string]>([
    ["caminho relativo", () => "caminho-sigiloso-relativo", `${VAR} deve ser um caminho absoluto`],
    ["caminho relativo com ./", () => "./caminho-sigiloso-relativo", `${VAR} deve ser um caminho absoluto`],
    ["variável vazia", () => "", `${VAR} está vazia`],
    ["variável em branco", () => "  ", `${VAR} está vazia`],
    ["ausente", () => path.join(root, "caminho-sigiloso-ausente"), `O arquivo de ${VAR} não existe`],
    ["vazio", () => secretFile(""), `O arquivo de ${VAR} está vazio`],
    ["só quebras de linha", () => secretFile("\r\n\n"), `O arquivo de ${VAR} está vazio`],
    ["só espaços", () => secretFile("   \n"), `O arquivo de ${VAR} está vazio`],
    ["não é UTF-8", () => secretFile(new Uint8Array([0x61, 0xff, 0xfe])), `O arquivo de ${VAR} não é texto UTF-8`],
    ["acima do limite", () => secretFile("a".repeat(SECRET_FILE_MAX_BYTES + 1)), `O arquivo de ${VAR} passa do limite`],
    [
      "diretório",
      () => {
        const dir = path.join(root, `caminho-sigiloso-dir-${++counter}`);
        mkdirSync(dir);
        return dir;
      },
      `O caminho de ${VAR} não é um arquivo comum`,
    ],
    ["sem permissão de leitura", () => (denied.file = secretFile(VALUES.AUTH_RATE_LIMIT_HMAC_KEY)), `O arquivo de ${VAR} não pôde ser lido`],
  ])("%s → recusado, sem conteúdo nem caminho", (_label, file, message) => {
    expect(issuesOf(() => load(file()))).toContain(message);
  });

  const read = (content: string) => resolveSecrets({ DATABASE_URL_FILE: secretFile(content) }, "api", "shared").values.DATABASE_URL;

  it("remove só UMA quebra de linha final; o resto é preservado", () => {
    expect(read("valor")).toBe("valor");
    expect(read("valor\n")).toBe("valor");
    expect(read("valor\r\n")).toBe("valor");
    expect(read("valor\n\n")).toBe("valor\n");
    expect(read(" va\nlor \t\n")).toBe(" va\nlor \t");
    expect(read("\nvalor")).toBe("\nvalor");
    expect(read("valor\r")).toBe("valor\r");
    expect(read("\uFEFFvalor")).toBe("\uFEFFvalor");
  });

  it("exatamente no limite é aceito", () => {
    expect(read("a".repeat(SECRET_FILE_MAX_BYTES))).toHaveLength(SECRET_FILE_MAX_BYTES);
  });

  it("variável original vazia equivale a não definida: vale o arquivo", () => {
    expect(loadConfig({ NODE_ENV: "test", DATABASE_URL: "", ...byFile(["DATABASE_URL"]) }).database!.url.reveal()).toBe(VALUES.DATABASE_URL);
  });

  it("o conteúdo do arquivo passa pela mesma validação da variável", () => {
    expect(issuesOf(() => load(secretFile("curta\n")))).toContain("AUTH_RATE_LIMIT_HMAC_KEY deve ser base64");
  });

  it("não altera o ambiente recebido, e todos os arquivos recusados aparecem juntos", () => {
    const env = Object.freeze({ DATABASE_URL_FILE: secretFile("valor"), R2_ACCESS_KEY_ID_FILE: "relativo", MFA_ENCRYPTION_KEYS_FILE: "" });
    const { issues, unreadable } = resolveSecrets(env, "api", "shared");
    expect(issues).toHaveLength(2);
    expect(unreadable).toBe(true);
  });

  it("o resumo de inicialização não mostra segredo nem caminho", () => {
    const text = JSON.stringify(describeConfig(loadConfig({ ...PROCESSES.api.plain, ...byFile(PROCESS_SECRETS.api) })));
    for (const value of [...Object.values(VALUES), "caminho-sigiloso"]) expect(text).not.toContain(value);
  });
});

describe("credenciais iguais entre processos (development e test, ambiente compartilhado)", () => {
  const LOADERS = {
    DATABASE_URL: (env: Env): unknown => loadConfig(env),
    MIGRATION_DATABASE_URL: (env: Env): unknown => loadMigrationConfig(env),
    MAINTENANCE_DATABASE_URL: (env: Env): unknown => loadPhotoMaintenanceConfig({ ...PRODUCTION_R2, ...env }),
    AUTH_CLEANUP_DATABASE_URL: (env: Env): unknown => loadAuthCleanupConfig(env),
  };
  const NAMES = Object.keys(LOADERS) as Array<keyof typeof LOADERS>;
  const pairs = NAMES.flatMap((own) => NAMES.filter((other) => other !== own).map((other) => [own, other] as const));

  it.each(pairs)("%s igual a %s → recusada em qualquer combinação de variável e arquivo", (own, other) => {
    const same = url("mesma_conta");
    const otherPassword = same.replace("senha-ficticia", "senha-ficticia-outra");
    for (const a of [{ [own]: same }, { [`${own}_FILE`]: secretFile(same) }]) {
      for (const b of [{ [other]: otherPassword }, { [`${other}_FILE`]: secretFile(otherPassword) }]) {
        expect(issuesOf(() => LOADERS[own]({ NODE_ENV: "test", ...a, ...b }))).toContain(`${own} e ${other} não podem ser iguais`);
      }
    }
  });

  it("contas distintas no mesmo ambiente continuam aceitas", () => {
    const env = { NODE_ENV: "development", ...direct(["DATABASE_URL", "MIGRATION_DATABASE_URL", "AUTH_CLEANUP_DATABASE_URL"]), ...byFile(["MAINTENANCE_DATABASE_URL"]) };
    for (const name of NAMES) expect(() => LOADERS[name](env)).not.toThrow();
  });
});

describe("migrate:remote: presença basta para recusar", () => {
  const env = { ...PROCESSES.migrations.plain, ...direct(["MIGRATION_DATABASE_URL"]) };
  it.each(["DATABASE_URL", "MAINTENANCE_DATABASE_URL", "DATABASE_URL_FILE", "MAINTENANCE_DATABASE_URL_FILE"])("%s vazia → recusada", (name) => {
    expect(issuesOf(() => loadRemoteMigrationConfig({ ...env, [name]: "" }))).toContain(`${name} não pode estar no ambiente das migrations remotas`);
  });
  it("as proteções de destino valem para a URL lida do arquivo", () => {
    const file = secretFile("postgresql://torres_owner:senha-ficticia@127.0.0.1:5432/torres_exemplo?host=x");
    const text = issuesOf(() => loadRemoteMigrationConfig({ ...PROCESSES.migrations.plain, MIGRATION_DATABASE_URL_FILE: file }));
    expect(text).toContain("nome DNS completo");
    expect(text).toContain("não aceita parâmetros");
  });
});

describe("R2 obrigatório na API em production", () => {
  const env = { ...PROCESSES.api.plain, ...direct(PROCESS_SECRETS.api) };
  const none = Object.fromEntries(Object.keys(PRODUCTION_R2).map((name) => [name, undefined]));

  it("ausente → a API não sobe; development e test continuam sem R2", () => {
    expect(issuesOf(() => loadConfig({ ...env, ...none }))).toContain("são obrigatórias em production (fotos e laudos)");
    for (const NODE_ENV of ["development", "test"]) expect(loadConfig({ NODE_ENV }).photoStorage).toBeNull();
  });

  it.each(Object.keys(PRODUCTION_R2))("sem %s → a API não sobe", (name) => {
    expect(issuesOf(() => loadConfig({ ...env, [name]: undefined }))).toContain("tudo-ou-nada");
  });

  it.each([
    ["R2_ENDPOINT", "http://127.0.0.1:9000"],
    ["R2_BUCKET", "Nome Inválido"],
    ["R2_ACCESS_KEY_ID", "curta"],
    ["R2_SECRET_ACCESS_KEY", "curta"],
  ])("%s inválido → a API não sobe", (name, value) => {
    expect(issuesOf(() => loadConfig({ ...env, [name]: value }))).toContain(name);
  });
});

describe("seed de desenvolvimento", () => {
  it("aceita MIGRATION_DATABASE_URL_FILE, com as mesmas proteções de destino", () => {
    const seed = (value: string) => assertDevSeedTarget({ NODE_ENV: "development", MIGRATION_DATABASE_URL_FILE: secretFile(value) });
    expect(seed("postgresql://dono:senha-ficticia@127.0.0.1:55432/torres_dev\n").target).toMatchObject({ host: "127.0.0.1", database: "torres_dev" });
    expect(() => seed("postgresql://dono:senha-ficticia@db.exemplo.test:55432/torres_dev")).toThrow();
  });
});

describe("arquitetura", () => {
  const read = (file: string) => readFileSync(path.resolve("server/src", file), "utf8");

  it("todo nome de variável com cara de segredo está na lista central", () => {
    const names = [...read("config/env.ts").matchAll(/^ {2}([A-Z][A-Z0-9_]+): /gm)].map((match) => match[1]!);
    expect(names).toContain("DATABASE_URL");
    const secretLike = names.filter((name) => /(?:_URL|_KEYS?|_KEY_ID|SECRET|PASSWORD|TOKEN|CREDENTIAL)/.test(name));
    // Versão ativa (número) e parâmetros do hash não são segredos.
    const notSecret = secretLike.filter((name) => !(SECRET_NAMES as readonly string[]).includes(name) && !/_KEY_VERSION$|^PASSWORD_/.test(name));
    expect(notSecret).toEqual([]);
  });

  it("todo segredo pertence a algum processo", () => {
    expect(new Set(Object.values(PROCESS_SECRETS).flat())).toEqual(new Set(SECRET_NAMES));
  });
});

describe("processos reais: a recusa sai sem conteúdo nem caminho", () => {
  it.each([
    ["main.ts", "api"],
    ["photo-maintenance.ts", "maintenance"],
    ["migrate-remote.ts", "migrations"],
    ["admin-remote.ts", "adminRemote"],
    ["auth-cleanup.ts", "authCleanup"],
    ["file-backup.ts", "fileBackup"],
    ["recovery.ts", "recovery"],
  ] as const)("%s → código 1", (entry, name) => {
    const own = PROCESS_SECRETS[name][0];
    const args = { api: [], maintenance: [], authCleanup: [], migrations: ["status"], adminRemote: ["status"], fileBackup: ["run"], recovery: ["check"] }[name];
    const result = spawnSync(process.execPath, [path.resolve("server/src", entry), ...args], {
      encoding: "utf8",
      env: { PATH: process.env.PATH ?? "", SystemRoot: process.env.SystemRoot ?? "", ...PROCESSES[name].plain, [`${own}_FILE`]: path.join(root, "caminho-sigiloso-ausente") },
    });
    const output = result.stdout + result.stderr;
    expect(result.status).toBe(1);
    expect(output).toContain(`O arquivo de ${own}_FILE não existe.`);
    expect(output).not.toMatch(/caminho-sigiloso|torres-segredos/);
  });
});
