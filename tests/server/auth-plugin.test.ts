import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { expireSessionCookie, issueSessionCookie, requireSession } from "../../server/src/modules/auth/auth-plugin.ts";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service.ts";
import { hashSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";

/**
 * P1.3.3B / P1.3.3B.2 — sessões, CSRF e CORS pela aplicação real
 * (app.inject), com banco falso em memória.
 */

const VISTORIA_ORIGIN = "http://localhost:3000";
const CONSULTA_ORIGIN = "http://localhost:3001";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: VISTORIA_ORIGIN, AUTH_CONSULTA_ORIGINS: CONSULTA_ORIGIN };
const VISTORIA_COOKIE = "torres_vistoria_sid";
/** No vistoria, rota só de sessão precisa de justificativa (P1.3.4E.1). */
const SESSION_ONLY = { reason: "teste do mecanismo de sessão e CSRF" };
/** Rota de produto pública precisa ser declarada (P1.3.4E.1.1). */
const PUBLIC_ROUTE = { reason: "rota pública de teste do pipeline" };
const CONSULTA_COOKIE = "torres_consulta_sid";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const csrfHeaders = (origin = VISTORIA_ORIGIN) => ({
  origin,
  "x-torres-request": "1",
  "content-type": "application/json",
});

async function setup(env: Record<string, string> = {}) {
  const config = loadConfig({ ...ENV, ...env });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig({ ...ENV, API_LOG_LEVEL: "trace", ...env }),
    sessions,
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);

  const whoami = async (request: Parameters<typeof requireSession>[0]) => {
    const principal = requireSession(request);
    return { accountId: principal.accountId, product: principal.product, principalType: principal.principalType };
  };
  app.get("/api/v1/vistoria/me", { config: { auth: { requireSession: SESSION_ONLY } } }, whoami);
  app.post("/api/v1/vistoria/acao", { config: { auth: { requireSession: SESSION_ONLY } } }, whoami);
  app.get("/api/v1/consulta/me", { config: { auth: { requireSession: true } } }, whoami);
  app.get("/api/v1/vistoria/publico", { config: { auth: { public: PUBLIC_ROUTE } } }, async () => ({ ok: true }));
  app.post("/api/v1/vistoria/publico", { config: { auth: { public: PUBLIC_ROUTE } } }, async () => ({ ok: true }));
  app.post("/api/v1/vistoria/emitir", { config: { auth: { public: PUBLIC_ROUTE } } }, async (request, reply) => {
    const issued = await sessions.createSession({
      product: "vistoria",
      accountId: (request.body as { accountId: string }).accountId,
      principalType: "TENANT_MEMBER",
    });
    issueSessionCookie(reply, config.session, issued!);
    return { ok: true };
  });
  app.post(
    "/api/v1/integracoes/webhook-teste",
    { config: { auth: { csrfExempt: { reason: "webhook futuro com assinatura HMAC própria" } } } },
    async () => ({ ok: true }),
  );

  const login = async (product: "vistoria" | "consulta" = "vistoria", accountId = fake.addAccount().id) =>
    (await sessions.createSession({
      product,
      accountId,
      principalType: product === "vistoria" ? "TENANT_MEMBER" : "CUSTOMER",
    })) as IssuedSession;

  return { app, fake, sessions, login, output: () => lines.join("") };
}

