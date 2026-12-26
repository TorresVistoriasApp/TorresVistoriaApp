import { describe, expect, it } from "vitest";
import { loadConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import {
  readSessionCookie,
  serializeExpiredSessionCookie,
  serializeSessionCookie,
  sessionCookieProfile,
  type SessionCookieProfile,
} from "../../server/src/modules/auth/http/session-cookie.ts";
import { generateSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";

/** P1.3.3B — cookies de sessão próprios. */

const FAKE_DB_URL = "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste";
const prodConfig = () =>
  loadConfig({
    NODE_ENV: "production",
    ...PRODUCTION_REQUIRED,
    DATABASE_TLS: "verify",
    DATABASE_URL: FAKE_DB_URL,
    AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
    AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
    // Obrigatória em production desde a P1.4.1 (chave fictícia de teste).
    AUTH_RATE_LIMIT_HMAC_KEY: "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx",
  }).session;
const devConfig = () => loadConfig({ NODE_ENV: "development" }).session;
const tokenA = generateSessionToken();
const tokenB = generateSessionToken();

function attributesOf(header: string) {
  const [pair, ...attrs] = header.split("; ");
  return { pair: pair!, attrs };
}

describe("escrita", () => {
  it("production: __Host-, HttpOnly, Secure, SameSite=Lax, Path=/, sem Domain/Max-Age/Expires", () => {
    const profile = sessionCookieProfile(prodConfig(), "vistoria");
    const header = serializeSessionCookie(profile, tokenA);
    expect(header).toBe(`__Host-torres_vistoria_sid=${tokenA.reveal()}; Path=/; HttpOnly; SameSite=Lax; Secure`);
    const { attrs } = attributesOf(header);
    expect(attrs).toEqual(["Path=/", "HttpOnly", "SameSite=Lax", "Secure"]);
    expect(header).not.toMatch(/Domain|Max-Age|Expires/i);
  });

  it("development: sem __Host- e sem Secure (localhost sem HTTPS), demais atributos iguais", () => {
    const header = serializeSessionCookie(sessionCookieProfile(devConfig(), "consulta"), tokenA);
    expect(header).toBe(`torres_consulta_sid=${tokenA.reveal()}; Path=/; HttpOnly; SameSite=Lax`);
  });

  it("nomes distintos por produto", () => {
    const config = prodConfig();
    expect(sessionCookieProfile(config, "vistoria").name).toBe("__Host-torres_vistoria_sid");
    expect(sessionCookieProfile(config, "consulta").name).toBe("__Host-torres_consulta_sid");
  });

  it("exclusão: mesmos atributos, valor vazio e expiração imediata", () => {
    const profile = sessionCookieProfile(prodConfig(), "vistoria");
    expect(serializeExpiredSessionCookie(profile)).toBe(
      "__Host-torres_vistoria_sid=; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    );
    expect(serializeExpiredSessionCookie(profile)).not.toMatch(/Domain/i);
  });

  it("recusa combinações que o navegador rejeitaria ou valores inválidos", () => {
    const base: SessionCookieProfile = { name: "__Host-x", secure: false, sameSite: "lax" };
    expect(() => serializeSessionCookie(base, tokenA)).toThrow(/Secure/);
    expect(() => serializeSessionCookie({ name: "x", secure: false, sameSite: "none" }, tokenA)).toThrow(/Secure/);
    expect(() => serializeSessionCookie({ name: "nome inválido", secure: true, sameSite: "lax" }, tokenA)).toThrow();
    expect(() => serializeSessionCookie({ name: "x", secure: true, sameSite: "lax" }, new Secret("a;b"))).toThrow();
  });
});

describe("leitura", () => {
  const name = "__Host-torres_vistoria_sid";
  const other = "__Host-torres_consulta_sid";

  it("ausente quando não há cabeçalho ou o nome não aparece", () => {
    expect(readSessionCookie(undefined, name)).toEqual({ status: "absent" });
    expect(readSessionCookie("", name)).toEqual({ status: "absent" });
    expect(readSessionCookie(`outro=1; ${other}=${tokenA.reveal()}`, name)).toEqual({ status: "absent" });
  });

  it("lê o cookie do produto, com cookies dos dois produtos simultâneos", () => {
    const header = `tema=escuro; ${name}=${tokenA.reveal()}; ${other}=${tokenB.reveal()}`;
    expect(readSessionCookie(header, name)).toEqual({ status: "present", token: tokenA.reveal() });
    expect(readSessionCookie(header, other)).toEqual({ status: "present", token: tokenB.reveal() });
  });

  it("nome duplicado é recusado (mesmo com valores válidos)", () => {
    expect(readSessionCookie(`${name}=${tokenA.reveal()}; ${name}=${tokenB.reveal()}`, name)).toEqual({
      status: "duplicate",
    });
    // Cabeçalhos repetidos (lista) também.
    expect(readSessionCookie([`${name}=${tokenA.reveal()}`, `${name}=${tokenA.reveal()}`], name)).toEqual({
      status: "duplicate",
    });
  });

  it("valor malformado é recusado", () => {
    for (const value of ["", "abc", `"${tokenA.reveal()}"`, `${tokenA.reveal()}=`, `${tokenA.reveal()}x`]) {
      expect(readSessionCookie(`${name}=${value}`, name), value).toEqual({ status: "malformed" });
    }
  });

  it("comparação exata do nome: prefixo, caixa ou sufixo diferentes não contam", () => {
    for (const fake of ["torres_vistoria_sid", "__host-torres_vistoria_sid", `${name}x`, ` x${name}`]) {
      expect(readSessionCookie(`${fake}=${tokenA.reveal()}`, name), fake).toEqual({ status: "absent" });
    }
  });

  it("espaços em volta são tolerados; pares sem '=' são ignorados", () => {
    expect(readSessionCookie(`  flag ;   ${name} =  ${tokenA.reveal()}  `, name)).toEqual({
      status: "present",
      token: tokenA.reveal(),
    });
  });
});
