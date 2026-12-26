import { createRequire } from "node:module";
import path from "node:path";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";

const FAKE_DB_URL = "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste";
// Allowlists CSRF dos produtos: obrigatórias em production desde a P1.3.3B.2.
const PROD_AUTH_ORIGINS = {
  AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
  AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
  // Obrigatória em production desde a P1.4.1 (chave fictícia de teste).
  AUTH_RATE_LIMIT_HMAC_KEY: "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx",
  ...PRODUCTION_REQUIRED,
};
const PROD = { NODE_ENV: "production", DATABASE_URL: FAKE_DB_URL, DATABASE_TLS: "verify", ...PROD_AUTH_ORIGINS };

function expectConfigError(source: Record<string, string>, fragment: string): ConfigError {
  try {
    loadConfig(source);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    const configError = error as ConfigError;
    expect(configError.issues.join("\n")).toContain(fragment);
    return configError;
  }
  throw new Error("loadConfig deveria ter falhado");
}

describe("A1 — NODE_ENV explícito", () => {
  it("recusa NODE_ENV ausente em vez de assumir development", () => {
    expectConfigError({}, "NODE_ENV é obrigatória");
    expectConfigError({ API_HOST: "0.0.0.0", API_PORT: "8080" }, "NODE_ENV é obrigatória");
  });

  it("recusa NODE_ENV vazio", () => {
    expectConfigError({ NODE_ENV: "  " }, "NODE_ENV é obrigatória");
  });

  it("recusa NODE_ENV desconhecido sem ecoar o valor", () => {
    const error = expectConfigError({ NODE_ENV: "staging-x" }, "NODE_ENV deve ser");
    expect(error.message).not.toContain("staging-x");
  });

  it("development: docs e mensagens internas ligadas, banco opcional", () => {
    const config = loadConfig({ NODE_ENV: "development" });
    expect(config).toMatchObject({
      env: "development",
      host: "127.0.0.1",
      port: 3333,
      logLevel: "debug",
      docsEnabled: true,
      exposeInternalErrors: true,
      database: null,
    });
  });

  it("test: logs silenciosos, docs desligadas, sem mensagens internas", () => {
    const config = loadConfig({ NODE_ENV: "test" });
    expect(config).toMatchObject({
      logLevel: "silent",
      docsEnabled: false,
      exposeInternalErrors: false,
      database: null,
    });
  });

  it("production: docs e mensagens internas sempre desligadas", () => {
    const config = loadConfig({ ...PROD, API_CORS_ORIGINS: "https://app.exemplo.test" });
    expect(config).toMatchObject({
      env: "production",
      logLevel: "info",
      docsEnabled: false,
      exposeInternalErrors: false,
    });
    expect(config.database).not.toBeNull();
  });

  it("production exige DATABASE_URL e proíbe docs", () => {
    expectConfigError({ NODE_ENV: "production" }, "DATABASE_URL é obrigatória");
    expectConfigError({ ...PROD, API_DOCS_ENABLED: "true" }, "API_DOCS_ENABLED");
  });
});

describe("configurações inválidas", () => {
  it("converte porta, flags e origens válidas", () => {
    const config = loadConfig({
      NODE_ENV: "development",
      API_PORT: "8080",
      API_DOCS_ENABLED: "false",
      API_CORS_ORIGINS: "http://localhost:3000, https://app.exemplo.test",
      API_VERSION: "1.2.3",
    });
    expect(config.port).toBe(8080);
    expect(config.docsEnabled).toBe(false);
    expect(config.corsOrigins).toEqual(["http://localhost:3000", "https://app.exemplo.test"]);
    expect(config.version).toBe("1.2.3");
  });

  it("trata variáveis vazias como ausentes", () => {
    expect(loadConfig({ NODE_ENV: "test", API_PORT: "", DATABASE_URL: "  " })).toMatchObject({
      port: 3333,
      database: null,
    });
  });

  it("rejeita porta inválida", () => {
    expectConfigError({ NODE_ENV: "test", API_PORT: "abc" }, "API_PORT");
    expectConfigError({ NODE_ENV: "test", API_PORT: "70000" }, "API_PORT");
  });

  it("rejeita CORS curinga, http em production e origem com caminho", () => {
    expectConfigError({ ...PROD, API_CORS_ORIGINS: "*" }, "'*'");
    expectConfigError({ ...PROD, API_CORS_ORIGINS: "http://app.exemplo.test" }, "https");
    expectConfigError({ NODE_ENV: "test", API_CORS_ORIGINS: "http://localhost:3000/painel" }, "origem inválida");
  });

  it("rejeita API_VERSION com caracteres fora do padrão", () => {
    expectConfigError({ NODE_ENV: "test", API_VERSION: "1.0 <script>" }, "API_VERSION");
  });

  it("rejeita DATABASE_URL que não é PostgreSQL sem ecoar o valor", () => {
    const error = expectConfigError(
      { NODE_ENV: "test", DATABASE_URL: "mysql://usuario_ficticio:senha_ficticia@localhost/db" },
      "DATABASE_URL",
    );
    expect(error.message).not.toContain("senha_ficticia");
  });

  it("rejeita DATABASE_TLS inválido ou sem DATABASE_URL", () => {
    expectConfigError({ NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL, DATABASE_TLS: "talvez" }, "DATABASE_TLS");
    expectConfigError({ NODE_ENV: "test", DATABASE_TLS: "verify" }, "DATABASE_TLS exige DATABASE_URL");
  });
});

