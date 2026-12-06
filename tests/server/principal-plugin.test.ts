import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { DatabaseUnavailableError } from "../../server/src/infra/database/postgres.ts";
import { requirePrincipal, requireSession } from "../../server/src/modules/auth/auth-plugin.ts";
import type {
  PrincipalLoader,
  PrincipalResolution,
} from "../../server/src/modules/auth/principal/load-principal.ts";
import {
  createSessionService,
  type IssuedSession,
  type SessionPrincipal,
} from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.3.4D — `requirePrincipal` pela aplicação real (app.inject): sessão do
 * mecanismo existente (banco falso em memória) + resolução de identidade
 * controlada pelo teste. As regras de identidade em si ficam em
 * load-principal.test.ts.
 */

const VISTORIA_ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: VISTORIA_ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const SESSION_ONLY = { reason: "teste de rota que exige só sessão" };
// P1.3.5.1: rota empresarial declara os papéis; allowlist mista não é mais aceita.
const MEMBER_ROUTE = { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } as const;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(options: { principals?: PrincipalLoader | null; env?: Record<string, string> } = {}) {
  const config = loadConfig({ ...ENV, ...options.env });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const answers: Array<PrincipalResolution | Error> = [];
  const loadPrincipal = vi.fn(async (_session: SessionPrincipal): Promise<PrincipalResolution> => {
    const next = answers.shift() ?? { ok: false, reason: "membership_not_found" };
    if (next instanceof Error) throw next;
    return next;
  });
  const principals = options.principals === undefined ? { loadPrincipal } : options.principals;
  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig({ ...ENV, API_LOG_LEVEL: "info", ...options.env }),
    sessions,
    principals,
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);

  app.get("/api/v1/vistoria/identidade", { config: { auth: { requirePrincipal: MEMBER_ROUTE } } }, async (request) => ({
    principal: requirePrincipal(request),
    sessionId: request.auth.session?.sessionId,
  }));
  app.post("/api/v1/vistoria/identidade", { config: { auth: { requirePrincipal: MEMBER_ROUTE } } }, async (request) => ({
    principal: requirePrincipal(request),
  }));
  app.get("/api/v1/vistoria/so-sessao", { config: { auth: { requireSession: SESSION_ONLY } } }, async (request) => ({
    accountId: requireSession(request).accountId,
    principal: request.auth.principal,
  }));
  app.get("/api/v1/vistoria/so-sessao-exige-principal", { config: { auth: { requireSession: SESSION_ONLY } } }, async (request) =>
    requirePrincipal(request),
  );
  app.get("/api/v1/vistoria/publico", { config: { auth: { public: { reason: "rota pública de teste" } } } }, async (request) => ({ session: request.auth.session, principal: request.auth.principal }));

  const login = async (principalType: "TENANT_MEMBER" | "PLATFORM_ADMIN" | "PENDING_INSPECTOR" = "TENANT_MEMBER") =>
    (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType })) as IssuedSession;
  const cookieOf = (issued: IssuedSession) => `${COOKIE}=${issued.token.reveal()}`;

  return { app, fake, sessions, login, cookieOf, answers, loadPrincipal, output: () => lines.join("") };
}

const member = (session: SessionPrincipal): PrincipalResolution => ({
  ok: true,
  principal: {
    type: "TENANT_MEMBER",
    accountId: session.accountId,
    sessionId: session.sessionId,
    tenantId: "00000000-0000-4000-8000-0000000000b1",
    membershipId: "00000000-0000-4000-8000-0000000000d1",
    role: "INSPECTOR",
  },
});

