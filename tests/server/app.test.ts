import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { HttpError } from "../../server/src/shared/errors/http-error.ts";

const FAKE_DB_URL = "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste";

const apps: FastifyInstance[] = [];

/** Rotas de teste do pipeline de erros, sem sessão: isenção explícita de CSRF (P1.3.3B). */
const ERROR_PIPELINE_TEST_ROUTE = {
  config: { auth: { csrfExempt: { reason: "teste do pipeline de erros, sem sessão" } } },
};

async function createApp(env: Record<string, string> = {}) {
  const app = await buildApp({ config: loadConfig({ NODE_ENV: "test", ...env }) });
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

describe("inicialização", () => {
  it("fica pronta sem banco e sem variáveis remotas", async () => {
    const app = await createApp();
    await expect(app.ready()).resolves.toBeDefined();
  });
});

describe("GET /health", () => {
  it("responde 200 com o contrato documentado", async () => {
    const app = await createApp({ API_VERSION: "1.0.0-test" });
    const response = await app.inject({ method: "GET", url: "/health" });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toContain("application/json");
    const body = response.json();
    expect(body).toMatchObject({
      status: "ok",
      service: "torres-api",
      version: "1.0.0-test",
      checks: { database: "not_configured" },
    });
    expect(Number.isInteger(body.uptimeSeconds)).toBe(true);
    expect(Number.isNaN(Date.parse(body.timestamp))).toBe(false);
  });

  it("não declara o banco saudável sem verificação real", async () => {
    const app = await createApp({ DATABASE_URL: FAKE_DB_URL });
    const body = (await app.inject({ method: "GET", url: "/health" })).json();
    expect(body.checks.database).toBe("not_checked");
    expect(JSON.stringify(body)).not.toContain("senha_ficticia");
  });

  it("devolve versão nula quando não informada", async () => {
    const body = (await (await createApp()).inject({ method: "GET", url: "/health" })).json();
    expect(body.version).toBeNull();
  });

  it("ignora x-request-id do cliente por padrão e gera o próprio", async () => {
    const app = await createApp();
    const response = await app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-request-id": "req-abc-12345" },
    });
    expect(response.headers["x-request-id"]).not.toBe("req-abc-12345");
    expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("aceita x-request-id bem formado só com proxy confiável configurado", async () => {
    const app = await createApp({ API_TRUST_PROXY: "loopback", API_TRUST_REQUEST_ID: "true" });
    const echoed = await app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-request-id": "req-abc-12345" },
    });
    expect(echoed.headers["x-request-id"]).toBe("req-abc-12345");

    for (const invalid of ["curto", "inválido com espaço", "x".repeat(65)]) {
      const response = await app.inject({ method: "GET", url: "/health", headers: { "x-request-id": invalid } });
      expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    }
  });

  it("ignora x-request-id de cliente fora da faixa confiável mesmo com a opção ligada", async () => {
    const app = await createApp({ API_TRUST_PROXY: "10.0.0.0/8", API_TRUST_REQUEST_ID: "true" });
    const direct = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "203.0.113.9",
      headers: { "x-request-id": "forjado-12345" },
    });
    expect(direct.headers["x-request-id"]).not.toBe("forjado-12345");

    const viaProxy = await app.inject({
      method: "GET",
      url: "/health",
      remoteAddress: "10.1.2.3",
      headers: { "x-request-id": "do-proxy-12345" },
    });
    expect(viaProxy.headers["x-request-id"]).toBe("do-proxy-12345");
  });
});