describe("P1.2 — configuração do PostgreSQL", () => {
  it("padrões do pool", () => {
    expect(loadConfig({ NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL }).database).toMatchObject({
      tls: "unspecified",
      tlsCaFile: null,
      poolMax: 10,
      connectTimeoutMs: 5_000,
      idleTimeoutMs: 30_000,
      statementTimeoutMs: 15_000,
      healthTimeoutMs: 2_000,
    });
  });

  it("recusa parâmetros de TLS na URL (o pg os faria prevalecer sobre DATABASE_TLS)", () => {
    for (const param of ["sslmode=disable", "sslmode=no-verify", "ssl=true", "sslrootcert=/x.pem"]) {
      const error = expectConfigError(
        { NODE_ENV: "test", DATABASE_URL: `${FAKE_DB_URL}?${param}`, DATABASE_TLS: "verify" },
        "não deve conter parâmetros de TLS",
      );
      expect(error.message).not.toContain("senha_ficticia");
    }
  });

  it("CA só com verify; statement timeout menor que o do handler", () => {
    expectConfigError(
      { NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL, DATABASE_TLS_CA_FILE: "/ca.pem" },
      "DATABASE_TLS_CA_FILE exige DATABASE_TLS=verify",
    );
    expectConfigError(
      { NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL, DATABASE_STATEMENT_TIMEOUT_MS: "30000" },
      "DATABASE_STATEMENT_TIMEOUT_MS deve ser menor",
    );
    expect(
      loadConfig({ NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL, DATABASE_TLS: "verify", DATABASE_TLS_CA_FILE: "/ca.pem" })
        .database?.tlsCaFile,
    ).toBe("/ca.pem");
  });

  it("valida faixas do pool", () => {
    expectConfigError({ NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL, DATABASE_POOL_MAX: "0" }, "DATABASE_POOL_MAX");
    expectConfigError({ NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL, DATABASE_POOL_MAX: "500" }, "DATABASE_POOL_MAX");
  });
});

describe("rate limit", () => {
  it("ligado por padrão com limites documentados", () => {
    expect(loadConfig({ NODE_ENV: "test" }).rateLimit).toEqual({
      enabled: true,
      max: 300,
      windowMs: 60_000,
      healthMax: 600,
    });
  });

  it("aceita ajuste por variável", () => {
    expect(
      loadConfig({
        NODE_ENV: "test",
        API_RATE_LIMIT_MAX: "50",
        API_RATE_LIMIT_WINDOW_MS: "10000",
        API_RATE_LIMIT_HEALTH_MAX: "100",
      }).rateLimit,
    ).toEqual({ enabled: true, max: 50, windowMs: 10_000, healthMax: 100 });
  });

  it("rejeita valores inválidos", () => {
    expectConfigError({ NODE_ENV: "test", API_RATE_LIMIT_MAX: "0" }, "API_RATE_LIMIT_MAX");
    expectConfigError({ NODE_ENV: "test", API_RATE_LIMIT_MAX: "abc" }, "API_RATE_LIMIT_MAX");
    expectConfigError({ NODE_ENV: "test", API_RATE_LIMIT_WINDOW_MS: "10" }, "API_RATE_LIMIT_WINDOW_MS");
    expectConfigError({ NODE_ENV: "test", API_RATE_LIMIT_ENABLED: "talvez" }, "API_RATE_LIMIT_ENABLED");
  });

  it("não pode ser desligado em production", () => {
    expectConfigError({ ...PROD, API_RATE_LIMIT_ENABLED: "false" }, "não pode ser desligada em production");
    expect(loadConfig({ NODE_ENV: "development", API_RATE_LIMIT_ENABLED: "false" }).rateLimit.enabled).toBe(false);
  });
});