describe("requirePrincipal", () => {
  it("sessão válida + identidade comprovada → 200; principal separado dos dados da sessão", async () => {
    const { app, login, cookieOf, answers, loadPrincipal } = await setup();
    const issued = await login();
    const resolution = member(issued.principal);
    answers.push(resolution);

    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/identidade", headers: { cookie: cookieOf(issued) } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      principal: resolution.ok ? resolution.principal : null,
      sessionId: issued.principal.sessionId,
    });
    // O loader recebe a sessão validada pelo mecanismo existente.
    expect(loadPrincipal).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: issued.principal.sessionId, product: "vistoria" }));
    // O principal não carrega dados brutos da sessão.
    expect(Object.keys(response.json().principal).sort()).toEqual(["accountId", "membershipId", "role", "sessionId", "tenantId", "type"]);
  });

  it("identidade recusada → 401 genérico, motivo só no log, cookie de sessão preservado", async () => {
    const { app, login, cookieOf, answers, output } = await setup();
    const issued = await login();
    answers.push({ ok: false, reason: "tenant_inactive" });

    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/identidade", headers: { cookie: cookieOf(issued) } });
    expect(response.statusCode).toBe(401);
    expect(response.body).not.toContain("tenant_inactive");
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(output()).toContain('"code":"PRINCIPAL_REJECTED"');
    expect(output()).toContain('"reason":"tenant_inactive"');
  });

  it.each(["PENDING_INSPECTOR", "PLATFORM_ADMIN"] as const)(
    "o tipo declarado na sessão (%s) não basta: quem decide é o loader",
    async (type) => {
      const { app, login, cookieOf, answers } = await setup();
      const issued = await login(type);
      answers.push({ ok: false, reason: type === "PENDING_INSPECTOR" ? "unsupported_principal_type" : "not_platform_admin" });
      const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/identidade", headers: { cookie: cookieOf(issued) } });
      expect(response.statusCode).toBe(401);
    },
  );

  it("revalida A CADA requisição: revogação vale na seguinte", async () => {
    const { app, login, cookieOf, answers, loadPrincipal } = await setup();
    const issued = await login();
    answers.push(member(issued.principal), { ok: false, reason: "membership_inactive" });
    const request = () => app.inject({ method: "GET", url: "/api/v1/vistoria/identidade", headers: { cookie: cookieOf(issued) } });
    expect((await request()).statusCode).toBe(200);
    expect((await request()).statusCode).toBe(401);
    expect(loadPrincipal).toHaveBeenCalledTimes(2);
  });

  it("falha do banco no loader → 503 seguro, sem identidade", async () => {
    const { app, login, cookieOf, answers } = await setup();
    const issued = await login();
    answers.push(new DatabaseUnavailableError("timeout"));
    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/identidade", headers: { cookie: cookieOf(issued) } });
    expect(response.statusCode).toBe(503);
  });

  it("sem cookie ou com sessão inválida → 401 antes de consultar identidade", async () => {
    const { app, loadPrincipal } = await setup();
    expect((await app.inject({ method: "GET", url: "/api/v1/vistoria/identidade" })).statusCode).toBe(401);
    const forged = await app.inject({
      method: "GET",
      url: "/api/v1/vistoria/identidade",
      headers: { cookie: `${COOKIE}=${"A".repeat(43)}` },
    });
    expect(forged.statusCode).toBe(401);
    expect(loadPrincipal).not.toHaveBeenCalled();
  });

  it("CSRF continua antes de tudo: POST sem cabeçalhos → 403, sem sessão nem identidade", async () => {
    const { app, login, cookieOf, loadPrincipal } = await setup();
    const issued = await login();
    const response = await app.inject({ method: "POST", url: "/api/v1/vistoria/identidade", headers: { cookie: cookieOf(issued) } });
    expect(response.statusCode).toBe(403);
    expect(loadPrincipal).not.toHaveBeenCalled();
  });

  it("sem banco (loader ausente) → 503", async () => {
    const { app, login, cookieOf } = await setup({ principals: null });
    const issued = await login();
    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/identidade", headers: { cookie: cookieOf(issued) } });
    expect(response.statusCode).toBe(503);
  });
});

describe("rotas que ainda não exigem identidade de negócio", () => {
  it("requireSession sozinho: sessão resolvida, identidade NÃO consultada, principal nulo", async () => {
    const { app, login, cookieOf, loadPrincipal } = await setup();
    const issued = await login();
    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/so-sessao", headers: { cookie: cookieOf(issued) } });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ accountId: issued.principal.accountId, principal: null });
    expect(loadPrincipal).not.toHaveBeenCalled();
  });

  it("requirePrincipal() numa rota só com requireSession → 401 (nunca usa a sessão como identidade)", async () => {
    const { app, login, cookieOf } = await setup();
    const issued = await login();
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/vistoria/so-sessao-exige-principal",
      headers: { cookie: cookieOf(issued) },
    });
    expect(response.statusCode).toBe(401);
  });

  it("rota pública: nada é resolvido", async () => {
    const { app, loadPrincipal } = await setup();
    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/publico" });
    expect(response.json()).toEqual({ session: null, principal: null });
    expect(loadPrincipal).not.toHaveBeenCalled();
  });
});

describe("validação da configuração (falha na inicialização)", () => {
  async function registrationError(register: (app: FastifyInstance) => void): Promise<unknown> {
    const app = await buildApp({ config: loadConfig(ENV) });
    apps.push(app);
    try {
      register(app);
      await app.ready();
    } catch (error) {
      return error;
    }
    return null;
  }

  it.each<[string, (app: FastifyInstance) => unknown, RegExp]>([
    [
      "requirePrincipal no consulta (CUSTOMER sem fonte autoritativa)",
      (app) => app.get("/api/v1/consulta/me", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"] } } } }, async () => ({})),
      /requirePrincipal ainda não é suportado no produto consulta/,
    ],
    [
      "requirePrincipal sem produto",
      (app) => app.get("/api/v1/outros/me", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"] } } } }, async () => ({})),
      /requirePrincipal exige uma rota sob/,
    ],
  ])("%s → recusada", async (_label, register, message) => {
    const error = await registrationError(register);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(message);
  });

  it("isenção de CSRF com requirePrincipal → recusada", async () => {
    const error = await registrationError((app) =>
      app.post(
        "/api/v1/hooks/identidade",
        { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"] }, csrfExempt: { reason: "tentativa de isentar identidade" } } } },
        async () => ({}),
      ),
    );
    expect(error).toBeInstanceOf(Error);
  });
});
