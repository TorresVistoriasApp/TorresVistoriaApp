import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { ConfigError, loadConfig, loadMigrationConfig } from "../../server/src/config/env.ts";
import type { MigrationStatus } from "../../server/src/infra/database/migrations.ts";
import { createPasswordHasher, MAX_PASSWORD_BYTES } from "../../server/src/modules/auth/password/password-hasher.ts";
import {
  assertDevSeedTarget,
  assertInteractiveTerminal,
  assertMigrationsApplied,
  buildSeedClientConfig,
  describeDevSeedTarget,
  describeUnexpectedSeedError,
  DEV_SEED_DATABASE,
  DEV_SEED_PORT,
  executeSeedPlan,
  formatSeedResult,
  parseSeedArgs,
  readTerminalLine,
  runDevSeed,
  SeedRefusedError,
  validatePasswordPair,
  type DevSeedDependencies,
  type DevSeedPlan,
  type SeedConnection,
  type SeedInput,
} from "../../server/scripts/seed-dev-account-core.ts";

/**
 * P1.4.3.4c.7 — seed de conta de desenvolvimento, SEM banco: guardas, terminal
 * e transação com dublês. A gravação real é coberta por
 * seed-dev-account.integration.test.ts (só em banco temporário).
 *
 * Credenciais e URLs daqui são FICTÍCIAS.
 */

const ROOT = path.resolve(__dirname, "../..");
const FAKE_USER = "usuario_ficticio";
const FAKE_DB_PASSWORD = "senha_ficticia_do_banco";
const PASSWORD = "Senha-Dev-Ficticia-123";
const url = (host = "127.0.0.1", port = DEV_SEED_PORT, database = DEV_SEED_DATABASE, query = "") =>
  `postgresql://${FAKE_USER}:${FAKE_DB_PASSWORD}@${host}:${port}/${database}${query}`;
const devEnv = (overrides: Record<string, string | undefined> = {}) => ({
  NODE_ENV: "development",
  // P1.5.1: o seed grava em iam/tenancy pela conexão ADMINISTRATIVA, nunca pela DATABASE_URL da API.
  MIGRATION_DATABASE_URL: url(),
  MIGRATION_DATABASE_TLS: "disable",
  ...overrides,
});
const APPLIED: MigrationStatus = {
  target: { host: "127.0.0.1", port: DEV_SEED_PORT, database: DEV_SEED_DATABASE },
  entries: [
    { name: "20261201183951375_create-iam-schema", appliedAt: "2026-12-01T00:00:00.000Z" },
    { name: "20261206120000000_add-tenant-display-name", appliedAt: "2026-12-06T00:00:00.000Z" },
  ],
  orphans: [],
};
const ids = () => {
  let next = 0;
  return () => `00000000-0000-4000-8000-${String(++next).padStart(12, "0")}`;
};

/** Terminal falso: cada leitura recebe a próxima resposta da fila (seguida de Enter). */
function fakeTerminal(answers: string[], options: { inputTTY?: boolean; outputTTY?: boolean; rawMode?: boolean } = {}) {
  const queue = [...answers];
  const listeners = new Set<(chunk: Buffer | string) => void>();
  const writes: string[] = [];
  const input: SeedInput & { setRawMode: ReturnType<typeof vi.fn> } = {
    isTTY: options.inputTTY ?? true,
    setRawMode: vi.fn((_mode: boolean) => undefined),
    on: (_event, listener) => {
      listeners.add(listener);
      const answer = queue.shift();
      if (answer !== undefined) queueMicrotask(() => listener(Buffer.from(`${answer}\r`, "utf8")));
    },
    removeListener: (_event, listener) => listeners.delete(listener),
    resume: () => undefined,
    pause: () => undefined,
  };
  if (options.rawMode === false) delete (input as { setRawMode?: unknown }).setRawMode;
  const output = { isTTY: options.outputTTY ?? true, write: (text: string) => writes.push(text) };
  return { input, output, writes, text: () => writes.join(""), listeners };
}

