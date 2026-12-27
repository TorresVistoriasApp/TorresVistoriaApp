// @vitest-environment node
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app";
import { loadConfig } from "../../server/src/config/env";
import { Secret } from "../../server/src/config/secret";
import type { BootstrapEnrollmentService } from "../../server/src/modules/auth/mfa/mfa-bootstrap-enrollment-service";
import { encodeBase32 } from "../../server/src/modules/auth/mfa/base32";
import { generateRecoveryCodes } from "../../server/src/modules/auth/mfa/recovery-codes";
import { buildOtpauthUri, generateTotpSecret } from "../../server/src/modules/auth/mfa/totp";
import { generateSessionToken } from "../../server/src/modules/auth/session/session-token";
import { createTorresMfaBootstrapApi } from "@/infra/torres-api";
import { fakeLocalStorage } from "../helpers/fake-browser-storage";

/**
 * Primeiro acesso administrativo — cliente REAL do frontend contra as rotas REAIS do servidor (CSRF, corpo, cookies e
 * resposta), sem PostgreSQL: só o serviço é dublê, com segredo, token e códigos gerados pelas funções de produção.
 */

const ORIGIN = "http://localhost:3000";
const INPUT = { email: "admin@exemplo.test", password: "senha secreta do admin", bootstrapCode: "B".repeat(43) };
const apps: FastifyInstance[] = [];
let disk: Map<string, string>;
beforeEach(() => {
  disk = new Map();
  vi.stubGlobal("localStorage", fakeLocalStorage(disk));
  vi.stubGlobal("sessionStorage", fakeLocalStorage(disk));
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllGlobals();
});

async function setup(origin = ORIGIN) {
  const secret = generateTotpSecret();
  const token = generateSessionToken();
  const codes = generateRecoveryCodes();
  const start = vi.fn<BootstrapEnrollmentService["start"]>(async () => ({
    ok: true,
    challenge: { token, expiresAt: new Date(Date.now() + 5 * 60_000) },
    otpauthUri: new Secret(buildOtpauthUri({ issuer: "Torres Vistoria", accountName: INPUT.email, secret })),
    manualEntryKey: new Secret(encodeBase32(secret, { padding: false })),
  }));
  const confirm = vi.fn<BootstrapEnrollmentService["confirm"]>(async (input) =>
    input.token === token.reveal() && input.code === "123456"
      ? { ok: true, recoveryCodes: new Secret<readonly string[]>(codes), sessionsRevoked: 0 }
      : { ok: false, kind: "invalid", reason: "invalid_code", challengeEnded: false },
  );
  const logs: string[] = [];
  const app = await buildApp({
    config: loadConfig({ NODE_ENV: "test", API_LOG_LEVEL: "info", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" }),
    database: null,
    sessions: null,
    principals: null,
    login: null,
    bootstrapEnrollment: { start, confirm },
    logDestination: { write: (chunk) => void logs.push(chunk) },
  });
  apps.push(app);
  const jar = new Map<string, string>();
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    requests.push({ url, headers });
    const response = await app.inject({
      method: init.method as "POST",
      url,
      headers: { ...headers, origin, ...(jar.size ? { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") } : {}) },
      payload: init.body as string,
    });
    for (const cookie of [response.headers["set-cookie"] ?? []].flat().map(String)) {
      const [name = "", value = ""] = cookie.split("; ")[0]!.split("=");
      if (cookie.includes("Max-Age=0")) jar.delete(name);
      else jar.set(name, value);
    }
    const retry = response.headers["retry-after"];
    return new Response(response.body, { status: response.statusCode, headers: { "content-type": "application/json", ...(retry ? { "retry-after": String(retry) } : {}) } });
  });
  return { api: createTorresMfaBootstrapApi(), start, confirm, codes, token, jar, requests, logs: () => logs.join("") };
}

describe("primeiro acesso: cliente × servidor", () => {
  it("fluxo completo: o contrato confere, nenhuma sessão nasce e nada secreto fica na URL, no aparelho ou no log", async () => {
    const s = await setup();
    const enrollment = await s.api.startMfaBootstrap(INPUT);
    expect(enrollment.otpauthUri).toContain(`secret=${enrollment.manualEntryKey}`);
    expect(enrollment.maxAttempts).toBe(5);
    expect(s.start).toHaveBeenCalledWith(expect.objectContaining(INPUT));
    expect([...s.jar.keys()]).toEqual(["torres_vistoria_mfa_bootstrap"]);

    await expect(s.api.confirmMfaBootstrap("000000")).rejects.toMatchObject({ kind: "unauthorized", code: "MFA_INVALID" });
    expect(await s.api.confirmMfaBootstrap("123456")).toEqual(s.codes);
    expect(s.jar.size).toBe(0); // desafio apagado e nenhum cookie de sessão

    expect(s.requests.map((request) => request.url)).toEqual([
      "/api/v1/vistoria/auth/mfa/bootstrap",
      "/api/v1/vistoria/auth/mfa/bootstrap/confirm",
      "/api/v1/vistoria/auth/mfa/bootstrap/confirm",
    ]);
    for (const { headers } of s.requests) expect(Object.keys(headers).map((name) => name.toLowerCase())).not.toContain("x-torres-session");
    expect(disk.size).toBe(0);
    for (const secret of [INPUT.password, INPUT.bootstrapCode, enrollment.manualEntryKey, s.token.reveal(), ...s.codes]) expect(s.logs()).not.toContain(secret);
  });

  it("recusa genérica, espera e indisponibilidade chegam com o tipo certo", async () => {
    const s = await setup();
    s.start.mockResolvedValueOnce({ ok: false, kind: "invalid", reason: "code_expired" });
    await expect(s.api.startMfaBootstrap(INPUT)).rejects.toMatchObject({ kind: "unauthorized", code: "MFA_BOOTSTRAP_INVALID" });
    s.start.mockResolvedValueOnce({ ok: false, kind: "rate_limited", scope: "bootstrap_challenge_open", retryAfterMs: 90_000 });
    await expect(s.api.startMfaBootstrap(INPUT)).rejects.toMatchObject({ kind: "rate_limited", retryAfterSeconds: 90 });
    s.start.mockResolvedValueOnce({ ok: false, kind: "unavailable", reason: "keys_unavailable" });
    await expect(s.api.startMfaBootstrap(INPUT)).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("origem não permitida: recusado antes do serviço", async () => {
    const s = await setup("https://atacante.example");
    await expect(s.api.startMfaBootstrap(INPUT)).rejects.toMatchObject({ kind: "forbidden" });
    expect(s.start).not.toHaveBeenCalled();
  });

  it("resposta fora do contrato vira erro sem carregar o segredo", async () => {
    const s = await setup();
    s.start.mockResolvedValueOnce({
      ok: true,
      challenge: { token: s.token, expiresAt: new Date(Date.now() + 60_000) },
      otpauthUri: new Secret("https://servico-externo.example/qr?secret=JBSWY3DPEHPK3PXP"),
      manualEntryKey: new Secret("JBSWY3DPEHPK3PXP"),
    });
    const error: unknown = await s.api.startMfaBootstrap(INPUT).catch((reason: unknown) => reason);
    expect(error).toMatchObject({ kind: "invalid_response" });
    const { message, stack, cause } = error as Error;
    expect(JSON.stringify([error, message, stack, String(cause)])).not.toContain("JBSWY3DP");
  });
});