describe("requireSession", () => {
  it("sessão válida do produto → 200 com o principal", async () => {
    const { app, login } = await setup();
    const issued = await login();
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/vistoria/me",
      cookies: { [VISTORIA_COOKIE]: issued.token.reveal() },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ accountId: issued.principal.accountId, product: "vistoria", principalType: "TENANT_MEMBER" });
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("sem cookie → 401 genérico, sem apagar cookie e sem consultar o banco", async () => {
    const { app, fake } = await setup();
    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/me" });
    expect(response.statusCode).toBe(401);
    expect(response.json().error).toMatchObject({ code: "UNAUTHORIZED", message: "Autenticação necessária." });
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(fake.statements).toHaveLength(0);
  });

  it.each([
    ["malformado", "abc"],
    ["desconhecido", Buffer.alloc(32, 9).toString("base64url")],
  ])("cookie %s → 401 uniforme e cookie apagado", async (_label, value) => {
    const { app } = await setup();
    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [VISTORIA_COOKIE]: value } });
    expect(response.statusCode).toBe(401);
    expect(response.json().error.code).toBe("UNAUTHORIZED");
    expect(response.headers["set-cookie"]).toBe(`${VISTORIA_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT`);
  });

  it("cookie malformado não chega ao banco", async () => {
    const { app, fake } = await setup();
    await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [VISTORIA_COOKIE]: "abc" } });
    expect(fake.statements).toHaveLength(0);
  });

  it("cookie duplicado → 401", async () => {
    const { app, login } = await setup();
    const issued = await login();
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/vistoria/me",
      headers: { cookie: `${VISTORIA_COOKIE}=${issued.token.reveal()}; ${VISTORIA_COOKIE}=${issued.token.reveal()}` },
    });
    expect(response.statusCode).toBe(401);
  });

  it("sessão expirada e revogada → mesmo 401", async () => {
    const { app, fake, sessions, login } = await setup();
    const expired = await login();
    const revoked = await login();
    await sessions.revokeSession(revoked.principal.sessionId, "logout");
    fake.advance(31 * 60_000);
    for (const issued of [expired, revoked]) {
      const response = await app.inject({
        method: "GET",
        url: "/api/v1/vistoria/me",
        cookies: { [VISTORIA_COOKIE]: issued.token.reveal() },
      });
      expect(response.statusCode).toBe(401);
      expect(response.json().error).toMatchObject({ code: "UNAUTHORIZED", message: "Autenticação necessária." });
    }
  });

  it("revogada por logout/logout global → 401 e cookie apagado (comportamento preservado)", async () => {
    const { app, sessions, login } = await setup();
    const one = await login();
    const two = await login();
    await sessions.revokeSession(one.principal.sessionId, "logout");
    await sessions.revokeAllSessions(two.principal.accountId, "logout_all");
    for (const issued of [one, two]) {
      const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [VISTORIA_COOKIE]: issued.token.reveal() } });
      expect(response.statusCode).toBe(401);
      expect(String(response.headers["set-cookie"])).toMatch(new RegExp(`^${VISTORIA_COOKIE}=; .*Max-Age=0`));
    }
  });

  it("sem banco configurado → 503 (não 401) quando há cookie", async () => {
    const app = await buildApp({ config: loadConfig(ENV) });
    apps.push(app);
    app.get("/api/v1/vistoria/me", { config: { auth: { requireSession: SESSION_ONLY } } }, async () => ({ ok: true }));
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/vistoria/me",
      cookies: { [VISTORIA_COOKIE]: Buffer.alloc(32, 3).toString("base64url") },
    });
    expect(response.statusCode).toBe(503);
  });
});

describe("token rotacionado (P1.3.3B.2)", () => {
  it("token antigo → 401 genérico SEM apagar o cookie; sucessora segue válida; nada revogado nem gravado", async () => {
    const { app, fake, sessions, login } = await setup();
    const issued = await login();
    const successor = (await sessions.rotateSession(issued.principal))!;
    const before = JSON.stringify(fake.sessions);
    const statementsBefore = fake.statements.length;

    // Requisição paralela que saiu com o token anterior à rotação.
    const stale = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [VISTORIA_COOKIE]: issued.token.reveal() } });
    expect(stale.statusCode).toBe(401);
    expect(stale.json().error).toMatchObject({ code: "UNAUTHORIZED", message: "Autenticação necessária." });
    // Sem Set-Cookie: o navegador pode já guardar a sucessora nesse mesmo nome.
    expect(stale.headers["set-cookie"]).toBeUndefined();
    expect(fake.statements.slice(statementsBefore).every((sql) => /^SELECT /.test(sql.trim()))).toBe(true);
    expect(JSON.stringify(fake.sessions)).toBe(before);

    const current = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [VISTORIA_COOKIE]: successor.token.reveal() } });
    expect(current.statusCode).toBe(200);
  });

  it("token de Vistoria (rotacionado ou atual) no cookie do Consulta: recusado sem afetar a sessão do Vistoria", async () => {
    const { app, fake, sessions, login } = await setup();
    const issued = await login("vistoria");
    const successor = (await sessions.rotateSession(issued.principal))!;
    const before = JSON.stringify(fake.sessions);
    for (const token of [issued.token.reveal(), successor.token.reveal()]) {
      const response = await app.inject({ method: "GET", url: "/api/v1/consulta/me", cookies: { [CONSULTA_COOKIE]: token } });
      expect(response.statusCode).toBe(401);
    }
    expect(JSON.stringify(fake.sessions)).toBe(before);
    const vistoria = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [VISTORIA_COOKIE]: successor.token.reveal() } });
    expect(vistoria.statusCode).toBe(200);
  });
});