describe("M6 — IP do cliente", () => {
  async function clientIp(env: Record<string, string>) {
    const app = await createApp(env);
    app.get("/__test/ip", async (request) => ({ ip: request.ip }));
    const response = await app.inject({
      method: "GET",
      url: "/__test/ip",
      remoteAddress: "10.0.0.5",
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    return response.json().ip;
  }

  it("sem proxy confiável, X-Forwarded-For é ignorado", async () => {
    expect(await clientIp({})).toBe("10.0.0.5");
  });

  it("com CIDR, só confia em proxies dentro da faixa", async () => {
    expect(await clientIp({ API_TRUST_PROXY: "10.0.0.0/8" })).toBe("203.0.113.9");
    expect(await clientIp({ API_TRUST_PROXY: "192.168.0.0/16" })).toBe("10.0.0.5");
  });
});

describe("M1 — timeouts aplicados", () => {
  it("configura servidor HTTP com os valores do ApiConfig", async () => {
    const app = await createApp({ API_REQUEST_TIMEOUT_MS: "20000" });
    await app.ready();
    expect(app.initialConfig).toMatchObject({
      requestTimeout: 20_000,
      keepAliveTimeout: 72_000,
      connectionTimeout: 120_000,
    });
    expect(app.server.requestTimeout).toBe(20_000);
    expect(app.server.headersTimeout).toBe(20_000);
    expect(app.server.keepAliveTimeout).toBe(72_000);
    expect(app.server.timeout).toBe(120_000);
  });

  it("handler que excede o prazo recebe 503 padronizado", async () => {
    const app = await createApp({ API_HANDLER_TIMEOUT_MS: "1000" });
    app.get("/__test/slow", async () => new Promise((resolve) => setTimeout(() => resolve({ ok: true }), 1500)));
    const response = await app.inject({ method: "GET", url: "/__test/slow" });
    expect(response.statusCode).toBe(503);
    expect(response.json().error.code).toBe("SERVICE_UNAVAILABLE");
  });
});

describe("tratamento de erros", () => {
  it("responde 404 padronizado para rota inexistente", async () => {
    const response = await (await createApp()).inject({ method: "GET", url: "/nao-existe" });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      error: {
        code: "ROUTE_NOT_FOUND",
        message: "Rota não encontrada.",
        requestId: response.headers["x-request-id"],
      },
    });
  });

  it("oculta detalhes de erro interno fora de development", async () => {
    const app = await createApp();
    app.get("/__test/boom", async () => {
      throw new Error("SELECT * FROM segredo WHERE senha = 'x'");
    });
    const response = await app.inject({ method: "GET", url: "/__test/boom" });
    expect(response.statusCode).toBe(500);
    const body = response.json();
    expect(body.error).toMatchObject({ code: "INTERNAL_ERROR", message: "Erro interno do servidor." });
    expect(response.body).not.toContain("SELECT");
    expect(response.body).not.toContain("stack");
  });

  it("responde 400 com detalhes de validação sem ecoar valores", async () => {
    const app = await createApp();
    app.post(
      "/__test/validate",
      {
        ...ERROR_PIPELINE_TEST_ROUTE,
        schema: {
          body: {
            type: "object",
            required: ["placa"],
            properties: { placa: { type: "string", minLength: 7 } },
          },
        },
      },
      async () => ({ ok: true }),
    );
    const response = await app.inject({
      method: "POST",
      url: "/__test/validate",
      payload: { placa: "ABC" },
    });
    expect(response.statusCode).toBe(400);
    const body = response.json();
    expect(body.error.code).toBe("VALIDATION_ERROR");
    expect(body.error.details[0]).toMatchObject({ location: "body", path: "/placa", rule: "minLength" });
    expect(response.body).not.toContain("ABC");
  });

  it("responde 400 genérico para JSON malformado", async () => {
    const app = await createApp();
    app.post("/__test/json", ERROR_PIPELINE_TEST_ROUTE, async () => ({ ok: true }));
    const response = await app.inject({
      method: "POST",
      url: "/__test/json",
      headers: { "content-type": "application/json" },
      payload: "{ invalido",
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error).toMatchObject({ code: "BAD_REQUEST", message: "Requisição inválida." });
  });

  it("responde 415 para tipo de conteúdo não suportado", async () => {
    const app = await createApp();
    app.post("/__test/json", ERROR_PIPELINE_TEST_ROUTE, async () => ({ ok: true }));
    const response = await app.inject({
      method: "POST",
      url: "/__test/json",
      headers: { "content-type": "application/x-desconhecido" },
      payload: "x",
    });
    expect(response.statusCode).toBe(415);
    expect(response.json().error.code).toBe("UNSUPPORTED_MEDIA_TYPE");
  });

  it("respeita HttpError com status e código explícitos", async () => {
    const app = await createApp();
    app.get("/__test/forbidden", async () => {
      throw new HttpError(403, "TENANT_MISMATCH", "Acesso negado a este recurso.");
    });
    const response = await app.inject({ method: "GET", url: "/__test/forbidden" });
    expect(response.statusCode).toBe(403);
    expect(response.json().error).toMatchObject({
      code: "TENANT_MISMATCH",
      message: "Acesso negado a este recurso.",
    });
  });
});

describe("CORS", () => {
  it("não emite cabeçalhos CORS sem origens configuradas", async () => {
    const response = await (await createApp()).inject({
      method: "GET",
      url: "/health",
      headers: { origin: "https://qualquer.exemplo.test" },
    });
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  });

  it("libera somente origens configuradas", async () => {
    const app = await createApp({ API_CORS_ORIGINS: "https://app.exemplo.test" });
    const allowed = await app.inject({
      method: "GET",
      url: "/health",
      headers: { origin: "https://app.exemplo.test" },
    });
    expect(allowed.headers["access-control-allow-origin"]).toBe("https://app.exemplo.test");

    const denied = await app.inject({
      method: "GET",
      url: "/health",
      headers: { origin: "https://outra.exemplo.test" },
    });
    expect(denied.headers["access-control-allow-origin"]).toBeUndefined();
  });
});

describe("OpenAPI", () => {
  it("publica a especificação quando docs estão habilitados", async () => {
    const app = await createApp({ API_DOCS_ENABLED: "true" });
    const response = await app.inject({ method: "GET", url: "/docs/json" });
    expect(response.statusCode).toBe(200);
    const spec = response.json();
    expect(spec.openapi).toBe("3.1.0");
    expect(spec.paths["/health"].get.responses).toHaveProperty("200");
    expect(spec.paths["/health"].get.responses).toHaveProperty("500");
    expect(spec.components.schemas).toHaveProperty("ErrorResponse");
  });

  it("não expõe /docs quando desabilitado", async () => {
    const response = await (await createApp({ API_DOCS_ENABLED: "false" })).inject({
      method: "GET",
      url: "/docs/json",
    });
    expect(response.statusCode).toBe(404);
  });
});
