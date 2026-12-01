import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function createApp(env: Record<string, string> = {}) {
  const app = await buildApp({ config: loadConfig({ NODE_ENV: "test", ...env }) });
  apps.push(app);
  return app;
}

/** Faz `count` requisições a partir do mesmo IP/cabeçalhos e devolve a última resposta. */
async function hit(
  app: FastifyInstance,
  count: number,
  options: { url?: string; remoteAddress?: string; headers?: Record<string, string> } = {},
) {
  let response = await app.inject({ method: "GET", url: options.url ?? "/__test/ping", ...options });
  for (let index = 1; index < count; index += 1) {
    response = await app.inject({ method: "GET", url: options.url ?? "/__test/ping", ...options });
  }
  return response;
}

async function appWithPing(env: Record<string, string>) {
  const app = await createApp(env);
  app.get("/__test/ping", async () => ({ ok: true }));
  return app;
}

describe("A — cabeçalhos de segurança (helmet)", () => {
  const EXPECTED_HEADERS = {
    "content-security-policy": "default-src 'none';base-uri 'none';form-action 'none';frame-ancestors 'none'",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "referrer-policy": "no-referrer",
    "strict-transport-security": "max-age=31536000; includeSubDomains",
    "cross-origin-resource-policy": "same-origin",
    "cross-origin-opener-policy": "same-origin",
    "x-dns-prefetch-control": "off",
    "x-permitted-cross-domain-policies": "none",
  };

  it("aplica a política de API em /health", async () => {
    const response = await (await createApp()).inject({ method: "GET", url: "/health" });
    expect(response.headers).toMatchObject(EXPECTED_HEADERS);
    expect(response.headers["x-powered-by"]).toBeUndefined();
    expect(response.headers["x-xss-protection"]).toBeUndefined();
  });

  it("aplica a mesma política em respostas de erro (404 e 500)", async () => {
    const app = await createApp();
    app.get("/__test/boom", async () => {
      throw new Error("x");
    });
    for (const url of ["/nao-existe", "/__test/boom"]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.headers).toMatchObject(EXPECTED_HEADERS);
    }
  });

  it("development não afrouxa a política", async () => {
    const response = await (await createApp({ NODE_ENV: "development", API_LOG_LEVEL: "silent" })).inject({
      method: "GET",
      url: "/health",
    });
    expect(response.headers).toMatchObject(EXPECTED_HEADERS);
  });

  it("docs usam a CSP própria do Swagger UI, sem unsafe-inline, só no escopo /docs", async () => {
    const app = await createApp({ API_DOCS_ENABLED: "true" });
    const docs = await app.inject({ method: "GET", url: "/docs" });
    expect(docs.statusCode).toBe(200);
    const csp = String(docs.headers["content-security-policy"]);
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("object-src 'none'");
    expect(csp).not.toContain("unsafe-inline");
    expect(csp).not.toContain("unsafe-eval");
    expect(csp).not.toContain("upgrade-insecure-requests");
    expect(csp).toContain("frame-ancestors 'self'");
    expect(docs.headers["x-content-type-options"]).toBe("nosniff");

    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.headers["content-security-policy"]).toBe(EXPECTED_HEADERS["content-security-policy"]);
  });
});