describe("M1 — timeouts", () => {
  it("usa padrões documentados", () => {
    expect(loadConfig({ NODE_ENV: "test" }).timeouts).toEqual({
      requestMs: 30_000,
      handlerMs: 30_000,
      keepAliveMs: 72_000,
      connectionMs: 120_000,
      shutdownMs: 10_000,
    });
  });

  it("permite ajuste por variável", () => {
    const config = loadConfig({
      NODE_ENV: "test",
      API_REQUEST_TIMEOUT_MS: "15000",
      API_SHUTDOWN_TIMEOUT_MS: "5000",
    });
    expect(config.timeouts.requestMs).toBe(15_000);
    expect(config.timeouts.shutdownMs).toBe(5_000);
  });

  it("rejeita valores fora da faixa e combinação incoerente", () => {
    expectConfigError({ NODE_ENV: "test", API_REQUEST_TIMEOUT_MS: "0" }, "API_REQUEST_TIMEOUT_MS");
    expectConfigError({ NODE_ENV: "test", API_SHUTDOWN_TIMEOUT_MS: "999999" }, "API_SHUTDOWN_TIMEOUT_MS");
    expectConfigError(
      { NODE_ENV: "test", API_CONNECTION_TIMEOUT_MS: "60000" },
      "API_CONNECTION_TIMEOUT_MS deve ser maior",
    );
  });
});

describe("M6 — trust proxy explícito", () => {
  it("desligado por padrão", () => {
    expect(loadConfig({ NODE_ENV: "test" }).trustProxy).toBe(false);
    expect(loadConfig({ NODE_ENV: "test", API_TRUST_PROXY: "false" }).trustProxy).toBe(false);
  });

  it("aceita IPs e CIDRs v4/v6 e faixas nomeadas", () => {
    expect(
      loadConfig({ NODE_ENV: "test", API_TRUST_PROXY: "10.0.0.0/8, 192.168.1.10, fd00::/8, loopback" })
        .trustProxy,
    ).toEqual(["10.0.0.0/8", "192.168.1.10", "fd00::/8", "loopback"]);
  });

  it("recusa confiança irrestrita, número de saltos e entradas inválidas", () => {
    expectConfigError({ NODE_ENV: "test", API_TRUST_PROXY: "true" }, "confiança irrestrita");
    expectConfigError({ NODE_ENV: "test", API_TRUST_PROXY: "*" }, "confiança irrestrita");
    expectConfigError({ NODE_ENV: "test", API_TRUST_PROXY: "1" }, "número de saltos");
    expectConfigError({ NODE_ENV: "test", API_TRUST_PROXY: "10.0.0.0/33" }, "IPs/CIDRs");
    expectConfigError({ NODE_ENV: "test", API_TRUST_PROXY: "proxy.local" }, "IPs/CIDRs");
  });
});

describe("M5 — confiança no x-request-id", () => {
  it("desligada por padrão", () => {
    expect(loadConfig({ NODE_ENV: "test" }).trustRequestId).toBe(false);
  });

  it("exige proxy confiável", () => {
    expectConfigError({ NODE_ENV: "test", API_TRUST_REQUEST_ID: "true" }, "exige API_TRUST_PROXY");
    expectConfigError(
      { NODE_ENV: "test", API_TRUST_PROXY: "false", API_TRUST_REQUEST_ID: "true" },
      "exige API_TRUST_PROXY",
    );
    expect(
      loadConfig({ NODE_ENV: "test", API_TRUST_PROXY: "10.0.0.0/8", API_TRUST_REQUEST_ID: "true" })
        .trustRequestId,
    ).toBe(true);
  });
});