/** Cliente falso: registra as instruções; `emailTaken` e `failOn` simulam o banco. */
function fakeClient(options: { emailTaken?: boolean; failOn?: RegExp; error?: unknown } = {}) {
  const queries: { text: string; values: unknown[] | undefined }[] = [];
  const client: SeedConnection = {
    connect: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined),
    query: vi.fn(async (text: string, values?: unknown[]) => {
      queries.push({ text, values });
      if (options.failOn?.test(text)) throw options.error ?? Object.assign(new Error("falha simulada"), { code: "23514" });
      if (text.startsWith("SELECT 1 FROM iam.accounts")) return { rowCount: options.emailTaken ? 1 : 0, rows: [] };
      return { rowCount: 1, rows: [] };
    }),
  };
  return { client, queries, statements: () => queries.map((query) => query.text.replace(/\s+/g, " ").trim()) };
}

function deps(overrides: Partial<DevSeedDependencies> & { answers?: string[]; client?: SeedConnection } = {}) {
  const terminal = fakeTerminal(overrides.answers ?? [PASSWORD, PASSWORD, "sim"]);
  const db = fakeClient();
  const client = overrides.client ?? db.client;
  const hash = vi.fn();
  const dependencies: DevSeedDependencies = {
    argv: ["--email", " Dev@Exemplo.TEST ", "--tenant", "Empresa Dev A:SUPER_ADMIN"],
    env: devEnv(),
    input: terminal.input,
    output: terminal.output,
    getMigrationStatus: vi.fn(async () => APPLIED),
    createClient: vi.fn(() => client),
    createHasher: (config) => {
      const real = createPasswordHasher({ config: config.passwordHashing });
      return { ...real, hash: (password: string) => (hash(password), real.hash(password)) };
    },
    newId: ids(),
    ...overrides,
  };
  return { dependencies, terminal, db, hash };
}

const refused = (fn: () => unknown, message: RegExp) => {
  expect(fn).toThrow(SeedRefusedError);
  expect(fn).toThrow(message);
};

