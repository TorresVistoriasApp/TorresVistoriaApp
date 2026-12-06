import { createServer, type Server, type Socket } from "node:net";
import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import pg from "pg";
import {
  DatabaseUnavailableError,
  createPostgresDatabase,
  type Database,
  type PoolLike,
} from "../../server/src/infra/database/postgres.ts";

const PASSWORD = "senhaBancoFicticia";
const DB_URL = `postgresql://usuario_ficticio:${PASSWORD}@db.exemplo.test:5432/torres`;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

function fakeDatabase(ping: () => Promise<void> = async () => undefined): Database & {
  ping: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
} {
  return {
    query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    transaction: vi.fn(async () => {
      throw new Error("transação não usada por /health");
    }),
    ping: vi.fn(ping),
    close: vi.fn(async () => undefined),
  };
}

async function createApp(database: Database | null, env: Record<string, string> = {}) {
  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig({ NODE_ENV: "test", API_LOG_LEVEL: "info", DATABASE_URL: DB_URL, ...env }),
    database,
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);
  return { app, logs: () => lines.join("") };
}

describe("GET /health/ready", () => {
  it("200 ready quando o banco responde", async () => {
    const { app } = await createApp(fakeDatabase());
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ status: "ready", checks: { database: "ok" } });
  });

  it("503 not_ready quando o banco está indisponível, sem detalhes internos", async () => {
    const database = fakeDatabase(async () => {
      throw new DatabaseUnavailableError("ECONNREFUSED");
    });
    const { app, logs } = await createApp(database);
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: "not_ready", checks: { database: "unavailable" } });
    expect(response.body).not.toContain("ECONNREFUSED");
    expect(response.body).not.toContain(PASSWORD);
    expect(logs()).not.toContain(PASSWORD);
  });

  it("erro inesperado do ping também é not_ready e não vaza a mensagem", async () => {
    const database = fakeDatabase(async () => {
      throw Object.assign(new Error(`falha ${DB_URL} cpf 12345678909`), { detail: "segredo" });
    });
    const { app, logs } = await createApp(database);
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(503);
    for (const output of [response.body, logs()]) {
      expect(output).not.toContain(PASSWORD);
      expect(output).not.toContain("12345678909");
      expect(output).not.toContain("segredo");
    }
  });

  it("recupera: not_ready enquanto o banco está fora, ready quando volta", async () => {
    let available = false;
    const { app } = await createApp(
      fakeDatabase(async () => {
        if (!available) throw new DatabaseUnavailableError("ECONNREFUSED");
      }),
    );
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(503);
    available = true;
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
  });

  it("503 not_configured sem DATABASE_URL", async () => {
    const app = await buildApp({ config: loadConfig({ NODE_ENV: "test" }) });
    apps.push(app);
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: "not_ready", checks: { database: "not_configured" } });
    expect(app.db).toBeNull();
  });

  it("/health (liveness) continua 200 mesmo com banco fora", async () => {
    const { app } = await createApp(
      fakeDatabase(async () => {
        throw new DatabaseUnavailableError("ECONNREFUSED");
      }),
    );
    const response = await app.inject({ method: "GET", url: "/health" });
    expect(response.statusCode).toBe(200);
    expect(response.json().checks.database).toBe("not_checked");
  });
});

describe("ciclo de vida do banco no Fastify", () => {
  it("banco fora no startup não impede a subida e registra aviso sanitizado", async () => {
    const database = fakeDatabase(async () => {
      throw new DatabaseUnavailableError("ECONNREFUSED");
    });
    const { app, logs } = await createApp(database);
    await expect(app.ready()).resolves.toBeDefined();
    expect(logs()).toContain("database unavailable at startup");
    expect(logs()).not.toContain(PASSWORD);
  });

  it("app.close() fecha o pool exatamente uma vez", async () => {
    const database = fakeDatabase();
    const { app } = await createApp(database);
    await app.ready();
    await app.close();
    apps.splice(apps.indexOf(app), 1);
    expect(database.close).toHaveBeenCalledTimes(1);
  });

  it("expõe app.db para os módulos", async () => {
    const database = fakeDatabase();
    const { app } = await createApp(database);
    expect(app.db).toBe(database);
  });
});

