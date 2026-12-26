import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, isProductPublished, loadConfig } from "../../server/src/config/env.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";

/** P1.3.3B / P1.3.3B.2 — configuração de sessões, cookies e origens CSRF. */

const FAKE_DB_URL = "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste";
// Production exige a allowlist do Vistoria; a do Consulta só quando ele está publicado.
const PROD = {
  NODE_ENV: "production",
  ...PRODUCTION_REQUIRED,
  DATABASE_TLS: "verify",
  DATABASE_URL: FAKE_DB_URL,
  AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
  AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
  // Obrigatória em production desde a P1.4.1 (chave fictícia de teste).
  AUTH_RATE_LIMIT_HMAC_KEY: "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx",
};
const { AUTH_VISTORIA_ORIGINS: _v, AUTH_CONSULTA_ORIGINS: _c, ...PROD_WITHOUT_ORIGINS } = PROD;

function issuesOf(source: Record<string, string>): string[] {
  try {
    loadConfig(source);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues;
  }
  throw new Error("loadConfig deveria ter falhado");
}

describe("padrões", () => {
  it("development/test: 30 min, 12 h, 5 min, lax, sem Secure, nomes sem __Host-, sem origens", () => {
    for (const env of ["development", "test"]) {
      expect(loadConfig({ NODE_ENV: env }).session, env).toEqual({
        touchIntervalMs: 300_000,
        cookieSameSite: "lax",
        cookieSecure: false,
        products: {
          vistoria: { cookieName: "torres_vistoria_sid", idleTimeoutMs: 1_800_000, absoluteTimeoutMs: 43_200_000, allowedOrigins: [] },
          consulta: { cookieName: "torres_consulta_sid", idleTimeoutMs: 1_800_000, absoluteTimeoutMs: 43_200_000, allowedOrigins: [] },
        },
      });
    }
  });

  it("production: Secure e __Host- por padrão", () => {
    const session = loadConfig(PROD).session;
    expect(session.cookieSecure).toBe(true);
    expect(session.cookieSameSite).toBe("lax");
    expect(session.products.vistoria.cookieName).toBe("__Host-torres_vistoria_sid");
    expect(session.products.consulta.cookieName).toBe("__Host-torres_consulta_sid");
  });

  it("valores por produto e origens explícitas", () => {
    const session = loadConfig({
      ...PROD,
      SESSION_VISTORIA_IDLE_TIMEOUT_MS: "900000",
      SESSION_CONSULTA_ABSOLUTE_TIMEOUT_MS: "86400000",
      AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test, https://vistoria.exemplo.test",
    }).session;
    expect(session.products.vistoria).toMatchObject({ idleTimeoutMs: 900_000, allowedOrigins: ["https://vistoria.exemplo.test"] });
    expect(session.products.consulta).toMatchObject({ absoluteTimeoutMs: 86_400_000, allowedOrigins: ["https://www.exemplo.test"] });
  });

  it("development aceita http em localhost e a mesma origem nos dois produtos", () => {
    const session = loadConfig({
      NODE_ENV: "development",
      AUTH_VISTORIA_ORIGINS: "http://localhost:3000,http://127.0.0.1:3000,http://[::1]:3000",
      AUTH_CONSULTA_ORIGINS: "http://localhost:3000",
    }).session;
    expect(session.products.vistoria.allowedOrigins).toEqual(["http://localhost:3000", "http://127.0.0.1:3000", "http://[::1]:3000"]);
  });
});

