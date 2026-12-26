import { createHash, createHmac } from "node:crypto";
import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { ConfigError, describeConfig, loadConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import {
  ATTEMPT_KEY_PURPOSES,
  createAttemptKeys,
  ephemeralAttemptKey,
  normalizeClientIp,
} from "../../server/src/modules/auth/login/attempt-keys.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";

/**
 * P1.4.1 — identificadores HMAC de e-mail e IP (limites de login e auditoria)
 * e a configuração AUTH_RATE_LIMIT_HMAC_KEY.
 */

/** Chave determinística de TESTE (nunca usada fora dos testes). */
const TEST_KEY = new Secret(Buffer.from("chave-ficticia-de-teste-hmac-login-p141"));
const OTHER_KEY = new Secret(Buffer.from("outra-chave-ficticia-de-teste-hmac-p141"));
const TEST_KEY_TEXT = "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx";

const FAKE_DB_URL = "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste";
const PROD = {
  NODE_ENV: "production",
  ...PRODUCTION_REQUIRED,
  DATABASE_TLS: "verify",
  DATABASE_URL: FAKE_DB_URL,
  AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
  AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
};

function issuesOf(source: Record<string, string>): string[] {
  try {
    loadConfig(source);
  } catch (error) {
    expect(error).toBeInstanceOf(ConfigError);
    return (error as ConfigError).issues;
  }
  throw new Error("Configuração deveria ter sido recusada.");
}

describe("HMAC com separação de finalidade", () => {
  const keys = createAttemptKeys(TEST_KEY);

  it("determinístico: mesma chave e mesmo valor → mesmo identificador de 32 bytes", () => {
    const again = createAttemptKeys(TEST_KEY);
    expect(keys.loginEmail("ana@exemplo.test")).toEqual(again.loginEmail("ana@exemplo.test"));
    expect(keys.loginIp("192.0.2.10")).toEqual(again.loginIp("192.0.2.10"));
    expect(keys.loginEmail("ana@exemplo.test")).toHaveLength(32);
  });

  it("finalidades distintas nunca coincidem para o mesmo texto (e-mail × IP × auditoria)", () => {
    const value = "192.0.2.10";
    const email = keys.loginEmail(value).toString("hex");
    const ip = keys.loginIp(value).toString("hex");
    const audit = keys.auditIp(value).toString("hex");
    expect(new Set([email, ip, audit]).size).toBe(3);
  });

  it("não é hash simples nem HMAC direto com a chave mestra", () => {
    const value = "ana@exemplo.test";
    const id = keys.loginEmail(value);
    expect(id).not.toEqual(createHash("sha256").update(value).digest());
    expect(id).not.toEqual(createHmac("sha256", TEST_KEY.reveal()).update(value).digest());
  });

  it("chaves diferentes → identificadores diferentes (outro ambiente não correlaciona)", () => {
    expect(createAttemptKeys(OTHER_KEY).loginEmail("ana@exemplo.test")).not.toEqual(keys.loginEmail("ana@exemplo.test"));
  });

  it("valores diferentes → identificadores diferentes", () => {
    expect(keys.loginEmail("ana@exemplo.test")).not.toEqual(keys.loginEmail("bia@exemplo.test"));
  });

  it("IP é normalizado antes do HMAC: mesma /64 IPv6 e IPv4 mapeado contam juntos", () => {
    expect(keys.loginIp("2001:db8:1:2:aaaa::1")).toEqual(keys.loginIp("2001:db8:1:2:bbbb::2"));
    expect(keys.loginIp("::ffff:192.0.2.10")).toEqual(keys.loginIp("192.0.2.10"));
    expect(keys.loginIp("2001:db8:1:3::1")).not.toEqual(keys.loginIp("2001:db8:1:2::1"));
  });

  it("chave mestra curta é recusada; as finalidades são fixas (P1.5.2.3: + mfa_account e mfa_ip)", () => {
    expect(() => createAttemptKeys(new Secret(Buffer.alloc(16, 1)))).toThrow(RangeError);
    expect(ATTEMPT_KEY_PURPOSES).toEqual(["login_email", "login_ip", "audit_ip", "mfa_account", "mfa_ip", "audit_user_agent"]);
    // P1.5.2.4: hash do User-Agent só para auditoria (D10); ausente ou vazio → null.
    expect(keys.auditUserAgent("Mozilla/5.0")).toHaveLength(32);
    expect(keys.auditUserAgent("Mozilla/5.0")).not.toEqual(keys.auditIp("Mozilla/5.0"));
    expect(keys.auditUserAgent(undefined)).toBeNull();
    expect(keys.auditUserAgent("  ")).toBeNull();
  });

  it("MFA (P1.5.2.3): subchaves próprias, que não coincidem com as do login nem da auditoria", () => {
    const ip = "192.0.2.10";
    const account = "0b6c6f2e-8f6a-4f3e-9c1d-2a7b5e4d3c21";
    const all = [keys.loginIp(ip), keys.auditIp(ip), keys.mfaIp(ip), keys.loginEmail(account), keys.mfaAccount(account)].map((key) =>
      key.toString("hex"),
    );
    expect(new Set(all).size).toBe(all.length);
    // Conta normalizada em minúsculas; IP com o mesmo critério do login.
    expect(keys.mfaAccount(account.toUpperCase())).toEqual(keys.mfaAccount(account));
    expect(keys.mfaIp("::ffff:192.0.2.10")).toEqual(keys.mfaIp(ip));
    expect(keys.mfaAccount(account)).toHaveLength(32);
  });

  it("chave efêmera: 32 bytes aleatórios e mascarada em logs", () => {
    const a = ephemeralAttemptKey();
    const b = ephemeralAttemptKey();
    expect(a.reveal()).toHaveLength(32);
    expect(a.reveal()).not.toEqual(b.reveal());
    expect(JSON.stringify({ a })).not.toContain(a.reveal().toString("base64"));
    expect(inspect(a)).toBe("[REDACTED]");
  });
});

describe("normalizeClientIp", () => {
  it.each([
    ["192.0.2.10", "192.0.2.10"],
    [" 192.0.2.10 ", "192.0.2.10"],
    ["::ffff:192.0.2.10", "192.0.2.10"],
    ["::ffff:c000:20a", "192.0.2.10"],
    ["2001:db8::1", "2001:db8:0:0::/64"],
    ["2001:DB8:0001:0002:0003:0004:0005:0006", "2001:db8:1:2::/64"],
    ["fe80::1%eth0", "fe80:0:0:0::/64"],
    ["::1", "0:0:0:0::/64"],
    ["", "unknown"],
    [undefined, "unknown"],
    ["não é ip", "unknown"],
    ["2001:db8::1::2", "unknown"],
  ])("%s → %s", (input, expected) => {
    expect(normalizeClientIp(input)).toBe(expected);
  });
});

describe("AUTH_RATE_LIMIT_HMAC_KEY e limites de login (configuração)", () => {
  it("production sem a chave: a aplicação NÃO inicializa", () => {
    expect(issuesOf(PROD)).toContain("AUTH_RATE_LIMIT_HMAC_KEY é obrigatória em production.");
  });

  it("production com chave válida: carregada como Secret (bytes decodificados)", () => {
    const config = loadConfig({ ...PROD, AUTH_RATE_LIMIT_HMAC_KEY: TEST_KEY_TEXT });
    expect(config.login.rateLimitHmacKey).toBeInstanceOf(Secret);
    expect(config.login.rateLimitHmacKey!.reveal()).toEqual(TEST_KEY.reveal());
  });

  it.each([
    ["curta demais", "c2hvcnQ"],
    ["não é base64", "isto não é base64 de jeito nenhum!!!!!!!!!!!!!!"],
    ["todos os bytes iguais", Buffer.alloc(32, 7).toString("base64")],
  ])("chave %s é recusada sem repetir o valor na mensagem", (_label, value) => {
    const issues = issuesOf({ ...PROD, AUTH_RATE_LIMIT_HMAC_KEY: value });
    expect(issues.some((issue) => issue.startsWith("AUTH_RATE_LIMIT_HMAC_KEY"))).toBe(true);
    expect(issues.join("\n")).not.toContain(value);
  });

  it("chave inválida também é recusada fora de production (nunca ignorada em silêncio)", () => {
    expect(issuesOf({ NODE_ENV: "development", AUTH_RATE_LIMIT_HMAC_KEY: "c2hvcnQ" })[0]).toMatch(/^AUTH_RATE_LIMIT_HMAC_KEY/);
  });

  it("fora de production sem a chave: null (a aplicação usa chave aleatória do processo)", () => {
    expect(loadConfig({ NODE_ENV: "development" }).login.rateLimitHmacKey).toBeNull();
    expect(loadConfig({ NODE_ENV: "test" }).login.rateLimitHmacKey).toBeNull();
  });

  it("aceita base64 e base64url", () => {
    const bytes = Buffer.from("0123456789abcdef0123456789abcdef-_?>");
    for (const text of [bytes.toString("base64"), bytes.toString("base64url")]) {
      expect(loadConfig({ NODE_ENV: "test", AUTH_RATE_LIMIT_HMAC_KEY: text }).login.rateLimitHmacKey!.reveal()).toEqual(bytes);
    }
  });

  it("limites: padrões 10 por e-mail, 50 por IP, janela de 15 min; valores fora da faixa recusados", () => {
    expect(loadConfig({ NODE_ENV: "test" }).login).toMatchObject({ emailMax: 10, ipMax: 50, windowMs: 900_000 });
    expect(loadConfig({ NODE_ENV: "test", AUTH_LOGIN_EMAIL_MAX: "3", AUTH_LOGIN_IP_MAX: "7", AUTH_LOGIN_WINDOW_MS: "60000" }).login).toMatchObject({
      emailMax: 3,
      ipMax: 7,
      windowMs: 60_000,
    });
    expect(issuesOf({ NODE_ENV: "test", AUTH_LOGIN_EMAIL_MAX: "0" })[0]).toMatch(/^AUTH_LOGIN_EMAIL_MAX/);
    expect(issuesOf({ NODE_ENV: "test", AUTH_LOGIN_WINDOW_MS: "1000" })[0]).toMatch(/^AUTH_LOGIN_WINDOW_MS/);
  });

  it("describeConfig nunca expõe a chave (nem tamanho)", () => {
    const config = loadConfig({ ...PROD, AUTH_RATE_LIMIT_HMAC_KEY: TEST_KEY_TEXT });
    const text = JSON.stringify(describeConfig(config)) + inspect(config, { depth: 10 }) + JSON.stringify(config);
    expect(text).not.toContain(TEST_KEY_TEXT);
    expect(text).not.toContain(TEST_KEY.reveal().toString("hex"));
    expect(describeConfig(config).login).toEqual({ rateLimitHmacKey: "configured", emailMax: 10, ipMax: 50, windowMs: 900_000 });
    expect(describeConfig(loadConfig({ NODE_ENV: "test" })).login.rateLimitHmacKey).toBe("ephemeral");
  });
});