describe("B — rate limit", () => {
  it("permite requisições dentro do limite com cabeçalhos informativos", async () => {
    const app = await appWithPing({ API_RATE_LIMIT_MAX: "3" });
    const response = await hit(app, 3);
    expect(response.statusCode).toBe(200);
    expect(response.headers["x-ratelimit-limit"]).toBe("3");
    expect(response.headers["x-ratelimit-remaining"]).toBe("0");
    expect(response.headers["x-ratelimit-reset"]).toBeDefined();
  });

  it("responde 429 padronizado ao exceder, com Retry-After e headers de segurança", async () => {
    const app = await appWithPing({ API_RATE_LIMIT_MAX: "3" });
    const response = await hit(app, 4);
    expect(response.statusCode).toBe(429);
    expect(response.headers["retry-after"]).toBeDefined();
    expect(response.headers["x-request-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    const body = response.json();
    expect(body.error).toMatchObject({
      code: "RATE_LIMITED",
      message: "Muitas requisições. Tente novamente em instantes.",
      requestId: response.headers["x-request-id"],
    });
    expect(body.error.details.retryAfterSeconds).toBeGreaterThanOrEqual(1);
  });

  it("isola os contadores por cliente", async () => {
    const app = await appWithPing({ API_RATE_LIMIT_MAX: "2" });
    expect((await hit(app, 3, { remoteAddress: "198.51.100.1" })).statusCode).toBe(429);
    expect((await hit(app, 1, { remoteAddress: "198.51.100.2" })).statusCode).toBe(200);
  });

  it("agrupa IPv6 do mesmo bloco para impedir rotação de endereços", async () => {
    const app = await appWithPing({ API_RATE_LIMIT_MAX: "2" });
    await hit(app, 2, { remoteAddress: "2001:db8:abcd:12::1" });
    const rotated = await hit(app, 1, { remoteAddress: "2001:db8:abcd:12::ffff" });
    expect(rotated.statusCode).toBe(429);
  });

  it("sem proxy confiável, X-Forwarded-For forjado não contorna o limite", async () => {
    const app = await appWithPing({ API_RATE_LIMIT_MAX: "2" });
    await hit(app, 2, { remoteAddress: "198.51.100.7" });
    for (const forged of ["203.0.113.1", "203.0.113.2", "203.0.113.3"]) {
      const response = await hit(app, 1, {
        remoteAddress: "198.51.100.7",
        headers: { "x-forwarded-for": forged },
      });
      expect(response.statusCode).toBe(429);
    }
  });

  it("com proxy confiável, limita por cliente real e isola clientes atrás do proxy", async () => {
    const app = await appWithPing({ API_RATE_LIMIT_MAX: "2", API_TRUST_PROXY: "10.0.0.0/8" });
    const viaProxy = (client: string) => ({ remoteAddress: "10.0.0.2", headers: { "x-forwarded-for": client } });

    expect((await hit(app, 3, viaProxy("203.0.113.10"))).statusCode).toBe(429);
    expect((await hit(app, 1, viaProxy("203.0.113.11"))).statusCode).toBe(200);
  });

  it("com proxy confiável, cliente direto fora da faixa não forja o IP", async () => {
    const app = await appWithPing({ API_RATE_LIMIT_MAX: "2", API_TRUST_PROXY: "10.0.0.0/8" });
    await hit(app, 2, { remoteAddress: "198.51.100.9" });
    const forged = await hit(app, 1, {
      remoteAddress: "198.51.100.9",
      headers: { "x-forwarded-for": "203.0.113.99" },
    });
    expect(forged.statusCode).toBe(429);
  });

  it("endpoint de saúde tem limite próprio, mais folgado que o geral", async () => {
    const app = await appWithPing({ API_RATE_LIMIT_MAX: "2", API_RATE_LIMIT_HEALTH_MAX: "5" });
    expect((await hit(app, 3, { url: "/__test/ping" })).statusCode).toBe(429);

    const health = await hit(app, 5, { url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.headers["x-ratelimit-limit"]).toBe("5");
    expect((await hit(app, 1, { url: "/health" })).statusCode).toBe(429);
  });

  it("rotas inexistentes também são limitadas (varredura)", async () => {
    const app = await createApp({ API_RATE_LIMIT_MAX: "2" });
    await hit(app, 2, { url: "/nao-existe-1" });
    const response = await hit(app, 1, { url: "/nao-existe-2" });
    expect(response.statusCode).toBe(429);
  });

  it("rota pode ajustar o próprio limite", async () => {
    const app = await createApp({ API_RATE_LIMIT_MAX: "10" });
    app.get("/__test/strict", { config: { rateLimit: { max: 1 } } }, async () => ({ ok: true }));
    expect((await hit(app, 2, { url: "/__test/strict" })).statusCode).toBe(429);
  });

  it("pode ser desligado fora de production", async () => {
    const app = await appWithPing({ API_RATE_LIMIT_ENABLED: "false", API_RATE_LIMIT_MAX: "1" });
    const response = await hit(app, 5);
    expect(response.statusCode).toBe(200);
    expect(response.headers["x-ratelimit-limit"]).toBeUndefined();
  });
});