describe("B2 — URL do banco protegida", () => {
  const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL, DATABASE_TLS: "verify" });

  it("expõe a URL só via reveal()", () => {
    expect(config.database?.url.reveal()).toBe(FAKE_DB_URL);
    expect(config.database?.tls).toBe("verify");
  });

  it("não vaza em JSON, string, inspect nem no resumo", () => {
    for (const output of [
      JSON.stringify(config),
      `${config.database?.url}`,
      String(config.database?.url),
      inspect(config, { depth: 10 }),
      JSON.stringify(describeConfig(config)),
    ]) {
      expect(output).not.toContain("senha_ficticia");
    }
  });

  it("Secret mascara qualquer valor", () => {
    const secret = new Secret("valor-sigiloso");
    expect(JSON.stringify({ secret })).toBe('{"secret":"[REDACTED]"}');
    expect(Object.keys(secret)).toEqual([]);
  });

  it("TLS fica unspecified quando não informado", () => {
    expect(loadConfig({ NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL }).database?.tls).toBe("unspecified");
  });
});

describe("E7.1B — Zod 4: mensagens próprias em português", () => {
  /** Mensagens padrão do Zod (em inglês) que nunca devem chegar ao ConfigError. */
  const GENERIC_ZOD_MESSAGE = /Invalid (input|option|value|type)|expected|received|Too (big|small)/i;

  function issuesOf(source: Record<string, string>): string[] {
    try {
      loadConfig(source);
    } catch (error) {
      expect(error).toBeInstanceOf(ConfigError);
      return (error as ConfigError).issues;
    }
    throw new Error("loadConfig deveria ter falhado");
  }

  it("o backend carrega o Zod 4 (instalado só no workspace server)", () => {
    const requireFromServer = createRequire(path.resolve("server/src/config/env.ts"));
    const zodPackage = requireFromServer("zod/package.json") as { version: string };
    expect(zodPackage.version).toMatch(/^4\./);
  });

  it("NODE_ENV ausente, vazio e desconhecido têm mensagens distintas e exatas", () => {
    const required = ["NODE_ENV é obrigatória (development, test ou production)."];
    expect(issuesOf({})).toEqual(required);
    expect(issuesOf({ NODE_ENV: "" })).toEqual(required);
    expect(issuesOf({ NODE_ENV: "  " })).toEqual(required);
    expect(issuesOf({ NODE_ENV: "staging-x" })).toEqual([
      "NODE_ENV deve ser development, test ou production.",
    ]);
  });

  it("API_LOG_LEVEL inválido", () => {
    expect(issuesOf({ NODE_ENV: "test", API_LOG_LEVEL: "xyz" })).toEqual([
      "API_LOG_LEVEL deve ser fatal, error, warn, info, debug, trace ou silent.",
    ]);
  });

  it("timeout não numérico", () => {
    expect(issuesOf({ NODE_ENV: "test", API_REQUEST_TIMEOUT_MS: "abc" })).toEqual([
      "API_REQUEST_TIMEOUT_MS deve ser um número de milissegundos.",
    ]);
  });

  it("flag booleana fora do enum", () => {
    expect(issuesOf({ NODE_ENV: "test", API_DOCS_ENABLED: "talvez" })).toEqual([
      "API_DOCS_ENABLED deve ser true, false, 1 ou 0.",
    ]);
  });

  it("porta infinita (1e400) é rejeitada", () => {
    expect(issuesOf({ NODE_ENV: "test", API_PORT: "1e400" })).toEqual(["API_PORT deve ser um número."]);
  });

  it("porta e limites numéricos mantêm as mensagens de faixa e de inteiro", () => {
    expect(issuesOf({ NODE_ENV: "test", API_PORT: "abc" })).toEqual(["API_PORT deve ser um número."]);
    expect(issuesOf({ NODE_ENV: "test", API_PORT: "70000" })).toEqual(["API_PORT deve estar entre 1 e 65535."]);
    expect(issuesOf({ NODE_ENV: "test", API_PORT: "80.5" })).toEqual(["API_PORT deve ser inteiro."]);
    expect(issuesOf({ NODE_ENV: "test", API_RATE_LIMIT_MAX: "abc" })).toEqual([
      "API_RATE_LIMIT_MAX deve ser um número.",
    ]);
    expect(issuesOf({ NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL, DATABASE_TLS: "talvez" })).toEqual([
      "DATABASE_TLS deve ser disable ou verify.",
    ]);
  });

  it.each([
    ["NODE_ENV", "staging-x"],
    ["API_PORT", "abc"],
    ["API_PORT", "1e400"],
    ["API_PORT", "-1"],
    ["API_LOG_LEVEL", "xyz"],
    ["API_DOCS_ENABLED", "talvez"],
    ["API_TRUST_REQUEST_ID", "talvez"],
    ["API_REQUEST_TIMEOUT_MS", "abc"],
    ["API_HANDLER_TIMEOUT_MS", "1e400"],
    ["API_RATE_LIMIT_ENABLED", "talvez"],
    ["API_RATE_LIMIT_MAX", "abc"],
    ["API_RATE_LIMIT_HEALTH_MAX", "0"],
    ["API_VERSION", "x".repeat(65)],
    ["API_VERSION", "1.0 <script>"],
    ["DATABASE_TLS", "talvez"],
    ["DATABASE_POOL_MAX", "abc"],
    ["DATABASE_HEALTH_TIMEOUT_MS", "abc"],
  ])("%s=%s: mensagem em português, nomeia a variável e não ecoa o valor", (name, value) => {
    const source: Record<string, string> = { NODE_ENV: "test", DATABASE_URL: FAKE_DB_URL, [name]: value };
    const issues = issuesOf(source);
    expect(issues.length).toBeGreaterThan(0);
    for (const issue of issues) {
      expect(issue).not.toMatch(GENERIC_ZOD_MESSAGE);
      expect(issue.startsWith(name)).toBe(true);
      if (value.length > 3) expect(issue).not.toContain(value);
    }
  });

  it("valores válidos continuam convertidos com a mesma semântica", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: FAKE_DB_URL,
      API_PORT: "8080",
      API_LOG_LEVEL: "warn",
      API_DOCS_ENABLED: "0",
      API_RATE_LIMIT_ENABLED: "1",
      API_REQUEST_TIMEOUT_MS: "15000",
      DATABASE_TLS: "verify",
      ...PROD_AUTH_ORIGINS,
    });
    expect(config).toMatchObject({
      env: "production",
      port: 8080,
      logLevel: "warn",
      docsEnabled: false,
      rateLimit: { enabled: true },
      timeouts: { requestMs: 15_000 },
    });
    expect(config.database?.tls).toBe("verify");
  });
});

