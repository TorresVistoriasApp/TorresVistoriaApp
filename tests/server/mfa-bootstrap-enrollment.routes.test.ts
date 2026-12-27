import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import type { BootstrapEnrollmentConfirmation, BootstrapEnrollmentService, BootstrapEnrollmentStart } from "../../server/src/modules/auth/mfa/mfa-bootstrap-enrollment-service.ts";
import { MFA_BOOTSTRAP_CONFIRM_URL, MFA_BOOTSTRAP_START_URL } from "../../server/src/modules/auth/mfa/mfa-bootstrap-enrollment.routes.ts";

/**
 * Primeiro acesso com autorização de bootstrap — camada HTTP, pela aplicação real (`buildApp` + `inject`) e com o serviço
 * dublê: CSRF e origem antes do serviço, corpo estrito, respostas genéricas, cookies, `no-store`, logs sem segredo e
 * nenhuma sessão. As regras estão em mfa-bootstrap-enrollment.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001", API_LOG_LEVEL: "info" };
const json = { origin: ORIGIN, "x-torres-request": "1", "content-type": "application/json" };
const COOKIE = "torres_vistoria_mfa_bootstrap";
const TOKEN = "Q".repeat(43);
const BOOTSTRAP = "B".repeat(43);
const PASSWORD = "senha-do-administrador-99";
const KEY = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";
const URI = `otpauth://totp/Torres:admin@exemplo.test?secret=${KEY}&issuer=Torres`;
const CODES = Array.from({ length: 10 }, (_, i) => `ABCD-EFGH-000${i}`);
const BODY = { email: " Admin@Exemplo.test ", password: PASSWORD, bootstrapCode: BOOTSTRAP };

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(options: { service?: null } = {}) {
  const expiresAt = new Date(Date.now() + 5 * 60_000);
  const start = vi.fn<BootstrapEnrollmentService["start"]>(async () => ({
    ok: true,
    challenge: { token: new Secret(TOKEN), expiresAt },
    otpauthUri: new Secret(URI),
    manualEntryKey: new Secret(KEY),
  }));
  const confirm = vi.fn<BootstrapEnrollmentService["confirm"]>(async () => ({ ok: true, recoveryCodes: new Secret<readonly string[]>(CODES), sessionsRevoked: 0 }));
  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig(ENV),
    sessions: null,
    principals: null,
    login: null,
    mfaLogin: null,
    bootstrapEnrollment: options.service === null ? null : { start, confirm },
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);
  const post = (url: string, payload: unknown, headers: Record<string, string> = json) =>
    app.inject({ method: "POST", url, headers, payload: typeof payload === "string" ? payload : JSON.stringify(payload) });
  return { app, start, confirm, post, expiresAt, logs: () => lines.join("") };
}
const cookiesOf = (headers: Record<string, unknown>) => [headers["set-cookie"] ?? []].flat().map(String);
const withCookie = { ...json, cookie: `${COOKIE}=${TOKEN}` };

describe("POST /auth/mfa/bootstrap", () => {
  it("200: segredo só no corpo, desafio só no cookie HttpOnly/Strict restrito a estas rotas, sem cache e sem sessão", async () => {
    const s = await setup();
    const response = await s.post(MFA_BOOTSTRAP_START_URL, BODY);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ enrollment: { otpauthUri: URI, manualEntryKey: KEY, expiresAt: s.expiresAt.toISOString(), maxAttempts: 5 } });
    expect(response.body).not.toContain(TOKEN);
    expect(response.headers["cache-control"]).toBe("no-store");
    const cookies = cookiesOf(response.headers);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(new RegExp(`^${COOKIE}=${TOKEN}; Path=/api/v1/vistoria/auth/mfa/bootstrap; HttpOnly; SameSite=Strict; Max-Age=(29\\d|300)$`));
    expect(s.start).toHaveBeenCalledWith(expect.objectContaining({ email: "admin@exemplo.test", password: PASSWORD, bootstrapCode: BOOTSTRAP }));
  });

  it("toda recusa tem a MESMA resposta, sem cookie; o motivo só no log", async () => {
    const bodies = new Set<string>();
    for (const reason of [
      "invalid_credentials",
      "account_inactive",
      "account_locked",
      "already_enrolled",
      "code_not_found",
      "code_of_another_account",
      "code_consumed",
      "code_revoked",
      "code_expired",
      "challenge_refused",
    ] as const) {
      const s = await setup();
      s.start.mockResolvedValue({ ok: false, kind: "invalid", reason } satisfies BootstrapEnrollmentStart);
      const response = await s.post(MFA_BOOTSTRAP_START_URL, BODY);
      expect(response.statusCode).toBe(401);
      expect(cookiesOf(response.headers)).toEqual([]);
      const { requestId, ...error } = (response.json() as { error: { requestId?: string } & Record<string, unknown> }).error;
      void requestId;
      bodies.add(JSON.stringify(error));
      expect(response.body).not.toContain(reason);
      expect(s.logs()).toContain(`"reason":"${reason}"`);
    }
    expect(bodies.size).toBe(1);
    expect([...bodies][0]).toContain("MFA_BOOTSTRAP_INVALID");
  });

  it("limite → 429 com Retry-After; indisponível ou sem banco → 503", async () => {
    const s = await setup();
    s.start.mockResolvedValue({ ok: false, kind: "rate_limited", scope: "bootstrap_challenge_open", retryAfterMs: 90_500 });
    const limited = await s.post(MFA_BOOTSTRAP_START_URL, BODY);
    expect([limited.statusCode, limited.headers["retry-after"]]).toEqual([429, "91"]);
    expect(limited.body).not.toContain("bootstrap_challenge_open");
    s.start.mockResolvedValue({ ok: false, kind: "unavailable", reason: "keys_unavailable" });
    const down = await s.post(MFA_BOOTSTRAP_START_URL, BODY);
    expect(down.statusCode).toBe(503);
    expect(down.body).not.toContain("keys_unavailable");
    const none = await setup({ service: null });
    expect((await none.post(MFA_BOOTSTRAP_START_URL, BODY)).statusCode).toBe(503);
    expect((await none.post(MFA_BOOTSTRAP_CONFIRM_URL, { code: "123456" })).statusCode).toBe(503);
  });

  it.each([
    ["campo a mais (conta escolhida pelo cliente)", { ...BODY, accountId: "x" }],
    ["sem código", { email: BODY.email, password: PASSWORD }],
    ["código enorme", { ...BODY, bootstrapCode: "x".repeat(129) }],
    ["e-mail inválido", { ...BODY, email: "sem-arroba" }],
    ["senha não textual", { ...BODY, password: { valor: PASSWORD } }],
  ])("%s → 400 sem chegar ao serviço nem devolver o que foi enviado", async (_label, payload) => {
    const s = await setup();
    const response = await s.post(MFA_BOOTSTRAP_START_URL, payload);
    expect(response.statusCode).toBe(400);
    expect(s.start).not.toHaveBeenCalled();
    expect(response.body).not.toMatch(new RegExp(`${PASSWORD}|${BOOTSTRAP}`));
  });
});

describe("POST /auth/mfa/bootstrap/confirm", () => {
  it("200: os códigos uma vez, cookie do desafio apagado, nenhum cookie de sessão", async () => {
    const s = await setup();
    const response = await s.post(MFA_BOOTSTRAP_CONFIRM_URL, { code: "123456" }, withCookie);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ recoveryCodes: CODES });
    expect(response.headers["cache-control"]).toBe("no-store");
    const cookies = cookiesOf(response.headers);
    expect(cookies).toHaveLength(1);
    expect(cookies[0]).toMatch(new RegExp(`^${COOKIE}=; Path=/api/v1/vistoria/auth/mfa/bootstrap;.*Max-Age=0`));
    expect(s.confirm).toHaveBeenCalledWith(expect.objectContaining({ token: TOKEN, code: "123456" }));
  });

  it("toda recusa tem a MESMA resposta; o cookie só sai quando o desafio acabou", async () => {
    const bodies = new Set<string>();
    for (const [reason, challengeEnded] of [
      ["invalid_code", false],
      ["invalid_code", true],
      ["challenge_not_found", true],
      ["challenge_unusable", true],
      ["account_not_eligible", true],
      ["already_enrolled", true],
      ["enrollment_expired", true],
    ] as const) {
      const s = await setup();
      s.confirm.mockResolvedValue({ ok: false, kind: "invalid", reason, challengeEnded } satisfies BootstrapEnrollmentConfirmation);
      const response = await s.post(MFA_BOOTSTRAP_CONFIRM_URL, { code: "123456" }, withCookie);
      expect(response.statusCode).toBe(401);
      expect(cookiesOf(response.headers)).toHaveLength(challengeEnded ? 1 : 0);
      const { requestId, ...error } = (response.json() as { error: { requestId?: string } & Record<string, unknown> }).error;
      void requestId;
      bodies.add(JSON.stringify(error));
    }
    expect(bodies.size).toBe(1);
  });

  it("sem cookie, ou com o cookie do segundo fator do login: o serviço recebe `null`", async () => {
    const s = await setup();
    await s.post(MFA_BOOTSTRAP_CONFIRM_URL, { code: "123456" });
    await s.post(MFA_BOOTSTRAP_CONFIRM_URL, { code: "123456" }, { ...json, cookie: `torres_vistoria_mfa=${TOKEN}` });
    expect(s.confirm.mock.calls.map(([input]) => input.token)).toEqual([null, null]);
  });
});

describe("as duas rotas", () => {
  const routes = [
    ["início", MFA_BOOTSTRAP_START_URL, BODY],
    ["confirmação", MFA_BOOTSTRAP_CONFIRM_URL, { code: "123456" }],
  ] as const;

  it.each(routes)("%s: sem cabeçalho CSRF, sem origem ou de origem não permitida → 403 antes do serviço", async (_label, url, payload) => {
    const s = await setup();
    const { "x-torres-request": _csrf, ...noCsrf } = withCookie;
    const { origin: _origin, ...noOrigin } = withCookie;
    void _csrf;
    void _origin;
    for (const headers of [noCsrf, noOrigin, { ...withCookie, origin: "https://atacante.example" }, { ...withCookie, origin: "http://localhost:3001" }]) {
      const response = await s.post(url, payload, headers);
      expect(response.statusCode).toBe(403);
      expect(cookiesOf(response.headers)).toEqual([]);
    }
    expect(s.start).not.toHaveBeenCalled();
    expect(s.confirm).not.toHaveBeenCalled();
  });

  it.each(routes)("%s: só POST com corpo JSON; nada pela URL", async (_label, url, payload) => {
    const s = await setup();
    expect((await s.app.inject({ method: "GET", url })).statusCode).toBe(404);
    const query = new URLSearchParams(payload as Record<string, string>).toString();
    const response = await s.app.inject({ method: "POST", url: `${url}?${query}`, headers: json, payload: "{}" });
    expect(response.statusCode).toBe(400);
    expect(s.start).not.toHaveBeenCalled();
    expect(s.confirm).not.toHaveBeenCalled();
  });

  it("logs do fluxo inteiro, inclusive falha inesperada, sem senha, código, token, segredo ou códigos de recuperação", async () => {
    const s = await setup();
    await s.post(MFA_BOOTSTRAP_START_URL, BODY);
    await s.post(MFA_BOOTSTRAP_CONFIRM_URL, { code: "918273" }, withCookie);
    s.start.mockRejectedValue(new Error("falha inesperada"));
    s.confirm.mockRejectedValue(new Error("falha inesperada"));
    for (const response of [await s.post(MFA_BOOTSTRAP_START_URL, BODY), await s.post(MFA_BOOTSTRAP_CONFIRM_URL, { code: "918273" }, withCookie)]) {
      expect(response.statusCode).toBe(500);
      expect(response.body).not.toContain("falha inesperada");
      expect(cookiesOf(response.headers)).toEqual([]);
    }
    const logs = s.logs();
    for (const code of ["MFA_BOOTSTRAP_STARTED", "MFA_BOOTSTRAP_COMPLETED"]) expect(logs).toContain(`"code":"${code}"`);
    for (const secret of [PASSWORD, BOOTSTRAP, TOKEN, KEY, "otpauth", "918273", "admin@exemplo.test", ...CODES]) expect(logs.toLowerCase()).not.toContain(secret.toLowerCase());
  });
});
