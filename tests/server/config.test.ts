import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";

const FAKE_DB_URL = "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste";
const PROD = { NODE_ENV: "production", DATABASE_URL: FAKE_DB_URL };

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