describe("TLS obrigatório em production", () => {
  const REQUIRED = "DATABASE_TLS=verify é obrigatória em production";
  const withTls = (value?: string) => ({ NODE_ENV: "production", DATABASE_URL: FAKE_DB_URL, ...PROD_AUTH_ORIGINS, ...(value === undefined ? {} : { DATABASE_TLS: value }) });

  it.each([["ausente", undefined], ["vazia", ""], ["disable", "disable"]])("%s → ConfigError", (_label, value) => {
    expectConfigError(withTls(value), REQUIRED);
  });

  it.each(["require", "VERIFY", "true", "verify-ca"])("valor inválido %s → ConfigError", (value) => {
    expectConfigError(withTls(value), "DATABASE_TLS deve ser disable ou verify");
  });

  it("verify, com ou sem CA própria, é aceito", () => {
    expect(loadConfig(withTls("verify")).database?.tls).toBe("verify");
    expect(loadConfig({ ...withTls("verify"), DATABASE_TLS_CA_FILE: "/etc/torres/ca.pem" }).database?.tlsCaFile).toBe("/etc/torres/ca.pem");
  });

  it.each(["development", "test"])("%s continua aceitando ausência e disable", (env) => {
    expect(loadConfig({ NODE_ENV: env, DATABASE_URL: FAKE_DB_URL }).database?.tls).toBe("unspecified");
    expect(loadConfig({ NODE_ENV: env, DATABASE_URL: FAKE_DB_URL, DATABASE_TLS: "disable" }).database?.tls).toBe("disable");
  });
});