describe("isolamento entre produtos", () => {
  it("cookie de Vistoria não autentica Consulta e vice-versa", async () => {
    const { app, login } = await setup();
    const vistoria = await login("vistoria");
    const consulta = await login("consulta");

    const cross1 = await app.inject({ method: "GET", url: "/api/v1/consulta/me", cookies: { [VISTORIA_COOKIE]: vistoria.token.reveal() } });
    expect(cross1.statusCode).toBe(401);
    const cross2 = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [CONSULTA_COOKIE]: consulta.token.reveal() } });
    expect(cross2.statusCode).toBe(401);
  });

  it("token de Vistoria copiado para o cookie de Consulta é recusado (principal_type)", async () => {
    const { app, login } = await setup();
    const vistoria = await login("vistoria");
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/consulta/me",
      cookies: { [CONSULTA_COOKIE]: vistoria.token.reveal() },
    });
    expect(response.statusCode).toBe(401);
  });

  it("sessões simultâneas dos dois produtos no mesmo navegador", async () => {
    const { app, login } = await setup();
    const vistoria = await login("vistoria");
    const consulta = await login("consulta");
    const cookies = { [VISTORIA_COOKIE]: vistoria.token.reveal(), [CONSULTA_COOKIE]: consulta.token.reveal() };
    const a = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies });
    const b = await app.inject({ method: "GET", url: "/api/v1/consulta/me", cookies });
    expect(a.json()).toMatchObject({ accountId: vistoria.principal.accountId, product: "vistoria" });
    expect(b.json()).toMatchObject({ accountId: consulta.principal.accountId, product: "consulta" });
  });

  it("conta A não acessa a sessão da conta B", async () => {
    const { app, login } = await setup();
    const a = await login();
    const b = await login();
    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [VISTORIA_COOKIE]: a.token.reveal() } });
    expect(response.json().accountId).toBe(a.principal.accountId);
    expect(response.json().accountId).not.toBe(b.principal.accountId);
  });
});

describe("CSRF pela aplicação", () => {
  it("POST com Origin permitido, cabeçalho e JSON → passa", async () => {
    const { app, login } = await setup();
    const issued = await login();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/vistoria/acao",
      headers: csrfHeaders(),
      cookies: { [VISTORIA_COOKIE]: issued.token.reveal() },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
  });

  it.each([
    ["Origin não permitido", { ...csrfHeaders("https://atacante.test") }],
    ["Origin de outro produto", { ...csrfHeaders(CONSULTA_ORIGIN) }],
    ["sem Origin e sem Sec-Fetch-Site", { "x-torres-request": "1", "content-type": "application/json" }],
    ["Sec-Fetch-Site cross-site", { ...csrfHeaders(), "sec-fetch-site": "cross-site" }],
    ["sem X-Torres-Request", { origin: VISTORIA_ORIGIN, "content-type": "application/json" }],
    ["text/plain", { ...csrfHeaders(), "content-type": "text/plain" }],
    ["formulário", { ...csrfHeaders(), "content-type": "application/x-www-form-urlencoded" }],
  ])("%s → 403 genérico, antes do corpo e sem consultar o banco", async (_label, headers) => {
    const { app, fake, login } = await setup();
    const issued = await login();
    const before = fake.statements.length;
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/vistoria/acao",
      headers,
      cookies: { [VISTORIA_COOKIE]: issued.token.reveal() },
      payload: "{ corpo que nem chega a ser lido",
    });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toMatchObject({ code: "FORBIDDEN", message: "Acesso negado." });
    expect(fake.statements.length).toBe(before);
  });

  it("Origin ausente com Sec-Fetch-Site same-origin → passa", async () => {
    const { app } = await setup();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/vistoria/publico",
      headers: { "sec-fetch-site": "same-origin", "x-torres-request": "1", "content-type": "application/json" },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
  });

  it("rota pública mutável também é protegida", async () => {
    const { app } = await setup();
    const response = await app.inject({ method: "POST", url: "/api/v1/vistoria/publico", payload: { a: 1 } });
    expect(response.statusCode).toBe(403);
  });

  it("GET não exige CSRF e rota pública não consulta o banco", async () => {
    const { app, fake } = await setup();
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/vistoria/publico",
      headers: { origin: "https://atacante.test", "sec-fetch-site": "cross-site" },
      cookies: { [VISTORIA_COOKIE]: Buffer.alloc(32, 5).toString("base64url") },
    });
    expect(response.statusCode).toBe(200);
    expect(fake.statements).toHaveLength(0);
  });

  it("rota isenta explicitamente aceita POST sem os cabeçalhos (e não resolve sessão)", async () => {
    const { app, fake } = await setup();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/integracoes/webhook-teste",
      headers: { "content-type": "application/json" },
      payload: {},
    });
    expect(response.statusCode).toBe(200);
    expect(fake.statements).toHaveLength(0);
  });

  it("rota inexistente continua 404", async () => {
    const { app } = await setup();
    const response = await app.inject({ method: "POST", url: "/api/v1/vistoria/nao-existe", payload: {} });
    expect(response.statusCode).toBe(404);
  });
});

