import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { LOGIN_URL, MFA_VERIFY_URL } from "../../server/src/modules/auth/login/auth.routes.ts";
import type { LoginInput, LoginResult, LoginService } from "../../server/src/modules/auth/login/login-service.ts";
import type { MfaLoginService, MfaLoginVerification, MfaLoginVerifyInput } from "../../server/src/modules/auth/mfa/mfa-login-service.ts";
import { createSessionService } from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.5.2.4 — camada HTTP do login com MFA, pela aplicação real (`buildApp` + `inject`), com os serviços de
 * login e de MFA como dublês: resposta `mfaRequired` sem sessão e com o desafio só no cookie HttpOnly
 * restrito; rota pública de verificação com CSRF, corpo estrito (exatamente um código), respostas genéricas,
 * 429/503 e cookies. A lógica real está em mfa-login.integration.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const json = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const CHALLENGE_COOKIE = "torres_vistoria_mfa";
const SESSION_COOKIE = "torres_vistoria_sid";
const CHALLENGE_TOKEN = "M".repeat(43);

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(options: { mfa?: "stub" | null } = {}) {
  const config = loadConfig(ENV);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });

  let nextLogin: (input: LoginInput) => Promise<LoginResult> = async () => ({ ok: false, kind: "invalid_credentials", reason: "account_not_found" });
  const login: LoginService = { login: vi.fn(async (input: LoginInput) => nextLogin(input)), logout: vi.fn(async () => false) };

  const verifyCalls: MfaLoginVerifyInput[] = [];
  let nextVerify: (input: MfaLoginVerifyInput) => Promise<MfaLoginVerification> = async () => ({
    ok: false,
    kind: "invalid",
    reason: "challenge_not_found",
    challengeEnded: true,
  });
  const mfa: MfaLoginService = {
    available: true,
    issueChallenge: vi.fn(),
    verify: vi.fn(async (input: MfaLoginVerifyInput) => {
      verifyCalls.push(input);
      return nextVerify(input);
    }),
  };

  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig({ ...ENV, API_LOG_LEVEL: "info" }),
    sessions,
    principals: null,
    login,
    mfaLogin: options.mfa === null ? null : mfa,
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);

  async function issued() {
    const account = fake.addAccount();
    const tenant = fake.addTenant("active");
    fake.addMembership(account.id, tenant, "SUPER_ADMIN");
    const created = (await sessions.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    fake.addMembership(account.id, fake.addTenant("active"), "INSPECTOR");
    return (await sessions.switchActiveTenant(created.principal, tenant))!;
  }
  const postVerify = (payload: unknown, headers: Record<string, string> = { ...json, cookie: `${CHALLENGE_COOKIE}=${CHALLENGE_TOKEN}` }) =>
    app.inject({ method: "POST", url: MFA_VERIFY_URL, headers, payload: typeof payload === "string" ? payload : JSON.stringify(payload) });

  return {
    app,
    mfa,
    verifyCalls,
    issued,
    postVerify,
    setLogin: (fn: typeof nextLogin) => void (nextLogin = fn),
    setVerify: (fn: typeof nextVerify) => void (nextVerify = fn),
    output: () => lines.join(""),
  };
}

const setCookies = (headers: Record<string, unknown>) => {
  const value = headers["set-cookie"];
  return value === undefined ? [] : Array.isArray(value) ? value.map(String) : [String(value)];
};

describe("POST /auth/login com MFA ativo", () => {
  it("200 mfaRequired, sem sessão; o token do desafio só no cookie HttpOnly/Strict de Path restrito", async () => {
    const s = await setup();
    const expiresAt = new Date(Date.now() + 5 * 60_000);
    s.setLogin(async () => ({ ok: false, kind: "mfa_required", challenge: { token: new Secret(CHALLENGE_TOKEN), expiresAt }, rehash: "not_needed" }));
    const response = await s.app.inject({ method: "POST", url: LOGIN_URL, headers: json, payload: JSON.stringify({ email: "a@b.c", password: "x" }) });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ authenticated: false, mfaRequired: true, mfaExpiresAt: expiresAt.toISOString() });
    expect(response.body).not.toContain(CHALLENGE_TOKEN);
    const cookies = setCookies(response.headers);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(new RegExp(`^${CHALLENGE_COOKIE}=${CHALLENGE_TOKEN}; Path=/api/v1/vistoria/auth/mfa; HttpOnly; SameSite=Strict; Max-Age=(29\\d|300)$`));
    expect(cookies[0]).not.toContain(SESSION_COOKIE);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(s.output()).toContain('"code":"LOGIN_MFA_REQUIRED"');
    expect(s.output()).not.toContain(CHALLENGE_TOKEN);
  });

  it("MFA ativo sem chaves configuradas → 503 (nunca entra só com a senha)", async () => {
    const s = await setup();
    s.setLogin(async () => ({ ok: false, kind: "unavailable", reason: "mfa_unavailable" }));
    const response = await s.app.inject({ method: "POST", url: LOGIN_URL, headers: json, payload: JSON.stringify({ email: "a@b.c", password: "x" }) });
    expect(response.statusCode).toBe(503);
    expect(setCookies(response.headers)).toEqual([]);
  });
});