describe("argumentos", () => {
  it("e-mail normalizado (trim + minúsculas), uma ou duas empresas com papel", () => {
    expect(parseSeedArgs(["--email", "  Dev@Exemplo.TEST ", "--tenant", "Empresa A:SUPER_ADMIN"])).toEqual({
      mode: "tenant_member",
      email: "dev@exemplo.test",
      tenants: [{ displayName: "Empresa A", role: "SUPER_ADMIN" }],
    });
    expect(parseSeedArgs(["--email=dev@exemplo.test", "--tenant=Empresa: Filial:INSPECTOR", "--tenant", " Empresa B :SUPER_ADMIN"])).toEqual({
      mode: "tenant_member",
      email: "dev@exemplo.test",
      tenants: [
        { displayName: "Empresa: Filial", role: "INSPECTOR" },
        { displayName: "Empresa B", role: "SUPER_ADMIN" },
      ],
    });
    expect(parseSeedArgs(["--email", "admin@exemplo.test", "--platform-admin"])).toEqual({ mode: "platform_admin", email: "admin@exemplo.test" });
  });

  it.each(["Empresa:ADMIN", "Empresa:super_admin", "Empresa:PLATFORM_ADMIN", "Empresa:OWNER", "Empresa:"])("papel inválido (%s) → recusado", (tenant) => {
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test", "--tenant", tenant]), /Papel inválido/);
  });

  it("recusas: sem e-mail, e-mail inválido, nenhuma/três empresas, nome inválido, nomes repetidos, combinação com --platform-admin", () => {
    refused(() => parseSeedArgs(["--tenant", "A:INSPECTOR"]), /--email é obrigatório/);
    refused(() => parseSeedArgs(["--email", "sem-arroba", "--tenant", "A:INSPECTOR"]), /E-mail inválido/);
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test"]), /uma ou duas empresas/);
    refused(
      () => parseSeedArgs(["--email", "dev@exemplo.test", "--tenant", "A:INSPECTOR", "--tenant", "B:INSPECTOR", "--tenant", "C:INSPECTOR"]),
      /uma ou duas empresas/,
    );
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test", "--tenant", "SemPapel"]), /Nome:PAPEL/);
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test", "--tenant", ` :INSPECTOR`]), /Nome da empresa inválido/);
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test", "--tenant", `${"x".repeat(201)}:INSPECTOR`]), /Nome da empresa inválido/);
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test", "--tenant", "A\u0007B:INSPECTOR"]), /Nome da empresa inválido/);
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test", "--tenant", "A:INSPECTOR", "--tenant", "a:SUPER_ADMIN"]), /nomes diferentes/);
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test", "--platform-admin", "--tenant", "A:INSPECTOR"]), /não pode ser combinado/);
    refused(() => parseSeedArgs(["--email", "a@exemplo.test", "--email", "b@exemplo.test", "--tenant", "A:INSPECTOR"]), /mais de uma vez/);
  });

  it.each([["--password", "x"], ["--password=x"], ["--senha", "x"], ["-p", "x"], ["--pass=x"]])("senha por argumento (%s) → recusada sem ecoar o valor", (...args) => {
    const run = () => parseSeedArgs(["--email", "dev@exemplo.test", "--tenant", "A:INSPECTOR", ...args]);
    refused(run, /nunca é aceita por argumento/);
    try {
      run();
    } catch (error) {
      expect((error as Error).message).not.toContain("=x");
    }
  });

  it("argumento desconhecido ou posicional → recusado, sem repetir o valor", () => {
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test", "--tenant", "A:INSPECTOR", "--force"]), /não reconhecido: --force/);
    refused(() => parseSeedArgs(["--email", "dev@exemplo.test", "valor-solto", "--tenant", "A:INSPECTOR"]), /\(valor posicional\)/);
  });
});

describe("ambiente e destino", () => {
  it("aceita só development + local + porta 55432 + torres_dev; descreve sem URL nem credenciais", () => {
    const { target } = assertDevSeedTarget(devEnv());
    expect(target).toEqual({ host: "127.0.0.1", port: DEV_SEED_PORT, database: DEV_SEED_DATABASE });
    const description = describeDevSeedTarget(target);
    expect(description).toBe("PostgreSQL local (loopback), porta 55432, banco torres_dev");
    expect(description).not.toMatch(/postgres(ql)?:|usuario_ficticio|senha_ficticia/);
    expect(assertDevSeedTarget(devEnv({ MIGRATION_DATABASE_URL: url("localhost") })).target.database).toBe(DEV_SEED_DATABASE);
  });

  it.each([[undefined], ["test"], ["production"], ["Development"]])("NODE_ENV=%j → recusado antes de ler a configuração", (nodeEnv) => {
    refused(() => assertDevSeedTarget(devEnv({ NODE_ENV: nodeEnv })), /exige NODE_ENV=development/);
  });

  it("configuração inválida → ConfigError de loadConfig (sem valores)", () => {
    expect(() => assertDevSeedTarget(devEnv({ MIGRATION_DATABASE_URL: "nao-e-url" }))).toThrow(ConfigError);
    refused(
      () => assertDevSeedTarget(devEnv({ MIGRATION_DATABASE_URL: undefined, MIGRATION_DATABASE_TLS: undefined })),
      /MIGRATION_DATABASE_URL não está configurada/,
    );
    // Sem fallback: só a DATABASE_URL da API (papel restrito) não basta para o seed.
    refused(
      () =>
        assertDevSeedTarget(
          devEnv({ MIGRATION_DATABASE_URL: undefined, MIGRATION_DATABASE_TLS: undefined, DATABASE_URL: url(), DATABASE_TLS: "disable" }),
        ),
      /MIGRATION_DATABASE_URL não está configurada/,
    );
  });

  it.each([
    ["banco remoto", url("db.exemplo.com"), /não é local/],
    ["IP de rede", url("10.0.0.5"), /não é local/],
    ["host trocado por parâmetro", url("127.0.0.1", DEV_SEED_PORT, DEV_SEED_DATABASE, "?host=remoto.exemplo.com"), /redirecionar o destino/],
    ["banco de teste", url("127.0.0.1", DEV_SEED_PORT, "torres_test"), /banco de teste/],
    ["banco temporário de teste", url("127.0.0.1", DEV_SEED_PORT, "torres_logintest_0123456789ab"), /banco de teste/],
    ["nome incorreto", url("127.0.0.1", DEV_SEED_PORT, "postgres"), /exatamente torres_dev/],
    ["nome parecido", url("127.0.0.1", DEV_SEED_PORT, "torres_dev2"), /exatamente torres_dev/],
    ["porta incorreta", url("127.0.0.1", 5432), /porta precisa ser 55432/],
  ])("%s → recusado, mensagem sem URL nem credenciais", (_label, databaseUrl, message) => {
    const run = () => assertDevSeedTarget(devEnv({ MIGRATION_DATABASE_URL: databaseUrl }));
    refused(run, message);
    try {
      run();
    } catch (error) {
      expect((error as Error).message).not.toMatch(/usuario_ficticio|senha_ficticia|postgresql:|exemplo\.com/);
    }
  });

  it("cliente do seed: TLS da configuração, sem credencial fixa", () => {
    expect(buildSeedClientConfig(loadMigrationConfig(devEnv()))).toMatchObject({ ssl: false, application_name: "torres-dev-seed" });
  });
});