describe("production: allowlist do Vistoria obrigatória, do Consulta opcional", () => {
  it.each([[undefined], [""], ["  "]])("Consulta não publicado (AUTH_CONSULTA_ORIGINS=%j): a API sobe, sem nenhuma origem dele", (value) => {
    const { products } = loadConfig({ ...PROD_WITHOUT_ORIGINS, AUTH_VISTORIA_ORIGINS: PROD.AUTH_VISTORIA_ORIGINS, AUTH_CONSULTA_ORIGINS: value }).session;
    expect(products.consulta.allowedOrigins).toEqual([]);
    expect(isProductPublished("production", products.consulta)).toBe(false);
    expect(isProductPublished("production", products.vistoria)).toBe(true);
    for (const env of ["development", "test"] as const) expect(isProductPublished(env, products.consulta)).toBe(true);
  });

  it("informada sem nenhuma origem não vira 'não publicado' em silêncio", () => {
    expect(issuesOf({ ...PROD, AUTH_CONSULTA_ORIGINS: " , " }).join()).toContain("AUTH_CONSULTA_ORIGINS não contém nenhuma origem válida");
  });

  it.each([
    [{}, ["AUTH_VISTORIA_ORIGINS"]],
    [{ AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test" }, ["AUTH_VISTORIA_ORIGINS"]],
    [{ AUTH_VISTORIA_ORIGINS: " , ", AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test" }, ["AUTH_VISTORIA_ORIGINS"]],
  ])("%o → a API não sobe", (env, missing) => {
    const issues = issuesOf({ ...PROD_WITHOUT_ORIGINS, ...env });
    for (const name of missing) {
      expect(issues).toContain(`${name} é obrigatória em production (origens https do produto, separadas por vírgula).`);
    }
    expect(issues.filter((issue) => issue.includes("é obrigatória em production (origens"))).toHaveLength(missing.length);
  });

  it("origem inválida não conta como preenchida (erro de formato + lista sem origem)", () => {
    const issues = issuesOf({ ...PROD, AUTH_CONSULTA_ORIGINS: "http://www.exemplo.test" });
    expect(issues).toContain("AUTH_CONSULTA_ORIGINS deve usar apenas https em production.");
    expect(issues.join()).toContain("AUTH_CONSULTA_ORIGINS não contém nenhuma origem válida");
  });

  it("development e test continuam aceitando allowlist vazia (padrões preservados)", () => {
    for (const env of ["development", "test"]) {
      const session = loadConfig({ NODE_ENV: env }).session;
      expect(session.products.vistoria.allowedOrigins, env).toEqual([]);
      expect(session.products.consulta.allowedOrigins, env).toEqual([]);
    }
  });
});

describe("regras de production", () => {
  it.each([
    [{ SESSION_COOKIE_SECURE: "false" }, "SESSION_COOKIE_SECURE não pode ser desligada em production."],
    [{ SESSION_COOKIE_SAMESITE: "none" }, "SESSION_COOKIE_SAMESITE=none não é permitido em production (topologia de mesma origem)."],
    [{ SESSION_VISTORIA_COOKIE_NAME: "torres_sid" }, "SESSION_VISTORIA_COOKIE_NAME deve começar com __Host- em production."],
    [{ AUTH_VISTORIA_ORIGINS: "http://vistoria.exemplo.test" }, "AUTH_VISTORIA_ORIGINS deve usar apenas https em production."],
    [{ AUTH_CONSULTA_ORIGINS: "http://localhost:3000" }, "AUTH_CONSULTA_ORIGINS deve usar apenas https em production."],
    [
      { AUTH_VISTORIA_ORIGINS: "https://app.exemplo.test", AUTH_CONSULTA_ORIGINS: "https://app.exemplo.test" },
      "AUTH_VISTORIA_ORIGINS e AUTH_CONSULTA_ORIGINS não podem compartilhar origens em production.",
    ],
  ])("%o → recusada", (env, message) => {
    expect(issuesOf({ ...PROD, ...env })).toContain(message);
  });
});

describe("regras gerais", () => {
  it.each([
    [{ AUTH_VISTORIA_ORIGINS: "*" }, "AUTH_VISTORIA_ORIGINS não aceita curingas; liste as origens explicitamente."],
    [{ AUTH_VISTORIA_ORIGINS: "https://*.exemplo.test" }, "AUTH_VISTORIA_ORIGINS não aceita curingas; liste as origens explicitamente."],
    [{ AUTH_CONSULTA_ORIGINS: "https://exemplo.test/caminho" }, "AUTH_CONSULTA_ORIGINS contém uma origem inválida (use esquema://host[:porta])."],
    [{ AUTH_CONSULTA_ORIGINS: "http://exemplo.test" }, "AUTH_CONSULTA_ORIGINS só aceita http para localhost, 127.0.0.1 ou [::1]."],
    [
      { SESSION_VISTORIA_COOKIE_NAME: "mesmo", SESSION_CONSULTA_COOKIE_NAME: "MESMO" },
      "SESSION_VISTORIA_COOKIE_NAME e SESSION_CONSULTA_COOKIE_NAME devem ser diferentes.",
    ],
    [{ SESSION_VISTORIA_COOKIE_NAME: "nome;inválido" }, "SESSION_VISTORIA_COOKIE_NAME deve ter até 64 caracteres válidos para nome de cookie."],
    [
      { SESSION_CONSULTA_COOKIE_NAME: "__Host-consulta" },
      "SESSION_CONSULTA_COOKIE_NAME com prefixo __Host-/__Secure- exige SESSION_COOKIE_SECURE=true.",
    ],
    [{ SESSION_COOKIE_SAMESITE: "none" }, "SESSION_COOKIE_SAMESITE=none exige SESSION_COOKIE_SECURE=true."],
    [{ SESSION_COOKIE_SAMESITE: "qualquer" }, "SESSION_COOKIE_SAMESITE deve ser lax, strict ou none."],
    [
      { SESSION_VISTORIA_IDLE_TIMEOUT_MS: "7200000", SESSION_VISTORIA_ABSOLUTE_TIMEOUT_MS: "3600000" },
      "SESSION_VISTORIA_IDLE_TIMEOUT_MS não pode ser maior que SESSION_VISTORIA_ABSOLUTE_TIMEOUT_MS.",
    ],
    [{ SESSION_TOUCH_INTERVAL_MS: "1800000" }, "SESSION_TOUCH_INTERVAL_MS deve ser menor que o timeout de inatividade de cada produto."],
    [{ SESSION_CONSULTA_IDLE_TIMEOUT_MS: "1000" }, "SESSION_CONSULTA_IDLE_TIMEOUT_MS deve estar entre 60000 e 86400000."],
  ])("%o → recusada", (env, message) => {
    expect(issuesOf({ NODE_ENV: "test", ...env })).toContain(message);
  });

  it("fora de production, Secure + __Host- é aceito", () => {
    const session = loadConfig({
      NODE_ENV: "development",
      SESSION_COOKIE_SECURE: "true",
      SESSION_VISTORIA_COOKIE_NAME: "__Host-v",
      SESSION_CONSULTA_COOKIE_NAME: "__Host-c",
    }).session;
    expect(session).toMatchObject({ cookieSecure: true, products: { vistoria: { cookieName: "__Host-v" } } });
  });

  it("mensagens não repetem o valor recebido", () => {
    const issues = issuesOf({ NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: "https://segredo-interno.exemplo.test/x" });
    expect(issues.join("\n")).not.toContain("segredo-interno");
  });
});

describe("describeConfig", () => {
  it("resume a sessão sem listar origens", () => {
    const summary = describeConfig(loadConfig({ ...PROD, AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test" }));
    expect(summary.session).toEqual({
      touchIntervalMs: 300_000,
      cookieSameSite: "lax",
      cookieSecure: true,
      products: {
        vistoria: { cookieName: "__Host-torres_vistoria_sid", idleTimeoutMs: 1_800_000, absoluteTimeoutMs: 43_200_000, allowedOrigins: 1 },
        consulta: { cookieName: "__Host-torres_consulta_sid", idleTimeoutMs: 1_800_000, absoluteTimeoutMs: 43_200_000, allowedOrigins: 1 },
      },
    });
    expect(JSON.stringify(summary)).not.toContain("vistoria.exemplo.test");
    expect(JSON.stringify(summary)).not.toContain("www.exemplo.test");
  });
});
