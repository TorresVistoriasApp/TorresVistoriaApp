import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { pathWithoutQuery, resolveRequestId } from "../../server/src/infra/logging/logger.ts";

const apps: FastifyInstance[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function createLoggedApp() {
  const lines: Record<string, unknown>[] = [];
  const app = await buildApp({
    config: loadConfig({ NODE_ENV: "test", API_LOG_LEVEL: "info" }),
    logDestination: { write: (chunk) => void lines.push(JSON.parse(chunk)) },
  });
  apps.push(app);
  return { app, lines };
}

describe("logging estruturado", () => {
  it("registra método, caminho, status, tempo e requestId", async () => {
    const { app, lines } = await createLoggedApp();
    const response = await app.inject({ method: "GET", url: "/health" });

    const completed = lines.find((line) => line.msg === "request completed");
    expect(completed).toMatchObject({
      method: "GET",
      path: "/health",
      statusCode: 200,
      requestId: response.headers["x-request-id"],
    });
    expect(typeof completed?.responseTimeMs).toBe("number");
  });

  it("não registra cabeçalhos sensíveis nem query string", async () => {
    const { app, lines } = await createLoggedApp();
    await app.inject({
      method: "GET",
      url: "/health?token=valor-sigiloso&cpf=00000000000",
      headers: {
        authorization: "Bearer valor-sigiloso",
        cookie: "sessao=valor-sigiloso",
      },
    });
    const output = JSON.stringify(lines);
    expect(output).not.toContain("valor-sigiloso");
    expect(output).not.toContain("00000000000");
  });

  it("registra erro interno no servidor", async () => {
    const { app, lines } = await createLoggedApp();
    app.get("/__test/boom", async () => {
      throw new Error("falha interna de teste");
    });
    await app.inject({ method: "GET", url: "/__test/boom" });
    const errorLine = lines.find((line) => line.msg === "unhandled error");
    expect(errorLine).toBeDefined();
    expect(JSON.stringify(errorLine)).toContain("falha interna de teste");
  });
});

describe("helpers de logging", () => {
  it("remove query string e fragmento", () => {
    expect(pathWithoutQuery("/a/b?x=1")).toBe("/a/b");
    expect(pathWithoutQuery("/a#frag")).toBe("/a");
    expect(pathWithoutQuery("/a")).toBe("/a");
  });

  it("sem confiança, sempre gera o próprio request id", () => {
    expect(resolveRequestId("abcdefgh", false)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("com confiança, aceita só request ids bem formados", () => {
    expect(resolveRequestId("abcdefgh", true)).toBe("abcdefgh");
    expect(resolveRequestId("curto", true)).not.toBe("curto");
    expect(resolveRequestId(["a", "b"], true)).toMatch(/^[0-9a-f-]{36}$/);
    expect(resolveRequestId("x".repeat(65), true)).toMatch(/^[0-9a-f-]{36}$/);
  });
});