describe("I-1 — prazo total com o driver pg real", () => {
  const sockets: Socket[] = [];
  const servers: Server[] = [];
  afterEach(async () => {
    sockets.splice(0).forEach((socket) => socket.destroy());
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  /** Aceita TCP e nunca responde ao protocolo PostgreSQL (rede/firewall "travado"). */
  async function silentDatabaseUrl(): Promise<string> {
    const server = createServer((socket) => {
      sockets.push(socket);
      socket.resume();
      socket.on("error", () => undefined);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    return `postgresql://usuario_ficticio:${PASSWORD}@127.0.0.1:${port}/torres`;
  }

  async function realApp() {
    const lines: string[] = [];
    const app = await buildApp({
      config: loadConfig({
        NODE_ENV: "test",
        API_LOG_LEVEL: "info",
        DATABASE_URL: await silentDatabaseUrl(),
        DATABASE_TLS: "disable",
        // Timeout de conexão bem maior que o do health: antes da correção, somavam-se.
        DATABASE_CONNECT_TIMEOUT_MS: "1500",
        DATABASE_HEALTH_TIMEOUT_MS: "300",
      }),
      logDestination: { write: (chunk) => void lines.push(chunk) },
    });
    apps.push(app);
    return { app, logs: () => lines.join("") };
  }

  it("a inicialização não fica presa aguardando o banco", async () => {
    const { app, logs } = await realApp();
    const started = Date.now();
    await app.ready();
    expect(Date.now() - started).toBeLessThan(900);
    expect(logs()).toContain("database unavailable at startup");
    expect(logs()).not.toContain(PASSWORD);
  });

  it("readiness repetido sob indisponibilidade prolongada: recursos limitados e liberados depois", async () => {
    const url = await silentDatabaseUrl();
    const server = servers.at(-1)!;
    const connections = () =>
      new Promise<number>((resolve, reject) => server.getConnections((e, n) => (e ? reject(e) : resolve(n))));
    const config = loadConfig({
      NODE_ENV: "test",
      API_RATE_LIMIT_ENABLED: "false",
      DATABASE_URL: url,
      DATABASE_TLS: "disable",
      DATABASE_POOL_MAX: "3",
      DATABASE_CONNECT_TIMEOUT_MS: "1500",
      DATABASE_HEALTH_TIMEOUT_MS: "300",
    });
    let pool: pg.Pool | undefined;
    const database = createPostgresDatabase(config.database!, {
      logger: { error: () => undefined },
      createPool: (poolConfig) => (pool = new pg.Pool(poolConfig)) as unknown as PoolLike,
    });
    const app = await buildApp({ config, database });
    apps.push(app);
    await app.ready();

    let maxSockets = 0;
    let slowest = 0;
    const probe = async () => {
      const started = Date.now();
      const response = await app.inject({ method: "GET", url: "/health/ready" });
      slowest = Math.max(slowest, Date.now() - started);
      expect(response.statusCode).toBe(503);
      maxSockets = Math.max(maxSockets, pool!.totalCount, await connections());
    };

    // Sequência que dura mais que o connectionTimeoutMillis (6 × ~300ms > 1500ms) + rajada concorrente.
    for (let index = 0; index < 6; index += 1) await probe();
    await Promise.all(Array.from({ length: 30 }, probe));

    expect(slowest).toBeLessThan(900); // cada resposta respeita o prazo do health
    expect(maxSockets).toBeLessThanOrEqual(3); // nunca passa do máximo do pool

    // Sem novas chamadas, aquisições abandonadas e fila expiram pelo próprio pool.
    await vi.waitFor(
      async () => {
        expect(pool!.totalCount).toBe(0);
        expect(pool!.waitingCount).toBe(0);
        expect(await connections()).toBe(0);
      },
      { timeout: 5_000, interval: 100 },
    );
    // Limite só deste teste: ~2s de chamadas + até 1,5s de expiração pelo pool.
  }, 15_000);

  it("/health/ready responde 503 dentro do prazo configurado", async () => {
    const { app } = await realApp();
    await app.ready();
    const started = Date.now();
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    const elapsed = Date.now() - started;
    expect(response.statusCode).toBe(503);
    expect(response.json()).toEqual({ status: "not_ready", checks: { database: "unavailable" } });
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(900);
  });
});

describe("OpenAPI", () => {
  it("documenta /health/ready com 200 e 503", async () => {
    const { app } = await createApp(fakeDatabase(), { API_DOCS_ENABLED: "true" });
    const spec = (await app.inject({ method: "GET", url: "/docs/json" })).json();
    expect(Object.keys(spec.paths["/health/ready"].get.responses)).toEqual(
      expect.arrayContaining(["200", "503"]),
    );
  });
});
