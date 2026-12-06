import pg from "pg";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import {
  createPostgresDatabase,
  DatabaseQueryError,
  DatabaseUnavailableError,
  type PoolLike,
} from "../../server/src/infra/database/postgres.ts";
import { requireTestTarget, resolveTestDatabaseUrl, testDatabaseUrl } from "./support/test-database.ts";

/**
 * Teste contra um PostgreSQL REAL e LOCAL (infra/postgres/compose.yaml).
 * Só roda quando TORRES_TEST_DATABASE_URL está definida; caso contrário é
 * ignorado (CI e máquinas sem Docker). Definida mas recusada (destino não
 * local, parâmetros como ?host=/?hostaddr=/service, etc.) → os testes FALHAM.
 * A API recebe uma URL remontada só com os campos validados (support/test-database.ts).
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);

describe.skipIf(resolution.status === "absent")("PostgreSQL local (integração)", () => {
  let url: string;
  beforeAll(() => {
    url = testDatabaseUrl(requireTestTarget(resolution));
  });
  const config = () => loadConfig({ NODE_ENV: "test", DATABASE_URL: url, DATABASE_TLS: "disable" });

  it("conecta, consulta e fecha o pool", async () => {
    const db = createPostgresDatabase(config().database!, { logger: { error: () => undefined } });
    await db.ping();
    const result = await db.query<{ version: string }>("SELECT version() AS version");
    expect(result.rows[0]?.version).toMatch(/^PostgreSQL/);
    await db.close();
  });

  it("erro de SQL real vira DatabaseQueryError com SQLSTATE", async () => {
    const db = createPostgresDatabase(config().database!, { logger: { error: () => undefined } });
    const error = await db.query("SELECT * FROM tabela_que_nao_existe").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseQueryError);
    expect((error as DatabaseQueryError).code).toBe("PG_42P01");
    await db.close();
  });

  it("statement_timeout é aplicado pelo servidor", async () => {
    const db = createPostgresDatabase(
      loadConfig({ NODE_ENV: "test", DATABASE_URL: url, DATABASE_TLS: "disable", DATABASE_STATEMENT_TIMEOUT_MS: "200" })
        .database!,
      { logger: { error: () => undefined } },
    );
    const error = await db.query("SELECT pg_sleep(2)").catch((e: unknown) => e);
    expect((error as DatabaseQueryError).code).toBe("PG_57014");
    await db.close();
  });

  it("I-1: pool saturado — ping respeita o prazo total e o pool volta ao normal", async () => {
    let pool: pg.Pool | undefined;
    const db = createPostgresDatabase(
      loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: url,
        DATABASE_TLS: "disable",
        DATABASE_POOL_MAX: "1",
        DATABASE_HEALTH_TIMEOUT_MS: "300",
      }).database!,
      {
        logger: { error: () => undefined },
        createPool: (poolConfig) => (pool = new pg.Pool(poolConfig)) as unknown as PoolLike,
      },
    );
    try {
      // Ocupa a única conexão por ~1,2s (somente leitura).
      const busy = db.query("SELECT pg_sleep(1.2)");
      await new Promise((resolve) => setTimeout(resolve, 100));

      const started = Date.now();
      await expect(db.ping()).rejects.toBeInstanceOf(DatabaseUnavailableError);
      expect(Date.now() - started).toBeLessThan(800);

      await busy;
      // A aquisição abandonada recebeu a conexão depois e a devolveu ao pool.
      await vi.waitFor(() => {
        expect(pool!.waitingCount).toBe(0);
        expect(pool!.totalCount - pool!.idleCount).toBe(0);
      });
      await expect(db.ping()).resolves.toBeUndefined();
    } finally {
      await db.close();
    }
  });

  it("/health/ready responde ready com o banco real", async () => {
    const app = await buildApp({ config: config() });
    const response = await app.inject({ method: "GET", url: "/health/ready" });
    expect(response.json()).toEqual({ status: "ready", checks: { database: "ok" } });
    await app.close();
  });
});
