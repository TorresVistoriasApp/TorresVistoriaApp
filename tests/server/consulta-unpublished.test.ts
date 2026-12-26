import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { issueSessionCookie } from "../../server/src/modules/auth/auth-plugin.ts";
import { createSessionService } from "../../server/src/modules/auth/session/session-service.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * Production só com o Vistoria publicado (sem AUTH_CONSULTA_ORIGINS): nenhuma rota do Consulta atende, por nenhuma
 * origem. As rotas do Consulta ainda não existem no produto; aqui são rotas de teste, com a política real.
 */

const VISTORIA = "https://vistoria.exemplo.test";
const CONSULTA = "https://www.exemplo.test";
const PROD = {
  NODE_ENV: "production",
  DATABASE_TLS: "verify",
  DATABASE_URL: "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste",
  AUTH_VISTORIA_ORIGINS: VISTORIA,
  AUTH_RATE_LIMIT_HMAC_KEY: "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx",
  ...PRODUCTION_REQUIRED,
};
const PUBLIC = { reason: "rota pública de teste" };

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(env: Record<string, string>) {
  const config = loadConfig({ API_LOG_LEVEL: "silent", ...env });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: config.env });
  const app = await buildApp({ config, database: null, sessions, principals: null, login: null });
  apps.push(app);
  const reached: string[] = [];
  const issued = (await sessions.createSession({ product: "consulta", accountId: fake.addAccount().id, principalType: "CUSTOMER" }))!;
  for (const product of ["consulta", "vistoria"]) {
    app.post(`/api/v1/${product}/teste`, { config: { auth: { public: PUBLIC } } }, async () => (reached.push(product), { ok: true }));
  }
  app.post("/api/v1/consulta/login-teste", { config: { auth: { public: PUBLIC } } }, async (_request, reply) => {
    reached.push("login");
    issueSessionCookie(reply, config.session, issued);
    return { ok: true };
  });
  app.get("/api/v1/consulta/me", { config: { auth: { requireSession: true } } }, async () => (reached.push("me"), { ok: true }));
  await app.ready();
  const cookie = { [config.session.products.consulta.cookieName]: issued.token.reveal() };
  const post = (url: string, headers: Record<string, string>) =>
    app.inject({ method: "POST", url, headers: { "content-type": "application/json", "x-torres-request": "1", ...headers }, payload: {} });
  const preflight = (url: string, origin: string) =>
    app.inject({ method: "OPTIONS", url, headers: { origin, "access-control-request-method": "POST", "access-control-request-headers": "x-torres-request" } });
  return { app, reached, cookie, post, preflight };
}

describe("production sem AUTH_CONSULTA_ORIGINS", () => {
  it.each([
    ["origem do Consulta", { origin: CONSULTA }],
    ["origem do Vistoria", { origin: VISTORIA }],
    ["origem null", { origin: "null" }],
    ["mesma origem, sem Origin", { "sec-fetch-site": "same-origin" }],
    ["sem cabeçalhos de origem", {}],
  ])("CSRF: %s → 404, sem chegar à rota nem emitir cookie", async (_label, headers) => {
    const { post, reached } = await setup(PROD);
    for (const url of ["/api/v1/consulta/teste", "/api/v1/consulta/login-teste"]) {
      const response = await post(url, headers as Record<string, string>);
      expect(response.statusCode, url).toBe(404);
      expect(response.headers["set-cookie"]).toBeUndefined();
      expect(response.headers["access-control-allow-origin"]).toBeUndefined();
    }
    expect(reached).toEqual([]);
  });

  it("cookie de sessão válido do Consulta não é aceito nem em leitura", async () => {
    const { app, cookie, reached } = await setup(PROD);
    const response = await app.inject({ method: "GET", url: "/api/v1/consulta/me", cookies: cookie });
    expect(response.statusCode).toBe(404);
    expect(response.headers["set-cookie"]).toBeUndefined();
    expect(reached).toEqual([]);
  });

  it("CORS: preflight do Consulta não libera nenhuma origem; a origem do Consulta não entra no Vistoria", async () => {
    const { preflight, post, reached } = await setup(PROD);
    for (const origin of [CONSULTA, VISTORIA]) {
      expect((await preflight("/api/v1/consulta/teste", origin)).headers["access-control-allow-origin"]).toBeUndefined();
    }
    expect((await preflight("/api/v1/vistoria/teste", CONSULTA)).headers["access-control-allow-origin"]).toBeUndefined();
    expect((await post("/api/v1/vistoria/teste", { origin: CONSULTA })).statusCode).toBe(403);
    expect(reached).toEqual([]);
  });

  it("API_CORS_ORIGINS não abre as rotas do Consulta", async () => {
    const { preflight, post } = await setup({ ...PROD, API_CORS_ORIGINS: CONSULTA });
    expect((await preflight("/api/v1/consulta/teste", CONSULTA)).headers["access-control-allow-origin"]).toBeUndefined();
    expect((await post("/api/v1/consulta/teste", { origin: CONSULTA })).statusCode).toBe(404);
  });

  it("o Vistoria continua atendendo a própria origem", async () => {
    const { post, preflight, reached } = await setup(PROD);
    expect((await post("/api/v1/vistoria/teste", { origin: VISTORIA })).statusCode).toBe(200);
    expect((await preflight("/api/v1/vistoria/teste", VISTORIA)).headers["access-control-allow-origin"]).toBe(VISTORIA);
    expect(reached).toEqual(["vistoria"]);
  });
});

describe("comportamento preservado", () => {
  it("production com AUTH_CONSULTA_ORIGINS: o Consulta atende a própria origem", async () => {
    const { post, app, cookie } = await setup({ ...PROD, AUTH_CONSULTA_ORIGINS: CONSULTA });
    const login = await post("/api/v1/consulta/login-teste", { origin: CONSULTA });
    expect(login.statusCode).toBe(200);
    expect(String(login.headers["set-cookie"])).toContain("__Host-torres_consulta_sid=");
    expect((await app.inject({ method: "GET", url: "/api/v1/consulta/me", cookies: cookie })).statusCode).toBe(200);
    expect((await post("/api/v1/consulta/teste", { origin: VISTORIA })).statusCode).toBe(403);
  });

  it.each(["development", "test"])("%s sem origens: mesma origem continua aceita, outra origem não", async (NODE_ENV) => {
    const { post } = await setup({ NODE_ENV });
    expect((await post("/api/v1/consulta/teste", { "sec-fetch-site": "same-origin" })).statusCode).toBe(200);
    expect((await post("/api/v1/consulta/teste", { origin: CONSULTA })).statusCode).toBe(403);
  });
});