describe("validação da configuração das rotas (falha na inicialização)", () => {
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

  type InvalidRoute = [label: string, register: (app: FastifyInstance) => unknown];
  it.each<InvalidRoute>([
    ["POST sem produto e sem isenção", (app: FastifyInstance) => app.post("/api/v1/outros/acao", async () => ({}))],
    [
      "requireSession sem produto",
      (app: FastifyInstance) => app.get("/api/v1/outros/me", { config: { auth: { requireSession: true } } }, async () => ({})),
    ],
    [
      "produto divergente do prefixo",
      (app: FastifyInstance) => app.get("/api/v1/vistoria/x", { config: { auth: { product: "consulta", public: PUBLIC_ROUTE } } }, async () => ({})),
    ],
    [
      "isenção sem justificativa",
      (app: FastifyInstance) => app.post("/api/v1/hooks/x", { config: { auth: { csrfExempt: { reason: "" } } } }, async () => ({})),
    ],
    [
      "isenção em rota de autenticação",
      (app: FastifyInstance) =>
        app.post("/api/v1/auth/login", { config: { auth: { csrfExempt: { reason: "tentativa de isentar login" } } } }, async () => ({})),
    ],
    [
      "isenção em rota de produto (usa cookie de sessão)",
      (app: FastifyInstance) =>
        app.post("/api/v1/vistoria/hook", { config: { auth: { csrfExempt: { reason: "webhook dentro do produto" } } } }, async () => ({})),
    ],
    [
      "isenção com requireSession",
      (app: FastifyInstance) =>
        app.post(
          "/api/v1/hooks/y",
          { config: { auth: { product: "vistoria", requireSession: true, csrfExempt: { reason: "isenção com sessão" } } } },
          async () => ({}),
        ),
    ],
    [
      "produto declarado fora do prefixo (P1.3.3B.2: produto só pelo prefixo)",
      (app: FastifyInstance) => app.post("/api/v1/outros/acao", { config: { auth: { product: "consulta", public: PUBLIC_ROUTE } } }, async () => ({})),
    ],
    [
      "isenção em rota /Auth (caixa diferente)",
      (app: FastifyInstance) =>
        app.post("/api/v1/Auth/login", { config: { auth: { csrfExempt: { reason: "tentativa de isentar login" } } } }, async () => ({})),
    ],
    // B4: métodos extras são mutáveis. QUERY e TRACE já vêm habilitados no Fastify;
    // LOCK/COPY/PROPPATCH são habilitados SÓ nesta instância de teste.
    ["QUERY sem produto", (app: FastifyInstance) => app.route({ method: "QUERY", url: "/api/v1/outros/q", handler: async () => ({}) })],
    ["TRACE sem produto", (app: FastifyInstance) => app.route({ method: "TRACE", url: "/api/v1/outros/t", handler: async () => ({}) })],
    ...(["LOCK", "COPY", "PROPPATCH"] as const).map(
      (method): InvalidRoute => [
        `${method} sem produto`,
        (app: FastifyInstance) => {
          app.addHttpMethod(method, { hasBody: true });
          app.route({ method, url: `/api/v1/outros/${method.toLowerCase()}`, handler: async () => ({}) });
        },
      ],
    ),
    [
      "rota com vários métodos, um deles extra e mutável",
      (app: FastifyInstance) => {
        app.addHttpMethod("PROPPATCH", { hasBody: true });
        app.route({ method: ["GET", "PROPPATCH"], url: "/api/v1/outros/multi", handler: async () => ({}) });
      },
    ],
  ])("%s → recusada", async (_label, register) => {
    const error = await registrationError(register);
    expect(error).toBeInstanceOf(Error);
    // Mensagem da validação de autenticação (não um erro qualquer do Fastify).
    expect((error as Error).message).toMatch(/^Rota [A-Z,]+ \/api\/v1\/.+: /);
  });

  it("configurações válidas são aceitas", async () => {
    expect(
      await registrationError((app) => {
        app.get("/api/v1/vistoria/ok", { config: { auth: { requireSession: SESSION_ONLY } } }, async () => ({}));
        // Isenção: só porque este teste roda com NODE_ENV=test.
        app.post("/api/v1/hooks/ok", { config: { auth: { csrfExempt: { reason: "webhook com assinatura HMAC própria" } } } }, async () => ({}));
        app.post("/api/v1/consulta/acao", { config: { auth: { product: "consulta", public: PUBLIC_ROUTE } } }, async () => ({}));
        app.addHttpMethod("LOCK", { hasBody: true });
        app.route({ method: "LOCK", url: "/api/v1/vistoria/recurso", config: { auth: { public: PUBLIC_ROUTE } }, handler: async () => ({}) });
        app.route({ method: ["GET", "HEAD", "OPTIONS"], url: "/api/v1/outros/leitura", handler: async () => ({}) });
      }),
    ).toBeNull();
  });
});