describe("P1.3.2B — hash de senhas (Argon2id)", () => {
  it("padrões: OWASP m=19456 KiB, t=2, p=1; concorrência 2; fila 32", () => {
    expect(loadConfig({ NODE_ENV: "test" }).passwordHashing).toEqual({
      argon2id: { memoryKib: 19_456, passes: 2, parallelism: 1 },
      maxConcurrency: 2,
      maxQueued: 32,
    });
  });

  it("aceita valores mais fortes dentro dos limites", () => {
    const config = loadConfig({
      NODE_ENV: "production",
      DATABASE_URL: FAKE_DB_URL,
      DATABASE_TLS: "verify",
      PASSWORD_ARGON2_MEMORY_KIB: "65536",
      PASSWORD_ARGON2_PASSES: "3",
      PASSWORD_ARGON2_PARALLELISM: "2",
      PASSWORD_HASH_MAX_CONCURRENCY: "4",
      PASSWORD_HASH_MAX_QUEUED: "0",
      ...PROD_AUTH_ORIGINS,
    });
    expect(config.passwordHashing).toEqual({
      argon2id: { memoryKib: 65_536, passes: 3, parallelism: 2 },
      maxConcurrency: 4,
      maxQueued: 0,
    });
  });

  it.each([
    ["PASSWORD_ARGON2_MEMORY_KIB", "19455", "PASSWORD_ARGON2_MEMORY_KIB deve estar entre 19456 e 262144."],
    ["PASSWORD_ARGON2_MEMORY_KIB", "262145", "PASSWORD_ARGON2_MEMORY_KIB deve estar entre 19456 e 262144."],
    ["PASSWORD_ARGON2_MEMORY_KIB", "abc", "PASSWORD_ARGON2_MEMORY_KIB deve ser um número."],
    ["PASSWORD_ARGON2_MEMORY_KIB", "19456.5", "PASSWORD_ARGON2_MEMORY_KIB deve ser inteiro."],
    ["PASSWORD_ARGON2_PASSES", "1", "PASSWORD_ARGON2_PASSES deve estar entre 2 e 10."],
    ["PASSWORD_ARGON2_PASSES", "11", "PASSWORD_ARGON2_PASSES deve estar entre 2 e 10."],
    ["PASSWORD_ARGON2_PARALLELISM", "0", "PASSWORD_ARGON2_PARALLELISM deve estar entre 1 e 8."],
    ["PASSWORD_ARGON2_PARALLELISM", "9", "PASSWORD_ARGON2_PARALLELISM deve estar entre 1 e 8."],
    ["PASSWORD_HASH_MAX_CONCURRENCY", "0", "PASSWORD_HASH_MAX_CONCURRENCY deve estar entre 1 e 16."],
    ["PASSWORD_HASH_MAX_CONCURRENCY", "17", "PASSWORD_HASH_MAX_CONCURRENCY deve estar entre 1 e 16."],
    ["PASSWORD_HASH_MAX_QUEUED", "-1", "PASSWORD_HASH_MAX_QUEUED deve estar entre 0 e 1000."],
    ["PASSWORD_HASH_MAX_QUEUED", "1001", "PASSWORD_HASH_MAX_QUEUED deve estar entre 0 e 1000."],
  ])("%s=%s é recusada abaixo/acima da política", (name, value, message) => {
    const error = expectConfigError({ NODE_ENV: "test", [name]: value }, name);
    expect(error.issues).toEqual([message]);
  });

  it("memória × concorrência acima de 1 GiB é recusada", () => {
    const error = expectConfigError(
      { NODE_ENV: "test", PASSWORD_ARGON2_MEMORY_KIB: "262144", PASSWORD_HASH_MAX_CONCURRENCY: "5" },
      "1 GiB",
    );
    expect(error.issues).toHaveLength(1);
    expect(
      loadConfig({ NODE_ENV: "test", PASSWORD_ARGON2_MEMORY_KIB: "262144", PASSWORD_HASH_MAX_CONCURRENCY: "4" })
        .passwordHashing.maxConcurrency,
    ).toBe(4);
  });

  it("describeConfig expõe só os parâmetros (não há segredo nem pepper)", () => {
    const summary = describeConfig(loadConfig({ NODE_ENV: "test" }));
    expect(summary.passwordHashing).toEqual({
      argon2id: { memoryKib: 19_456, passes: 2, parallelism: 1 },
      maxConcurrency: 2,
      maxQueued: 32,
    });
    expect(JSON.stringify(summary)).not.toMatch(/pepper/i);
  });
});
