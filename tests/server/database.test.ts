import { createServer, type Server, type Socket } from "node:net";
import pg from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import {
  DatabaseQueryError,
  DatabaseUnavailableError,
  buildPoolConfig,
  createPostgresDatabase,
  toDatabaseError,
  type PoolClientLike,
  type PoolLike,
  type QueryResult,
} from "../../server/src/infra/database/postgres.ts";

const PASSWORD = "senhaBancoFicticia";

function databaseConfig(env: Record<string, string> = {}, url?: string): DatabaseConfig {
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: url ?? `postgresql://usuario_ficticio:${PASSWORD}@127.0.0.1:5432/torres_teste`,
    ...env,
  });
  return config.database!;
}

/**
 * Pool falso controlável. Consultas (pool.query e client.query) consomem a fila
 * `behaviors`; aquisições (connect) consomem `connects`. Sem item na fila, sucesso.
 */
function fakePool() {
  const behaviors: Array<(config: { query_timeout?: number }) => Promise<QueryResult>> = [];
  const connects: Array<() => Promise<PoolClientLike>> = [];
  let errorListener: ((error: Error) => void) | undefined;

  const runQuery = async (config: { query_timeout?: number }) => {
    const next = behaviors.shift();
    return next ? next(config) : { rows: [{ "?column?": 1 }], rowCount: 1 };
  };
  const client = { query: vi.fn(runQuery), release: vi.fn() } satisfies PoolClientLike;

  const pool = {
    query: vi.fn(runQuery),
    connect: vi.fn(async () => {
      const next = connects.shift();
      return next ? next() : client;
    }),
    end: vi.fn(async () => undefined),
    on: vi.fn((_event: "error", listener: (error: Error) => void) => {
      errorListener = listener;
    }),
  } satisfies PoolLike;

  return {
    pool,
    client,
    failNext: (error: unknown) => behaviors.push(() => Promise.reject(error)),
    /** Consulta que só termina pelo query_timeout, como o driver real faz. */
    hangNextQueryUntilTimeout: () =>
      behaviors.push(
        (config) =>
          new Promise((_resolve, reject) =>
            setTimeout(() => reject(new Error("Query read timeout")), config.query_timeout ?? 60_000),
          ),
      ),
    /** Próxima aquisição fica pendente até o teste resolvê-la ou rejeitá-la. */
    holdNextConnect: () => {
      let resolve!: (client: PoolClientLike) => void;
      let reject!: (error: unknown) => void;
      connects.push(() => new Promise<PoolClientLike>((res, rej) => ((resolve = res), (reject = rej))));
      return { resolveLate: () => resolve(client), rejectLate: (error: unknown) => reject(error) };
    },
    failNextConnect: (error: unknown) => connects.push(() => Promise.reject(error)),
    emitIdleError: (error: Error) => errorListener?.(error),
  };
}

function pgError(code: string, extra: Record<string, unknown> = {}) {
  return Object.assign(new Error(`erro com cpf 12345678909 e ${PASSWORD}`), { code, ...extra });
}

function collectingLogger() {
  const entries: unknown[] = [];
  return { logger: { error: (object: Record<string, unknown>, message: string) => entries.push({ object, message }) }, entries };
}

describe("buildPoolConfig", () => {
  it("deriva opções seguras do ApiConfig", () => {
    const config = databaseConfig({ DATABASE_POOL_MAX: "5", DATABASE_STATEMENT_TIMEOUT_MS: "8000" });
    expect(buildPoolConfig(config)).toMatchObject({
      max: 5,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 30_000,
      statement_timeout: 8_000,
      query_timeout: 9_000,
      application_name: "torres-api",
    });
  });

  it("TLS: verify exige certificado válido; disable desliga; não definido fica a cargo da URL padrão", () => {
    expect(buildPoolConfig(databaseConfig({ DATABASE_TLS: "verify" })).ssl).toEqual({ rejectUnauthorized: true });
    expect(buildPoolConfig(databaseConfig({ DATABASE_TLS: "disable" })).ssl).toBe(false);
    expect(buildPoolConfig(databaseConfig()).ssl).toBeUndefined();
  });
});