describe("isenções de CSRF (P1.3.3B.2: só em NODE_ENV=test)", () => {
  const PROD_ENV = {
    NODE_ENV: "production",
    ...PRODUCTION_REQUIRED,
    DATABASE_TLS: "verify",
    DATABASE_URL: "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste",
    AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
    AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
    // Obrigatória em production desde a P1.4.1 (chave fictícia de teste).
    AUTH_RATE_LIMIT_HMAC_KEY: "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx",
  };
  const exemptRoute = (app: FastifyInstance) =>
    app.post("/api/v1/hooks/x", { config: { auth: { csrfExempt: { reason: "webhook com assinatura HMAC própria" } } } }, async () => ({}));

  it.each([
    ["development", { NODE_ENV: "development" }],
    ["production", PROD_ENV],
  ])("%s: declarar isenção impede a inicialização", async (_label, env) => {
    // database/sessions nulos: nenhum banco é criado nem acessado.
    const app = await buildApp({ config: loadConfig(env), database: null, sessions: null });
    apps.push(app);
    let error: unknown = null;
    try {
      exemptRoute(app);
      await app.ready();
    } catch (caught) {
      error = caught;
    }
    expect((error as Error).message).toBe(
      "Rota POST /api/v1/hooks/x: isenção de CSRF só é aceita em NODE_ENV=test (nenhuma rota real pode ser isenta).",
    );
  });

  it("nenhum arquivo de server/src declara isenção (só a definição em route-auth-policy.ts)", async () => {
    const root = path.resolve(import.meta.dirname, "../../server/src");
    const files = (await readdir(root, { recursive: true })).filter((file) => file.endsWith(".ts"));
    const declaring: string[] = [];
    for (const file of files) {
      const text = await readFile(path.join(root, file), "utf8");
      // Declaração = `csrfExempt: { ... }` (ler a política validada, como `policy.csrfExempt`, não conta).
      if (/csrfExempt\??\s*:\s*\{/.test(text)) declaring.push(file.replace(/\\/g, "/"));
    }
    expect(declaring).toEqual(["modules/auth/route-auth-policy.ts"]);
  });

  it("rota isenta não emite nem apaga cookie de sessão pelos helpers (500, nada emitido)", async () => {
    const { app, login } = await setup();
    const issued = await login();
    const config = loadConfig(ENV).session;
    app.post("/api/v1/hooks/emitir", { config: { auth: { csrfExempt: { reason: "tentativa de emitir sessão" } } } }, async (_request, reply) => {
      issueSessionCookie(reply, config, issued);
      return { ok: true };
    });
    app.post("/api/v1/hooks/apagar", { config: { auth: { csrfExempt: { reason: "tentativa de apagar sessão" } } } }, async (_request, reply) => {
      expireSessionCookie(reply, config, "vistoria");
      return { ok: true };
    });
    for (const url of ["/api/v1/hooks/emitir", "/api/v1/hooks/apagar"]) {
      const response = await app.inject({ method: "POST", url, headers: { "content-type": "application/json" }, payload: {} });
      expect(response.statusCode, url).toBe(500);
      expect(response.headers["set-cookie"], url).toBeUndefined();
    }
  });

  it("rota isenta que escreve Set-Cookie de sessão direto é barrada no onSend (500, cookie removido)", async () => {
    const { app, login, output } = await setup();
    const issued = await login();
    app.post("/api/v1/hooks/cru", { config: { auth: { csrfExempt: { reason: "tentativa de contornar os helpers" } } } }, async (_request, reply) => {
      reply.header("set-cookie", `preferencia=1; Path=/`);
      reply.header("set-cookie", `${VISTORIA_COOKIE}=${issued.token.reveal()}; Path=/; HttpOnly`);
      reply.header("set-cookie", `${CONSULTA_COOKIE.toUpperCase()}=${issued.token.reveal()}; Path=/`);
      return { ok: true };
    });
    const response = await app.inject({ method: "POST", url: "/api/v1/hooks/cru", headers: { "content-type": "application/json" }, payload: {} });
    expect(response.statusCode).toBe(500);
    const cookies = [response.headers["set-cookie"] ?? []].flat().join("\n");
    expect(cookies).not.toContain(issued.token.reveal());
    expect(cookies).not.toMatch(/torres_(vistoria|consulta)_sid/i);
    expect(output()).toContain("SESSION_COOKIE_BLOCKED");
    expect(output()).not.toContain(issued.token.reveal());
  });

  it("cookie que não é de sessão continua permitido em rota isenta (barreira não é genérica)", async () => {
    const { app } = await setup();
    app.post("/api/v1/hooks/preferencia", { config: { auth: { csrfExempt: { reason: "cookie de preferência de teste" } } } }, async (_request, reply) => {
      reply.header("set-cookie", "preferencia=1; Path=/");
      return { ok: true };
    });
    const response = await app.inject({ method: "POST", url: "/api/v1/hooks/preferencia", headers: { "content-type": "application/json" }, payload: {} });
    expect(response.statusCode).toBe(200);
    expect(response.headers["set-cookie"]).toBe("preferencia=1; Path=/");
  });

  it("rota de um produto não emite o cookie do outro produto", async () => {
    const { app, login } = await setup();
    const issued = await login("vistoria");
    const config = loadConfig(ENV).session;
    app.post("/api/v1/consulta/emitir-vistoria", { config: { auth: { public: PUBLIC_ROUTE } } }, async (_request, reply) => {
      issueSessionCookie(reply, config, issued);
      return { ok: true };
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/consulta/emitir-vistoria",
      headers: csrfHeaders(CONSULTA_ORIGIN),
      payload: {},
    });
    expect(response.statusCode).toBe(500);
    expect(response.headers["set-cookie"]).toBeUndefined();
  });

  it("rota isenta não resolve sessão, mesmo com cookie válido", async () => {
    const { app, login } = await setup();
    const issued = await login();
    app.post("/api/v1/hooks/quem", { config: { auth: { csrfExempt: { reason: "tentativa de ler a sessão" } } } }, async (request) => {
      return { principal: requireSession(request).accountId };
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/hooks/quem",
      headers: { "content-type": "application/json" },
      cookies: { [VISTORIA_COOKIE]: issued.token.reveal() },
      payload: {},
    });
    expect(response.statusCode).toBe(401);
  });
});

describe("métodos extras pela aplicação (P1.3.3B.2)", () => {
  it("LOCK (habilitado só nesta instância) e TRACE em rota de produto exigem CSRF", async () => {
    const { app } = await setup();
    app.addHttpMethod("LOCK", { hasBody: true });
    app.route({ method: "LOCK", url: "/api/v1/vistoria/recurso", config: { auth: { public: PUBLIC_ROUTE } }, handler: async () => ({ ok: true }) });
    app.route({ method: "TRACE", url: "/api/v1/vistoria/rastro", config: { auth: { public: PUBLIC_ROUTE } }, handler: async () => ({ ok: true }) });

    const lockWithout = await app.inject({ method: "LOCK", url: "/api/v1/vistoria/recurso", payload: {} });
    expect(lockWithout.statusCode).toBe(403);
    const lockCross = await app.inject({
      method: "LOCK",
      url: "/api/v1/vistoria/recurso",
      headers: csrfHeaders("https://atacante.test"),
      payload: {},
    });
    expect(lockCross.statusCode).toBe(403);
    const lockOk = await app.inject({ method: "LOCK", url: "/api/v1/vistoria/recurso", headers: csrfHeaders(), payload: {} });
    expect(lockOk.statusCode).toBe(200);

    const trace = await app.inject({ method: "TRACE", url: "/api/v1/vistoria/rastro" });
    expect(trace.statusCode).toBe(403);
  });

  it("cabeçalhos duplicados na requisição real → 403", async () => {
    const { app } = await setup();
    const duplicated: Array<Record<string, string | string[]>> = [
      { ...csrfHeaders(), "sec-fetch-site": ["cross-site", "cross-site"] },
      { ...csrfHeaders(), origin: [VISTORIA_ORIGIN, VISTORIA_ORIGIN] },
      { ...csrfHeaders(), "x-torres-request": ["1", "1"] },
    ];
    for (const headers of duplicated) {
      const response = await app.inject({ method: "POST", url: "/api/v1/vistoria/publico", headers, payload: {} });
      expect(response.statusCode, JSON.stringify(headers)).toBe(403);
    }
  });
});

describe("CORS coerente com o CSRF (P1.3.3B.2)", () => {
  const CORS_ENV = { API_CORS_ORIGINS: "https://geral.exemplo.test" };
  const preflight = (url: string, origin: string, requestHeaders = "content-type,x-torres-request") => ({
    method: "OPTIONS" as const,
    url,
    headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": requestHeaders },
  });

  it("preflight de rota de produto: libera só as origens do CSRF daquele produto, com cabeçalhos explícitos", async () => {
    const { app } = await setup(CORS_ENV);
    const allowed = await app.inject(preflight("/api/v1/vistoria/acao", VISTORIA_ORIGIN));
    expect(allowed.statusCode).toBe(204);
    expect(allowed.headers["access-control-allow-origin"]).toBe(VISTORIA_ORIGIN);
    expect(allowed.headers["access-control-allow-credentials"]).toBe("true");
    expect(allowed.headers["access-control-allow-headers"]).toBe("Content-Type, X-Torres-Request, X-Torres-Session");
    expect(String(allowed.headers["access-control-allow-methods"])).toContain("POST");

    // Origem do outro produto e origem só de API_CORS_ORIGINS: não liberadas aqui.
    for (const origin of [CONSULTA_ORIGIN, "https://geral.exemplo.test", "https://atacante.test"]) {
      const denied = await app.inject(preflight("/api/v1/vistoria/acao", origin));
      expect(denied.headers["access-control-allow-origin"], origin).toBeUndefined();
    }
    const consulta = await app.inject(preflight("/api/v1/consulta/me", CONSULTA_ORIGIN));
    expect(consulta.headers["access-control-allow-origin"]).toBe(CONSULTA_ORIGIN);
    const crossProduct = await app.inject(preflight("/api/v1/consulta/me", VISTORIA_ORIGIN));
    expect(crossProduct.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("cabeçalhos permitidos não refletem o que o navegador pedir", async () => {
    const { app } = await setup(CORS_ENV);
    const response = await app.inject(preflight("/api/v1/vistoria/acao", VISTORIA_ORIGIN, "x-qualquer, authorization"));
    expect(response.headers["access-control-allow-headers"]).toBe("Content-Type, X-Torres-Request, X-Torres-Session");
  });

  it("rotas fora dos produtos continuam com API_CORS_ORIGINS", async () => {
    const { app } = await setup(CORS_ENV);
    const geral = await app.inject({ method: "GET", url: "/health", headers: { origin: "https://geral.exemplo.test" } });
    expect(geral.headers["access-control-allow-origin"]).toBe("https://geral.exemplo.test");
    const product = await app.inject({ method: "GET", url: "/health", headers: { origin: VISTORIA_ORIGIN } });
    expect(product.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("401 e 403 para uma origem liberada levam os cabeçalhos CORS (o front lê o status)", async () => {
    const { app } = await setup();
    const unauthorized = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", headers: { origin: VISTORIA_ORIGIN } });
    expect(unauthorized.statusCode).toBe(401);
    expect(unauthorized.headers["access-control-allow-origin"]).toBe(VISTORIA_ORIGIN);

    const forbidden = await app.inject({
      method: "POST",
      url: "/api/v1/vistoria/publico",
      headers: { origin: VISTORIA_ORIGIN, "content-type": "application/json" },
      payload: {},
    });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.headers["access-control-allow-origin"]).toBe(VISTORIA_ORIGIN);
  });

  it("CORS não substitui o CSRF: origem liberada sem X-Torres-Request continua 403", async () => {
    const { app } = await setup();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/vistoria/publico",
      headers: { origin: VISTORIA_ORIGIN, "content-type": "application/json", "sec-fetch-site": "same-site" },
      payload: {},
    });
    expect(response.statusCode).toBe(403);
  });
});

describe("cookie emitido pela aplicação", () => {
  it("Set-Cookie com atributos corretos e sem Domain/Max-Age", async () => {
    const { app, fake } = await setup();
    const account = fake.addAccount();
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/vistoria/emitir",
      headers: csrfHeaders(),
      payload: { accountId: account.id },
    });
    expect(response.statusCode).toBe(200);
    const header = response.headers["set-cookie"] as string;
    expect(header).toMatch(new RegExp(`^${VISTORIA_COOKIE}=[A-Za-z0-9_-]{43}; Path=/; HttpOnly; SameSite=Lax$`));
    // O cookie emitido autentica a rota do produto.
    const cookie = response.cookies[0]!;
    const me = await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [cookie.name]: cookie.value } });
    expect(me.json().accountId).toBe(account.id);
  });
});