describe("migrations", () => {
  it("todas aplicadas → ok; pendente, órfã ou nenhuma → recusado", () => {
    expect(() => assertMigrationsApplied(APPLIED)).not.toThrow();
    refused(() => assertMigrationsApplied({ ...APPLIED, entries: [...APPLIED.entries, { name: "20270101000000000_nova", appliedAt: null }] }), /1 migration\(s\) pendente/);
    refused(() => assertMigrationsApplied({ ...APPLIED, orphans: ["20200101000000000_antiga"] }), /sem arquivo/);
    refused(() => assertMigrationsApplied({ ...APPLIED, entries: [] }), /nenhuma migration/);
  });
});

describe("terminal e senha", () => {
  it("sem TTY (entrada, saída ou modo bruto) → recusado", () => {
    for (const options of [{ inputTTY: false }, { outputTTY: false }, { rawMode: false }]) {
      const { input, output } = fakeTerminal([], options);
      refused(() => assertInteractiveTerminal(input, output), /exige terminal interativo/);
    }
  });

  it("leitura oculta: nada do que é digitado aparece; apagar funciona; modo bruto desligado ao final", async () => {
    const terminal = fakeTerminal([]);
    const reading = readTerminalLine(terminal.input, terminal.output, "Senha (oculta): ", true);
    const [listener] = [...terminal.listeners];
    listener!(Buffer.from("abcX\u007f", "utf8"));
    listener!("\u001b[A"); // seta: ignorada
    listener!("def\r");
    expect(await reading).toBe("abcdef");
    expect(terminal.text()).toBe("Senha (oculta): \n");
    expect(terminal.input.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(terminal.listeners.size).toBe(0);
  });

  it("Ctrl+C cancela sem gravar; leitura visível ecoa (só para a confirmação)", async () => {
    const cancel = fakeTerminal([]);
    const reading = readTerminalLine(cancel.input, cancel.output, "Senha: ", true);
    [...cancel.listeners][0]!("abc\u0003");
    await expect(reading).rejects.toThrow(/cancelada; nada foi gravado/);

    const visible = fakeTerminal(["sim"]);
    expect(await readTerminalLine(visible.input, visible.output, "Confirmar: ", false)).toBe("sim");
    expect(visible.text()).toBe("Confirmar: sim\n");
  });

  it("senha: vazia, acima de 1024 bytes UTF-8 e confirmação divergente → recusadas, sem citar a senha", () => {
    refused(() => validatePasswordPair("", ""), /Senha vazia/);
    const tooLong = "é".repeat(513); // 513 caracteres, 1026 bytes
    refused(() => validatePasswordPair(tooLong, tooLong), /acima de 1024 bytes/);
    const limit = "a".repeat(MAX_PASSWORD_BYTES);
    expect(() => validatePasswordPair(limit, limit)).not.toThrow();
    refused(() => validatePasswordPair(PASSWORD, `${PASSWORD}x`), /confirmação não confere/);
    try {
      validatePasswordPair(PASSWORD, "outra");
    } catch (error) {
      expect((error as Error).message).not.toContain(PASSWORD);
    }
  });
});

describe("transação", () => {
  const plan = (overrides: Partial<DevSeedPlan> = {}): DevSeedPlan => ({
    account: { id: "00000000-0000-4000-8000-000000000001", email: "dev@exemplo.test", passwordHash: "$argon2id$v=19$m=19456,t=2,p=1$ficticio$ficticio" },
    tenants: [
      { id: "00000000-0000-4000-8000-000000000002", displayName: "Empresa A", role: "SUPER_ADMIN" },
      { id: "00000000-0000-4000-8000-000000000003", displayName: "Empresa B", role: "INSPECTOR" },
    ],
    platformAdmin: false,
    ...overrides,
  });

  it("conta, empresas e vínculos active numa transação; nada em sessões, tentativas ou eventos", async () => {
    const { client, statements, queries } = fakeClient();
    const result = await executeSeedPlan(client, plan());
    expect(statements()).toEqual([
      "BEGIN",
      "SELECT 1 FROM iam.accounts WHERE email = $1",
      "INSERT INTO iam.accounts (id, email, password_hash, password_algo, status, password_changed_at) VALUES ($1, $2, $3, 'argon2id', 'active', now())",
      "INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)",
      "INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')",
      "INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)",
      "INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')",
      "COMMIT",
    ]);
    expect(queries[4]!.values).toEqual(["00000000-0000-4000-8000-000000000001", "00000000-0000-4000-8000-000000000002", "SUPER_ADMIN"]);
    expect(statements().join("\n")).not.toMatch(/iam\.(sessions|auth_attempts|auth_events)|ON CONFLICT/i);
    expect(result).toEqual({
      email: "dev@exemplo.test",
      accountId: "00000000-0000-4000-8000-000000000001",
      tenantIds: ["00000000-0000-4000-8000-000000000002", "00000000-0000-4000-8000-000000000003"],
      platformAdmin: false,
    });
  });

  it("PLATFORM_ADMIN: só a conta e iam.platform_admins, sem vínculos; plano com os dois é recusado antes do BEGIN", async () => {
    const { client, statements } = fakeClient();
    await executeSeedPlan(client, plan({ tenants: [], platformAdmin: true }));
    expect(statements().filter((text) => text.startsWith("INSERT"))).toEqual([
      expect.stringContaining("INSERT INTO iam.accounts"),
      "INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')",
    ]);
    const mixed = fakeClient();
    await expect(executeSeedPlan(mixed.client, plan({ platformAdmin: true }))).rejects.toThrow(/não pode ter vínculos/);
    expect(mixed.queries).toEqual([]);
  });

  it("e-mail já existente → ROLLBACK, nenhum INSERT (sem upsert)", async () => {
    const { client, statements } = fakeClient({ emailTaken: true });
    await expect(executeSeedPlan(client, plan())).rejects.toThrow(/Já existe uma conta com este e-mail/);
    expect(statements()).toEqual(["BEGIN", "SELECT 1 FROM iam.accounts WHERE email = $1", "ROLLBACK"]);
  });

  it("falha no meio (vínculo) → ROLLBACK, sem COMMIT, erro propagado", async () => {
    const { client, statements } = fakeClient({ failOn: /INSERT INTO iam\.memberships/ });
    await expect(executeSeedPlan(client, plan())).rejects.toThrow("falha simulada");
    expect(statements().at(-1)).toBe("ROLLBACK");
    expect(statements()).not.toContain("COMMIT");
  });

  it("corrida no e-mail (UNIQUE accounts_email_key) → recusa de e-mail duplicado, com ROLLBACK", async () => {
    const { client, statements } = fakeClient({
      failOn: /INSERT INTO iam\.accounts/,
      error: Object.assign(new Error("duplicate key"), { code: "23505", constraint: "accounts_email_key" }),
    });
    await expect(executeSeedPlan(client, plan())).rejects.toThrow(/Já existe uma conta com este e-mail/);
    expect(statements().at(-1)).toBe("ROLLBACK");
  });

  it("saídas: só e-mail e UUIDs; erro inesperado só com nome e código", () => {
    const text = formatSeedResult({ email: "dev@exemplo.test", accountId: "id-conta", tenantIds: ["id-a"], platformAdmin: false });
    expect(text).toBe("Conta criada: dev@exemplo.test (id-conta)\nEmpresa 1: id-a");
    const unexpected = describeUnexpectedSeedError(Object.assign(new Error(`Failing row contains (${PASSWORD}, $argon2id$...)`), { code: "23514" }));
    expect(unexpected).toBe("Falha no seed (Error, código 23514); nada foi gravado se a transação não foi confirmada.");
  });
});

describe("fluxo completo (runDevSeed, com dublês)", () => {
  it("sucesso: hash Argon2id oficial, transação, saída sem senha, hash, URL ou credenciais", async () => {
    const { dependencies, terminal, db, hash } = deps();
    const result = await runDevSeed(dependencies);
    expect(result).toMatchObject({ email: "dev@exemplo.test", tenantIds: ["00000000-0000-4000-8000-000000000002"], platformAdmin: false });
    expect(hash).toHaveBeenCalledTimes(1);

    const stored = db.queries.find((query) => query.text.includes("INSERT INTO iam.accounts"))!.values![2] as string;
    expect(stored).toMatch(/^\$argon2id\$v=19\$/);
    const hasher = createPasswordHasher({ config: loadConfig(devEnv()).passwordHashing });
    expect(await hasher.verify(PASSWORD, { hash: stored, algorithm: "argon2id" })).toMatchObject({ ok: true });

    const output = terminal.text();
    expect(output).toContain("Destino: PostgreSQL local (loopback), porta 55432, banco torres_dev.");
    expect(output).toContain("Conta criada: dev@exemplo.test (00000000-0000-4000-8000-000000000001)");
    expect(output).toContain("Empresa 1: 00000000-0000-4000-8000-000000000002");
    for (const secret of [PASSWORD, stored, FAKE_DB_PASSWORD, FAKE_USER, "postgresql:"]) expect(output).not.toContain(secret);
    expect(db.client.end).toHaveBeenCalled();
  });

  it("confirmação diferente de \"sim\" → nada gravado (sem BEGIN) e sem hash", async () => {
    const { dependencies, db, hash } = deps({ answers: [PASSWORD, PASSWORD, "s"] });
    await expect(runDevSeed(dependencies)).rejects.toThrow(/Confirmação não recebida; nada foi gravado/);
    expect(db.statements()).toEqual(["SELECT 1 FROM iam.accounts WHERE email = $1"]);
    expect(hash).not.toHaveBeenCalled();
    expect(db.client.end).toHaveBeenCalled();
  });

  it("senha e confirmação divergentes, ou vazias → recusado antes da confirmação e do hash", async () => {
    for (const answers of [[PASSWORD, "outra-senha"], ["", ""]]) {
      const { dependencies, db, hash } = deps({ answers });
      await expect(runDevSeed(dependencies)).rejects.toThrow(SeedRefusedError);
      expect(db.statements()).not.toContain("BEGIN");
      expect(hash).not.toHaveBeenCalled();
    }
  });

  it("e-mail já existente → recusado antes de pedir a senha", async () => {
    const taken = fakeClient({ emailTaken: true });
    const { dependencies, terminal } = deps({ client: taken.client });
    await expect(runDevSeed(dependencies)).rejects.toThrow(/Já existe uma conta com este e-mail/);
    expect(terminal.text()).not.toContain("Senha");
    expect(taken.statements()).not.toContain("BEGIN");
  });

  it("migrations pendentes → recusado sem abrir conexão de escrita", async () => {
    const { dependencies } = deps({ getMigrationStatus: vi.fn(async () => ({ ...APPLIED, entries: [{ name: "x", appliedAt: null }] })) });
    await expect(runDevSeed(dependencies)).rejects.toThrow(/pendente/);
    expect(dependencies.createClient).not.toHaveBeenCalled();
  });

  it("sem TTY, ambiente errado ou banco errado → recusado antes de qualquer acesso ao banco", async () => {
    const noTty = fakeTerminal([], { inputTTY: false });
    const cases: Partial<DevSeedDependencies>[] = [
      { input: noTty.input, output: noTty.output },
      { env: devEnv({ NODE_ENV: "production" }) },
      { env: devEnv({ MIGRATION_DATABASE_URL: url("127.0.0.1", DEV_SEED_PORT, "torres_test") }) },
      { env: devEnv({ MIGRATION_DATABASE_URL: url("db.exemplo.com") }) },
      { argv: ["--email", "dev@exemplo.test", "--tenant", "A:INSPECTOR", "--password=x"] },
    ];
    for (const overrides of cases) {
      const { dependencies } = deps(overrides);
      await expect(runDevSeed(dependencies)).rejects.toThrow(SeedRefusedError);
      expect(dependencies.getMigrationStatus).not.toHaveBeenCalled();
      expect(dependencies.createClient).not.toHaveBeenCalled();
    }
  });

  it("falha na transação → ROLLBACK e conexão encerrada", async () => {
    const failing = fakeClient({ failOn: /INSERT INTO tenancy\.tenants/ });
    const { dependencies } = deps({ client: failing.client });
    await expect(runDevSeed(dependencies)).rejects.toThrow("falha simulada");
    expect(failing.statements().at(-1)).toBe("ROLLBACK");
    expect(failing.client.end).toHaveBeenCalled();
  });
});

describe("CLI e código-fonte", () => {
  it("importar a CLI não executa nada (só com import.meta.main)", async () => {
    const write = vi.spyOn(process.stdout, "write");
    const cli = await import("../../server/scripts/seed-dev-account.ts");
    expect(typeof cli.realSeedDependencies).toBe("function");
    expect(write).not.toHaveBeenCalled();
    write.mockRestore();
  });

  it("sem upsert, sem escrita em sessões/tentativas/eventos, sem log de senha, fora do build de produção", () => {
    for (const file of ["server/scripts/seed-dev-account-core.ts", "server/scripts/seed-dev-account.ts"]) {
      const source = readFileSync(path.join(ROOT, file), "utf8");
      expect(source, file).not.toMatch(/ON CONFLICT|INSERT INTO iam\.(sessions|auth_attempts|auth_events)|console\.log/i);
    }
    const tsconfig = JSON.parse(readFileSync(path.join(ROOT, "server/tsconfig.json"), "utf8")) as { include: string[] };
    expect(tsconfig.include).toEqual(["src/**/*.ts"]);
  });
});