describe("toDatabaseError", () => {
  it.each([
    ["ECONNREFUSED", Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" })],
    ["timeout de conexão", new Error("timeout exceeded when trying to connect")],
    ["conexão encerrada", new Error("Connection terminated unexpectedly")],
    ["servidor encerrando (57P01)", pgError("57P01")],
    ["classe 08", pgError("08006")],
    ["credencial inválida (28P01)", pgError("28P01")],
  ])("%s → indisponível (503)", (_name, error) => {
    const converted = toDatabaseError(error);
    expect(converted).toBeInstanceOf(DatabaseUnavailableError);
    expect(converted.statusCode).toBe(503);
  });

  it("erro de consulta vira 500 só com o SQLSTATE, sem mensagem, detail ou query", () => {
    const converted = toDatabaseError(
      pgError("23505", { detail: "Key (cpf)=(12345678909) already exists.", query: "SELECT * FROM x" }),
    );
    expect(converted).toBeInstanceOf(DatabaseQueryError);
    expect(converted.statusCode).toBe(500);
    expect(converted.code).toBe("PG_23505");
    const serialized = JSON.stringify({ ...converted, message: converted.message });
    expect(serialized).not.toContain("12345678909");
    expect(serialized).not.toContain(PASSWORD);
    expect(serialized).not.toContain("SELECT");
  });
});

describe("createPostgresDatabase (pool falso)", () => {
  it("conexão bem-sucedida: query normal usa pool.query; ping usa conexão dedicada e a devolve", async () => {
    const fake = fakePool();
    const db = createPostgresDatabase(databaseConfig(), { logger: collectingLogger().logger, createPool: () => fake.pool });
    await expect(db.query("SELECT $1::int AS n", [1])).resolves.toMatchObject({ rowCount: 1 });
    expect(fake.pool.query).toHaveBeenCalledWith({ text: "SELECT $1::int AS n", values: [1] });

    await expect(db.ping()).resolves.toBeUndefined();
    const [[pingConfig]] = fake.client.query.mock.calls as unknown as [[{ text: string; query_timeout: number }]];
    expect(pingConfig.text).toBe("SELECT 1");
    expect(pingConfig.query_timeout).toBeGreaterThan(0);
    expect(pingConfig.query_timeout).toBeLessThanOrEqual(2_000);
    expect(fake.client.release).toHaveBeenCalledExactlyOnceWith();
  });

  it("falha durante consulta é convertida em erro seguro", async () => {
    const fake = fakePool();
    const db = createPostgresDatabase(databaseConfig(), { logger: collectingLogger().logger, createPool: () => fake.pool });
    fake.failNext(pgError("42P01", { query: "SELECT * FROM tabela_inexistente" }));
    const error = await db.query("SELECT * FROM tabela_inexistente").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseQueryError);
    expect((error as Error).message).not.toContain("tabela_inexistente");
  });

  it("banco indisponível e recuperação: volta a responder sem recriar o pool", async () => {
    const fake = fakePool();
    const db = createPostgresDatabase(databaseConfig(), { logger: collectingLogger().logger, createPool: () => fake.pool });
    fake.failNextConnect(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    await expect(db.ping()).rejects.toBeInstanceOf(DatabaseUnavailableError);
    await expect(db.ping()).resolves.toBeUndefined();
  });

  describe("I-1 — prazo total do ping", () => {
    const HEALTH_MS = 150;
    const config = () => databaseConfig({ DATABASE_HEALTH_TIMEOUT_MS: String(HEALTH_MS) });

    it("aquisição pendurada: rejeita dentro do prazo e devolve ao pool a conexão que chegar depois", async () => {
      const fake = fakePool();
      const pending = fake.holdNextConnect();
      const db = createPostgresDatabase(config(), { logger: collectingLogger().logger, createPool: () => fake.pool });

      const started = Date.now();
      await expect(db.ping()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(HEALTH_MS - 5);
      expect(elapsed).toBeLessThan(HEALTH_MS + 400);

      expect(fake.client.release).not.toHaveBeenCalled();
      pending.resolveLate();
      await vi.waitFor(() => expect(fake.client.release).toHaveBeenCalledExactlyOnceWith());
      expect(fake.client.query).not.toHaveBeenCalled();
    });

    it("aquisição pendurada que falha depois: erro tardio absorvido, sem rejeição não tratada", async () => {
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      try {
        const fake = fakePool();
        const pending = fake.holdNextConnect();
        const db = createPostgresDatabase(config(), { logger: collectingLogger().logger, createPool: () => fake.pool });
        await expect(db.ping()).rejects.toBeInstanceOf(DatabaseUnavailableError);
        pending.rejectLate(new Error("timeout exceeded when trying to connect"));
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unhandled).not.toHaveBeenCalled();
      } finally {
        process.off("unhandledRejection", unhandled);
      }
    });

    it("consulta pendurada: usa só o tempo restante e descarta a conexão", async () => {
      const fake = fakePool();
      fake.hangNextQueryUntilTimeout();
      const db = createPostgresDatabase(config(), { logger: collectingLogger().logger, createPool: () => fake.pool });

      const started = Date.now();
      await expect(db.ping()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(Date.now() - started).toBeLessThan(HEALTH_MS + 400);

      const [[pingConfig]] = fake.client.query.mock.calls;
      expect(pingConfig.query_timeout).toBeLessThanOrEqual(HEALTH_MS);
      const [releaseArg] = fake.client.release.mock.calls[0]!;
      expect(releaseArg).toBeInstanceOf(Error); // release(erro) → pool descarta a conexão
    });

    it("falha de SQL no ping descarta a conexão e mantém a classificação do erro", async () => {
      const fake = fakePool();
      fake.failNext(pgError("57P01"));
      const db = createPostgresDatabase(config(), { logger: collectingLogger().logger, createPool: () => fake.pool });
      await expect(db.ping()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(fake.client.release.mock.calls[0]![0]).toBeInstanceOf(Error);
    });

    it("ping após close() falha sem tocar no pool", async () => {
      const fake = fakePool();
      const db = createPostgresDatabase(config(), { logger: collectingLogger().logger, createPool: () => fake.pool });
      await db.close();
      await expect(db.ping()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(fake.pool.connect).not.toHaveBeenCalled();
    });
  });

  it("erro em conexão ociosa é registrado (sem derrubar o processo) e sanitizado", () => {
    const fake = fakePool();
    const { logger, entries } = collectingLogger();
    createPostgresDatabase(databaseConfig(), { logger, createPool: () => fake.pool });
    fake.emitIdleError(pgError("57P01"));
    expect(entries).toHaveLength(1);
    expect(JSON.stringify(entries)).not.toContain(PASSWORD);
  });

  it("encerramento: end() uma única vez e consultas posteriores falham como indisponível", async () => {
    const fake = fakePool();
    const db = createPostgresDatabase(databaseConfig(), { logger: collectingLogger().logger, createPool: () => fake.pool });
    await Promise.all([db.close(), db.close()]);
    expect(fake.pool.end).toHaveBeenCalledTimes(1);
    await expect(db.query("SELECT 1")).rejects.toBeInstanceOf(DatabaseUnavailableError);
  });
});

describe("createPostgresDatabase (driver pg real, sem banco)", () => {
  const servers: Server[] = [];
  const sockets: Socket[] = [];
  afterEach(async () => {
    // server.close() espera as conexões abertas: o driver pode ter deixado o socket pendurado.
    sockets.splice(0).forEach((socket) => socket.destroy());
    await Promise.all(servers.splice(0).map((server) => new Promise((resolve) => server.close(resolve))));
  });

  /** Porta livre sem ninguém escutando: conexão recusada de verdade. */
  async function closedPort(): Promise<number> {
    const server = createServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    await new Promise((resolve) => server.close(resolve));
    return port;
  }

  it("porta fechada → DatabaseUnavailableError, sem vazar credenciais", async () => {
    const port = await closedPort();
    const { logger, entries } = collectingLogger();
    const db = createPostgresDatabase(
      databaseConfig({}, `postgresql://usuario_ficticio:${PASSWORD}@127.0.0.1:${port}/torres_teste`),
      { logger },
    );
    const error = await db.ping().catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect(JSON.stringify({ message: (error as Error).message, entries })).not.toContain(PASSWORD);
    await db.close();
  });

  /** Servidor TCP que aceita a conexão e nunca responde ao protocolo PostgreSQL. */
  async function silentServer(): Promise<{ server: Server; port: number }> {
    const server = createServer((socket) => {
      sockets.push(socket);
      // Lê e descarta (sem responder). Socket pausado não processaria o FIN do
      // cliente, e o servidor contaria como aberta uma conexão já fechada.
      socket.resume();
      socket.on("error", () => undefined);
    });
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    return { server, port: (server.address() as { port: number }).port };
  }

  const connectionsOf = (server: Server) =>
    new Promise<number>((resolve, reject) => server.getConnections((error, count) => (error ? reject(error) : resolve(count))));

  it("servidor que aceita e não responde → timeout de conexão vira indisponível", async () => {
    const { port } = await silentServer();
    const db = createPostgresDatabase(
      databaseConfig(
        { DATABASE_CONNECT_TIMEOUT_MS: "500", DATABASE_HEALTH_TIMEOUT_MS: "800" },
        `postgresql://usuario_ficticio:${PASSWORD}@127.0.0.1:${port}/torres_teste`,
      ),
      { logger: collectingLogger().logger },
    );
    await expect(db.ping()).rejects.toBeInstanceOf(DatabaseUnavailableError);
    await db.close();
  });

  it("I-1: prazo total respeitado mesmo com timeout de conexão maior; nada fica pendente depois", async () => {
    const { server, port } = await silentServer();
    let pool: pg.Pool | undefined;
    const db = createPostgresDatabase(
      databaseConfig(
        // Antes da correção o ping levaria ~connect (1500) + health (300).
        { DATABASE_CONNECT_TIMEOUT_MS: "1500", DATABASE_HEALTH_TIMEOUT_MS: "300" },
        `postgresql://usuario_ficticio:${PASSWORD}@127.0.0.1:${port}/torres_teste`,
      ),
      {
        logger: collectingLogger().logger,
        createPool: (poolConfig) => (pool = new pg.Pool(poolConfig)) as unknown as PoolLike,
      },
    );

    const started = Date.now();
    await expect(db.ping()).rejects.toBeInstanceOf(DatabaseUnavailableError);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(290);
    expect(elapsed).toBeLessThan(900);

    // A aquisição abandonada é encerrada pelo próprio pool no connectionTimeoutMillis:
    // sem clientes, sem fila de espera e sem sockets abertos no servidor.
    await vi.waitFor(
      async () => {
        expect(pool!.totalCount).toBe(0);
        expect(pool!.waitingCount).toBe(0);
        expect(await connectionsOf(server)).toBe(0);
      },
      { timeout: 4_000, interval: 50 },
    );
    await db.close();
  });
});