describe("logs", () => {
  it("nenhum token, cookie ou hash aparece em logs ou respostas de erro", async () => {
    const { app, sessions, login, output } = await setup();
    const valid = await login();
    const rotated = await login();
    const successor = (await sessions.rotateSession(rotated.principal))!;
    const tokens = [valid.token.reveal(), rotated.token.reveal(), successor.token.reveal()];

    const responses = [
      await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [VISTORIA_COOKIE]: valid.token.reveal() } }),
      // Token rotacionado apresentado de novo (só recusado; P1.3.3B.2).
      await app.inject({ method: "GET", url: "/api/v1/vistoria/me", cookies: { [VISTORIA_COOKIE]: rotated.token.reveal() } }),
      await app.inject({ method: "GET", url: "/api/v1/consulta/me", cookies: { [CONSULTA_COOKIE]: valid.token.reveal() } }),
      await app.inject({
        method: "POST",
        url: "/api/v1/vistoria/acao",
        headers: { origin: "https://atacante.test" },
        cookies: { [VISTORIA_COOKIE]: valid.token.reveal() },
        payload: {},
      }),
    ];

    const text = output() + responses.map((response) => response.body).join("");
    expect(text).toContain("session rejected");
    expect(text).toContain("csrf check failed");
    for (const token of tokens) {
      expect(text).not.toContain(token);
      const hash = hashSessionToken(token);
      expect(text).not.toContain(hash.toString("hex"));
      expect(text).not.toContain(hash.toString("base64"));
      expect(text).not.toContain(hash.toString("base64url"));
    }
  });
});