describe("POST /auth/mfa/verify", () => {
  it("sucesso: cookie de sessão emitido, cookie do desafio apagado, visão da sessão com mfaVerified", async () => {
    const s = await setup();
    const issued = await s.issued();
    const withMfa = { ...issued, principal: { ...issued.principal, mfaVerifiedAt: new Date() } };
    s.setVerify(async () => ({
      ok: true,
      issued: withMfa,
      identity: { principalType: "TENANT_MEMBER", activeTenantId: issued.principal.activeTenantId!, role: "SUPER_ADMIN", tenantSelectionRequired: false },
      method: "totp",
      previousRevoked: false,
    }));
    const response = await s.postVerify({ code: "123456" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({ authenticated: true, role: "SUPER_ADMIN", mfaVerified: true });
    const cookies = setCookies(response.headers);
    expect(cookies).toContain(`${SESSION_COOKIE}=${issued.token.reveal()}; Path=/; HttpOnly; SameSite=Lax`);
    expect(cookies.some((cookie) => cookie.startsWith(`${CHALLENGE_COOKIE}=; Path=/api/v1/vistoria/auth/mfa;`) && cookie.includes("Max-Age=0"))).toBe(true);
    expect(s.verifyCalls[0]).toMatchObject({ product: "vistoria", token: CHALLENGE_TOKEN, proof: { type: "totp", code: "123456" }, previousToken: null });
    expect(s.output()).toContain('"code":"MFA_LOGIN_SUCCEEDED"');
    expect(s.output()).not.toContain("123456");
    expect(s.output()).not.toContain(CHALLENGE_TOKEN);
  });

  it("código de recuperação e cookie de sessão anterior são repassados; cookie do desafio ausente → token null", async () => {
    const s = await setup();
    await s.postVerify({ recoveryCode: "abcd-efgh" }, { ...json, cookie: `${SESSION_COOKIE}=${"Q".repeat(43)}; ${CHALLENGE_COOKIE}=${CHALLENGE_TOKEN}` });
    expect(s.verifyCalls[0]).toMatchObject({ token: CHALLENGE_TOKEN, proof: { type: "recovery_code", code: "abcd-efgh" }, previousToken: "Q".repeat(43) });
    await s.postVerify({ code: "123456" }, json);
    expect(s.verifyCalls[1]!.token).toBeNull();
  });

  it("TODA falha → o mesmo 401 MFA_INVALID; o cookie do desafio só é apagado quando o desafio acabou", async () => {
    const s = await setup();
    const bodies = new Set<string>();
    const cases: [Extract<MfaLoginVerification, { kind: "invalid" }>, boolean][] = [
      [{ ok: false, kind: "invalid", reason: "challenge_not_found", challengeEnded: true }, true],
      [{ ok: false, kind: "invalid", reason: "challenge_unusable", challengeEnded: true }, true],
      [{ ok: false, kind: "invalid", reason: "invalid_code", challengeEnded: false }, false],
      [{ ok: false, kind: "invalid", reason: "code_already_used", challengeEnded: false }, false],
      [{ ok: false, kind: "invalid", reason: "invalid_code", challengeEnded: true }, true],
      [{ ok: false, kind: "invalid", reason: "factor_unavailable", challengeEnded: true }, true],
      [{ ok: false, kind: "invalid", reason: "account_not_eligible", challengeEnded: true }, true],
    ];
    for (const [result, cleared] of cases) {
      s.setVerify(async () => result);
      const response = await s.postVerify({ code: "000000" });
      expect(response.statusCode).toBe(401);
      const { requestId: _id, ...error } = response.json().error;
      bodies.add(JSON.stringify(error));
      const cookies = setCookies(response.headers);
      expect(cookies.some((cookie) => cookie.startsWith(SESSION_COOKIE))).toBe(false);
      expect(cookies.some((cookie) => cookie.startsWith(`${CHALLENGE_COOKIE}=;`))).toBe(cleared);
      expect(s.output()).toContain(`"reason":"${result.reason}"`);
    }
    expect(bodies.size).toBe(1);
    expect(JSON.parse([...bodies][0]!)).toMatchObject({ code: "MFA_INVALID" });
  });

  it("limite → 429 com Retry-After; chaves ausentes → 503; serviço desligado → 503", async () => {
    const s = await setup();
    s.setVerify(async () => ({ ok: false, kind: "rate_limited", scope: "mfa_account", retryAfterMs: 15 * 60_000 }));
    const limited = await s.postVerify({ code: "123456" });
    expect(limited.statusCode).toBe(429);
    expect(limited.headers["retry-after"]).toBe("900");
    s.setVerify(async () => ({ ok: false, kind: "unavailable", reason: "keys_unavailable" }));
    expect((await s.postVerify({ code: "123456" })).statusCode).toBe(503);
    const off = await setup({ mfa: null });
    expect((await off.postVerify({ code: "123456" })).statusCode).toBe(503);
  });

  it.each([
    ["sem código", {}],
    ["os dois códigos", { code: "123456", recoveryCode: "abcd" }],
    ["campo extra", { code: "123456", extra: 1 }],
    ["código longo demais", { code: "1".repeat(17) }],
    ["recuperação longa demais", { recoveryCode: "a".repeat(65) }],
    ["tipo errado", { code: { valor: "123456" } }],
  ])("corpo inválido (%s) → 400 sem chamar o serviço", async (_label, payload) => {
    const s = await setup();
    const response = await s.postVerify(payload);
    expect(response.statusCode).toBe(400);
    expect(s.verifyCalls).toHaveLength(0);
  });

  it("CSRF: sem Origin confiável ou sem o cabeçalho da aplicação → 403 sem chamar o serviço", async () => {
    const s = await setup();
    const cookie = `${CHALLENGE_COOKIE}=${CHALLENGE_TOKEN}`;
    expect((await s.postVerify({ code: "123456" }, { ...json, origin: "http://evil.test", cookie })).statusCode).toBe(403);
    const { "x-torres-request": _header, ...withoutHeader } = json;
    expect((await s.postVerify({ code: "123456" }, { ...withoutHeader, cookie })).statusCode).toBe(403);
    expect(s.verifyCalls).toHaveLength(0);
  });
});
