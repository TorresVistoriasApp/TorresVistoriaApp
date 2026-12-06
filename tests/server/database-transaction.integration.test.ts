import pg from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../server/src/config/env.ts";
import {
  DatabaseQueryError,
  createPostgresDatabase,
  type Database,
  type DatabaseTransactionError,
  type PoolLike,
} from "../../server/src/infra/database/postgres.ts";
import {
  createTemporaryDatabase,
  requireTestTarget,
  resolveTestDatabaseUrl,
  type TemporaryDatabase,
} from "./support/test-database.ts";

/**
 * P1.3.4C — `db.transaction` contra PostgreSQL REAL e LOCAL.
 *
 * ESCRITO, MAS AINDA NÃO EXECUTADO nesta etapa. Roda só com
 * TORRES_TEST_DATABASE_URL validada por support/test-database.ts (definida mas
 * recusada → os testes falham). Cria `torres_txtest_<aleatório>`, uma tabela de
 * sonda própria (sem migrations), usa só dados sintéticos e remove o banco ao final.
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);

const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";
const TENANT = "00000000-0000-4000-8000-0000000000b2";

class DomainError extends Error {}

describe.skipIf(resolution.status === "absent")("db.transaction no PostgreSQL local (integração)", () => {
  let temp: TemporaryDatabase;
  /** Conexão independente, FORA do pool da API, para observar o que foi confirmado. */
  let observer: pg.Client;
  const opened: Array<{ db: Database; pool: pg.Pool }> = [];

  beforeAll(async () => {
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "tx");
    observer = new pg.Client(temp.clientConfig);
    await observer.connect();
    await observer.query("CREATE TABLE tx_probe (id int PRIMARY KEY, note text NOT NULL)");
    // Unicidade adiada: a violação só aparece no COMMIT.
    await observer.query(
      "CREATE TABLE tx_deferred (id int NOT NULL, CONSTRAINT tx_deferred_key UNIQUE (id) DEFERRABLE INITIALLY DEFERRED)",
    );
  });

  afterEach(async () => {
    await Promise.all(opened.splice(0).map(({ db }) => db.close()));
    await observer.query("TRUNCATE tx_probe, tx_deferred");
  });

  afterAll(async () => {
    try {
      await observer?.end();
    } finally {
      await temp?.drop();
    }
  });

  /** Banco da API sobre o temporário; `poolMax: 1` garante reaproveitar a MESMA conexão física. */
  function openDatabase(poolMax = 1) {
    let pool!: pg.Pool;
    const db = createPostgresDatabase(
      loadConfig({
        NODE_ENV: "test",
        DATABASE_URL: temp.url,
        DATABASE_TLS: "disable",
        DATABASE_POOL_MAX: String(poolMax),
      }).database!,
      {
        logger: { error: () => undefined },
        createPool: (poolConfig) => (pool = new pg.Pool(poolConfig)) as unknown as PoolLike,
      },
    );
    opened.push({ db, pool });
    return { db, pool: () => pool };
  }

  const committed = async () =>
    (await observer.query<{ id: number }>("SELECT id FROM tx_probe ORDER BY id")).rows.map((row) => row.id);

  /** Nenhuma conexão emprestada nem aguardando. */
  const expectPoolIdle = (pool: pg.Pool) => {
    expect(pool.waitingCount).toBe(0);
    expect(pool.totalCount - pool.idleCount).toBe(0);
  };

  it("COMMIT persiste; antes dele, outra conexão não vê os dados", async () => {
    const { db, pool } = openDatabase();
    const result = await db.transaction(async (tx) => {
      await tx.query("INSERT INTO tx_probe (id, note) VALUES ($1, $2), ($3, $4)", [1, "a", 2, "b"]);
      expect(await committed()).toEqual([]); // ainda não confirmado
      return "ok";
    });
    expect(result).toBe("ok");
    expect(await committed()).toEqual([1, 2]);
    expectPoolIdle(pool());
  });

  it("ROLLBACK desfaz tudo e o erro original do callback é relançado", async () => {
    const { db, pool } = openDatabase();
    const original = new DomainError("regra");
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO tx_probe (id, note) VALUES (1, 'a')");
        await tx.query("UPDATE tx_probe SET note = 'b' WHERE id = 1");
        throw original;
      })
      .catch((e: unknown) => e);
    expect(error).toBe(original);
    expect(await committed()).toEqual([]);
    expectPoolIdle(pool());
  });

  it("todas as consultas da transação usam a mesma conexão e a mesma transação", async () => {
    const { db } = openDatabase(4);
    const seen = await db.transaction(async (tx) => {
      const rows = [];
      for (let i = 0; i < 3; i += 1) {
        rows.push(
          (
            await tx.query<{ pid: number; xid: string; started: Date }>(
              "SELECT pg_backend_pid() AS pid, pg_current_xact_id()::text AS xid, transaction_timestamp() AS started",
            )
          ).rows[0]!,
        );
      }
      return rows;
    });
    expect(new Set(seen.map((row) => row.pid)).size).toBe(1);
    expect(new Set(seen.map((row) => row.xid)).size).toBe(1);
    expect(new Set(seen.map((row) => row.started.getTime())).size).toBe(1);
  });

  it("erro de SQL: ROLLBACK, erro seguro e a conexão volta LIMPA para a próxima operação", async () => {
    const { db, pool } = openDatabase(1);
    await db.query("INSERT INTO tx_probe (id, note) VALUES (1, 'existente')");
    const pidBefore = (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;

    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO tx_probe (id, note) VALUES (2, 'novo')");
        await tx.query("INSERT INTO tx_probe (id, note) VALUES (1, 'duplicado')");
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseQueryError);
    expect((error as DatabaseQueryError).code).toBe("PG_23505");
    expect(await committed()).toEqual([1]);

    // Mesma conexão física (pool de 1), fora de transação e utilizável.
    const after = await db.query<{ pid: number; in_tx: boolean }>(
      "SELECT pg_backend_pid() AS pid, pg_current_xact_id_if_assigned() IS NOT NULL OR transaction_timestamp() <> statement_timestamp() AS in_tx",
    );
    expect(after.rows[0]).toEqual({ pid: pidBefore, in_tx: false });
    await db.transaction(async (tx) => void (await tx.query("INSERT INTO tx_probe (id, note) VALUES (3, 'depois')")));
    expect(await committed()).toEqual([1, 3]);
    expectPoolIdle(pool());
  });

  it("erro absorvido pelo callback: nada confirmado (ABORTED) e a conexão segue limpa", async () => {
    const { db, pool } = openDatabase(1);
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO tx_probe (id, note) VALUES (1, 'a')");
        await tx.query("SELECT 1 / 0").catch(() => undefined);
        return "parece ok";
      })
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_ABORTED");
    expect(await committed()).toEqual([]);
    await expect(db.query("SELECT 1")).resolves.toMatchObject({ rowCount: 1 });
    expectPoolIdle(pool());
  });

  it("falha no COMMIT (unicidade adiada): erro seguro, nada confirmado, conexão descartada e pool recuperado", async () => {
    const { db, pool } = openDatabase(1);
    const pidBefore = (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO tx_deferred (id) VALUES (1), (1)"); // só falha no COMMIT
      })
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseQueryError);
    expect((error as DatabaseQueryError).code).toBe("PG_23505");
    expect((await observer.query("SELECT count(*)::int AS n FROM tx_deferred")).rows[0].n).toBe(0);

    // A conexão de estado incerto foi descartada: a próxima é outra conexão física.
    const pidAfter = (await db.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows[0]!.pid;
    expect(pidAfter).not.toBe(pidBefore);
    expectPoolIdle(pool());
  });

  it("db.query dentro do callback é recusado e a transação é desfeita (nada pelo pool global)", async () => {
    const { db, pool } = openDatabase(2);
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO tx_probe (id, note) VALUES (1, 'tx')");
        await db.query("INSERT INTO tx_probe (id, note) VALUES (2, 'pool')");
      })
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_POOL_QUERY");
    expect(await committed()).toEqual([]);
    expectPoolIdle(pool());
  });

  it("aninhamento não suportado: recusado sem pegar outra conexão (pool de 1 não trava)", async () => {
    const { db, pool } = openDatabase(1);
    const error = await db
      .transaction(async () => {
        await db.transaction(async () => undefined);
      })
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_NESTED");
    expectPoolIdle(pool());
  });

  it("SAVEPOINT/COMMIT por tx.query são recusados; a transação é desfeita", async () => {
    const { db } = openDatabase(1);
    for (const statement of ["SAVEPOINT s1", "COMMIT"]) {
      const error = await db
        .transaction(async (tx) => {
          await tx.query("INSERT INTO tx_probe (id, note) VALUES (1, 'a')");
          await tx.query(statement);
        })
        .catch((e: unknown) => e);
      expect((error as DatabaseTransactionError).code, statement).toBe("DATABASE_TRANSACTION_CONTROL");
      expect(await committed(), statement).toEqual([]);
    }
  });

  it("set_config(..., true): contexto visível em toda a transação e descartado ao fim (COMMIT e ROLLBACK)", async () => {
    const { db } = openDatabase(1);
    const read = async (q: { query: Database["query"] }) =>
      (
        await q.query<{ account: string | null; tenant: string | null; pid: number }>(
          "SELECT current_setting('app.account_id', true) AS account, current_setting('app.tenant_id', true) AS tenant, pg_backend_pid() AS pid",
        )
      ).rows[0]!;

    const inside = await db.transaction(async (tx) => {
      await tx.query("SELECT set_config('app.account_id', $1, true)", [ACCOUNT]);
      await tx.query("SELECT set_config('app.tenant_id', $1, true)", [TENANT]);
      await tx.query("SELECT 1"); // consultas seguintes...
      return read(tx); // ...continuam vendo o contexto
    });
    expect(inside).toMatchObject({ account: ACCOUNT, tenant: TENANT });

    // Mesma conexão física (pool de 1), depois do COMMIT: contexto descartado.
    const afterCommit = await read(db);
    expect(afterCommit.pid).toBe(inside.pid);
    expect(afterCommit.account ?? "").toBe("");
    expect(afterCommit.tenant ?? "").toBe("");

    // Depois de ROLLBACK, idem.
    await db
      .transaction(async (tx) => {
        await tx.query("SELECT set_config('app.account_id', $1, true)", [ACCOUNT]);
        throw new DomainError("x");
      })
      .catch(() => undefined);
    const afterRollback = await read(db);
    expect(afterRollback.pid).toBe(inside.pid);
    expect(afterRollback.account ?? "").toBe("");
  });

  it("transações concorrentes em conexões distintas, todas devolvidas ao pool", async () => {
    const { db, pool } = openDatabase(3);
    await Promise.all(
      [1, 2, 3].map((id) =>
        db.transaction(async (tx) => {
          await tx.query("INSERT INTO tx_probe (id, note) VALUES ($1, 'c')", [id]);
          await tx.query("SELECT pg_sleep(0.05)");
        }),
      ),
    );
    expect(await committed()).toEqual([1, 2, 3]);
    expectPoolIdle(pool());
  });
});
