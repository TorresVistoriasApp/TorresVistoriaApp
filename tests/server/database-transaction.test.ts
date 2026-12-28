import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, type DatabaseConfig } from "../../server/src/config/env.ts";
import {
  DatabaseCommitUncertainError,
  DatabaseQueryError,
  DatabaseStatementError,
  DatabaseTransactionError,
  DatabaseUnavailableError,
  createPostgresDatabase,
  type DatabaseTransaction,
  type PoolClientLike,
  type PoolLike,
  type QueryResult,
} from "../../server/src/infra/database/postgres.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { replacePasswordHashIfUnchanged } from "../../server/src/modules/auth/password/password-rehash.ts";

/**
 * P1.3.4C — `db.transaction` com pool FALSO (nenhuma conexão real).
 * O comportamento no PostgreSQL fica em database-transaction.integration.test.ts.
 */

const PASSWORD = "senhaBancoFicticia";

function databaseConfig(): DatabaseConfig {
  return loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: `postgresql://usuario_ficticio:${PASSWORD}@127.0.0.1:5432/torres_teste`,
  }).database!;
}

function pgError(code: string) {
  // Mensagem com dado sensível: nunca pode aparecer no erro convertido nem no log.
  return Object.assign(new Error(`falhou com cpf 12345678909 e ${PASSWORD}`), { code });
}

/**
 * Pool falso. Cada `connect()` entrega uma conexão NOVA (c1, c2...); toda
 * operação vai para `log` como "c1:BEGIN", "c1:release" etc. Para o comando
 * indicado (texto exato, uma vez): `failOn` falha com o erro dado (opcionalmente
 * depois de `delayMs`), `delay` só atrasa, `respond` devolve um resultado próprio.
 */
type Behavior = { error?: unknown; delayMs?: number; result?: QueryResult & { command?: string } };

function fakePool() {
  const log: string[] = [];
  const behaviors = new Map<string, Behavior>();
  const clients: Array<PoolClientLike & { id: string; release: ReturnType<typeof vi.fn> }> = [];

  const pool = {
    query: vi.fn(async (config: { text: string }): Promise<QueryResult> => {
      log.push(`pool:${config.text}`);
      return { rows: [], rowCount: 0 };
    }),
    connect: vi.fn(async () => {
      const id = `c${clients.length + 1}`;
      const client = {
        id,
        query: vi.fn(async (config: { text: string; values?: unknown[] }): Promise<QueryResult> => {
          log.push(`${id}:${config.text}`);
          const behavior = behaviors.get(config.text);
          behaviors.delete(config.text);
          if (behavior?.delayMs) await new Promise((resolve) => setTimeout(resolve, behavior.delayMs));
          if (behavior?.error !== undefined) throw behavior.error;
          return behavior?.result ?? { rows: [{ backend: id }], rowCount: 1 };
        }),
        release: vi.fn((discard?: Error | boolean) => {
          log.push(`${id}:release${discard ? "(descartar)" : ""}`);
        }),
      };
      clients.push(client);
      return client;
    }),
    end: vi.fn(async () => undefined),
    on: vi.fn(),
  } satisfies PoolLike;

  return {
    pool,
    log,
    clients,
    failOn: (text: string, error: unknown, delayMs?: number) => behaviors.set(text, { error, ...(delayMs ? { delayMs } : {}) }),
    delay: (text: string, delayMs: number) => behaviors.set(text, { delayMs }),
    respond: (text: string, result: Behavior["result"]) => behaviors.set(text, { ...(result ? { result } : {}) }),
  };
}

function setup() {
  const fake = fakePool();
  const entries: Array<{ object: Record<string, unknown>; message: string }> = [];
  const db = createPostgresDatabase(databaseConfig(), {
    logger: { error: (object, message) => entries.push({ object, message }) },
    createPool: () => fake.pool,
  });
  return { ...fake, db, entries };
}

class DomainError extends Error {}

describe("db.transaction: caminho feliz", () => {
  it("BEGIN → consultas → COMMIT → release, nessa ordem, todas na MESMA conexão", async () => {
    const { db, log, pool } = setup();
    const result = await db.transaction(async (tx) => {
      const first = await tx.query<{ backend: string }>("INSERT INTO t VALUES ($1)", [1]);
      const second = await tx.query<{ backend: string }>("SELECT 1");
      return [first.rows[0]!.backend, second.rows[0]!.backend];
    });

    expect(result).toEqual(["c1", "c1"]);
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES ($1)", "c1:SELECT 1", "c1:COMMIT", "c1:release"]);
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(pool.query).not.toHaveBeenCalled(); // nada pelo pool global
  });

  it("repassa os parâmetros à conexão reservada e devolve o valor do callback", async () => {
    const { db, clients } = setup();
    await expect(db.transaction(async (tx) => (await tx.query("SELECT $1::int", [7]), "ok"))).resolves.toBe("ok");
    expect(clients[0]!.query).toHaveBeenCalledWith({ text: "SELECT $1::int", values: [7] });
    expect(clients[0]!.release).toHaveBeenCalledExactlyOnceWith();
  });

  it("set_config(..., true) passa pela mesma conexão das consultas seguintes (preparação para contexto)", async () => {
    const { db, log } = setup();
    await db.transaction(async (tx) => {
      await tx.query("SELECT set_config('app.account_id', $1, true)", ["00000000-0000-4000-8000-000000000001"]);
      await tx.query("SELECT current_setting('app.account_id', true)");
    });
    expect(log).toEqual([
      "c1:BEGIN",
      "c1:SELECT set_config('app.account_id', $1, true)",
      "c1:SELECT current_setting('app.account_id', true)",
      "c1:COMMIT",
      "c1:release",
    ]);
  });

  it("transações seguidas usam conexões próprias e cada uma é devolvida", async () => {
    const { db, log } = setup();
    await db.transaction(async (tx) => void (await tx.query("SELECT 1")));
    await db.transaction(async (tx) => void (await tx.query("SELECT 2")));
    expect(log).toEqual([
      "c1:BEGIN", "c1:SELECT 1", "c1:COMMIT", "c1:release",
      "c2:BEGIN", "c2:SELECT 2", "c2:COMMIT", "c2:release",
    ]);
  });
});

describe("db.transaction: falhas", () => {
  it("callback lança: ROLLBACK, conexão devolvida e o MESMO erro relançado", async () => {
    const { db, log } = setup();
    const original = new DomainError("regra de negócio");
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO t VALUES (1)");
        throw original;
      })
      .catch((e: unknown) => e);

    expect(error).toBe(original);
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (1)", "c1:ROLLBACK", "c1:release"]);
  });

  it("callback que lança algo que não é Error: relançado como está", async () => {
    const { db, log } = setup();
    await expect(
      db.transaction(async () => {
        throw "texto";
      }),
    ).rejects.toBe("texto");
    expect(log).toEqual(["c1:BEGIN", "c1:ROLLBACK", "c1:release"]);
  });

  it("consulta falha e o callback propaga: ROLLBACK e erro seguro (só SQLSTATE)", async () => {
    const { db, log, failOn } = setup();
    failOn("INSERT INTO t VALUES (1)", pgError("23505"));
    const error = await db.transaction(async (tx) => tx.query("INSERT INTO t VALUES (1)")).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseQueryError);
    expect((error as DatabaseQueryError).code).toBe("PG_23505");
    expect(JSON.stringify({ ...(error as object), message: (error as Error).message })).not.toMatch(/12345678909|senhaBanco/);
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (1)", "c1:ROLLBACK", "c1:release"]);
  });

  it("consulta falha e o callback ABSORVE o erro: nada é confirmado (ROLLBACK) e a transação acusa ABORTED", async () => {
    const { db, log, failOn } = setup();
    failOn("INSERT INTO t VALUES (1)", pgError("23505"));
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO t VALUES (1)").catch(() => undefined);
        return "parece que deu certo";
      })
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(DatabaseTransactionError);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_ABORTED");
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (1)", "c1:ROLLBACK", "c1:release"]);
    expect(log).not.toContain("c1:COMMIT");
  });

  it("erro no BEGIN: callback não roda, conexão DESCARTADA, erro seguro", async () => {
    const { db, log, failOn } = setup();
    failOn("BEGIN", Object.assign(new Error("Connection terminated unexpectedly"), {}));
    const work = vi.fn(async () => "nunca");
    await expect(db.transaction(work)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(work).not.toHaveBeenCalled();
    expect(log).toEqual(["c1:BEGIN", "c1:release(descartar)"]);
  });

  it("erro no COMMIT: conexão DESCARTADA (estado incerto) e erro seguro", async () => {
    const { db, log, failOn } = setup();
    failOn("COMMIT", pgError("40001"));
    const error = await db.transaction(async (tx) => tx.query("UPDATE t SET x = 1")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseQueryError);
    expect((error as DatabaseQueryError).code).toBe("PG_40001");
    expect(log).toEqual(["c1:BEGIN", "c1:UPDATE t SET x = 1", "c1:COMMIT", "c1:release(descartar)"]);
  });

  it.each([
    ["conexão caiu", () => Object.assign(new Error("Connection terminated unexpectedly"), {})],
    ["prazo do cliente", () => new Error("Query read timeout")],
    ["servidor encerrando", () => pgError("57P01")],
    ["conexão perdida", () => pgError("08006")],
    ["resultado desconhecido", () => pgError("40003")],
  ])("COMMIT sem resposta conclusiva (%s): DatabaseCommitUncertainError, nunca rollback presumido", async (_label, make) => {
    const { db, log, failOn } = setup();
    failOn("COMMIT", make());
    const error = await db.transaction(async (tx) => tx.query("UPDATE t SET x = 1")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseCommitUncertainError);
    expect(error).toMatchObject({ statusCode: 503, code: "DATABASE_UNAVAILABLE" });
    expect(log.at(-1)).toBe("c1:release(descartar)");
  });

  it("falha antes do COMMIT, mesmo com a conexão perdida, NÃO é incerta: o COMMIT nunca foi enviado", async () => {
    const { db, log, failOn } = setup();
    failOn("UPDATE t SET x = 1", pgError("08006"));
    const error = await db.transaction(async (tx) => tx.query("UPDATE t SET x = 1")).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseUnavailableError);
    expect(error).not.toBeInstanceOf(DatabaseCommitUncertainError);
    expect(log).not.toContain("c1:COMMIT");
  });

  it("erro no ROLLBACK: erro ORIGINAL preservado, falha secundária registrada sanitizada, conexão DESCARTADA", async () => {
    const { db, log, failOn, entries } = setup();
    failOn("ROLLBACK", pgError("08006"));
    const original = new DomainError("original");
    const error = await db
      .transaction(async () => {
        throw original;
      })
      .catch((e: unknown) => e);

    expect(error).toBe(original);
    expect(log).toEqual(["c1:BEGIN", "c1:ROLLBACK", "c1:release(descartar)"]);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.message).toBe("postgres transaction rollback failed");
    expect(entries[0]!.object.err).toBeInstanceOf(DatabaseUnavailableError);
    expect(JSON.stringify(entries)).not.toMatch(/12345678909|senhaBanco/);
  });

  it("erro no ROLLBACK depois de erro absorvido: ainda acusa ABORTED e descarta a conexão", async () => {
    const { db, log, failOn, entries } = setup();
    failOn("SELECT 1", pgError("22012"));
    failOn("ROLLBACK", pgError("08006"));
    const error = await db
      .transaction(async (tx) => void (await tx.query("SELECT 1").catch(() => undefined)))
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_ABORTED");
    expect(log.at(-1)).toBe("c1:release(descartar)");
    expect(entries).toHaveLength(1);
  });

  it("falha ao obter conexão: erro seguro e nada a devolver", async () => {
    const { db, pool } = setup();
    pool.connect.mockRejectedValueOnce(Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }));
    const work = vi.fn(async () => undefined);
    await expect(db.transaction(work)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(work).not.toHaveBeenCalled();
  });

  it("depois de close(): falha como indisponível sem tocar no pool", async () => {
    const { db, pool } = setup();
    await db.close();
    await expect(db.transaction(async () => undefined)).rejects.toBeInstanceOf(DatabaseUnavailableError);
    expect(pool.connect).not.toHaveBeenCalled();
  });
});

describe("db.transaction: uso incorreto", () => {
  it("tx usado DEPOIS do fim (sucesso ou falha) lança CLOSED e não envia nada", async () => {
    const { db, log } = setup();
    let leaked: DatabaseTransaction | undefined;
    await db.transaction(async (tx) => {
      leaked = tx;
    });
    await expect(leaked!.query("SELECT 1")).rejects.toMatchObject({ code: "DATABASE_TRANSACTION_CLOSED" });

    let leakedAfterFailure: DatabaseTransaction | undefined;
    await db
      .transaction(async (tx) => {
        leakedAfterFailure = tx;
        throw new DomainError("x");
      })
      .catch(() => undefined);
    await expect(leakedAfterFailure!.query("SELECT 1")).rejects.toBeInstanceOf(DatabaseTransactionError);
    expect(log.filter((entry) => entry.endsWith(":SELECT 1"))).toEqual([]);
  });

  it("consulta solta que dispara depois do fim também é recusada", async () => {
    const { db, log } = setup();
    let late: Promise<unknown> | undefined;
    await db.transaction(async (tx) => {
      late = new Promise((resolve) => setTimeout(resolve, 5)).then(() => tx.query("SELECT tarde"));
    });
    await expect(late).rejects.toMatchObject({ code: "DATABASE_TRANSACTION_CLOSED" });
    expect(log).not.toContain("c1:SELECT tarde");
  });

  it("db.query (pool global) dentro do callback é recusado; a transação é desfeita", async () => {
    const { db, log, pool } = setup();
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO t VALUES (1)");
        await db.query("INSERT INTO t VALUES (2)");
      })
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_POOL_QUERY");
    expect(pool.query).not.toHaveBeenCalled();
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (1)", "c1:ROLLBACK", "c1:release"]);
  });

  it("db.query volta a funcionar fora do callback (inclusive em continuação solta após o fim)", async () => {
    const { db, pool } = setup();
    let late: Promise<unknown> | undefined;
    await db.transaction(async () => {
      late = new Promise((resolve) => setTimeout(resolve, 5)).then(() => db.query("SELECT depois"));
    });
    await expect(late).resolves.toBeDefined();
    await expect(db.query("SELECT fora")).resolves.toBeDefined();
    expect(pool.query).toHaveBeenCalledTimes(2);
  });

  it("aninhamento NÃO é suportado: db.transaction dentro do callback lança NESTED, sem nova conexão; a externa é desfeita", async () => {
    const { db, log, pool } = setup();
    const inner = vi.fn(async () => undefined);
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO t VALUES (1)");
        await db.transaction(inner);
      })
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_NESTED");
    expect(inner).not.toHaveBeenCalled();
    expect(pool.connect).toHaveBeenCalledTimes(1);
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (1)", "c1:ROLLBACK", "c1:release"]);
  });

  it("o tipo de tx não expõe transaction, ping nem close", async () => {
    const { db } = setup();
    await db.transaction(async (tx) => {
      expect(Object.keys(tx)).toEqual(["query"]);
    });
  });

  it.each(["COMMIT", "ROLLBACK", "BEGIN", "SAVEPOINT s1", "RELEASE SAVEPOINT s1", "ROLLBACK TO SAVEPOINT s1", "END", "ABORT", "START TRANSACTION", "  -- c\n/* x */ commit"])(
    "comando de controle por tx.query é recusado sem ir ao banco: %j",
    async (statement) => {
      const { db, log } = setup();
      const error = await db.transaction(async (tx) => tx.query(statement)).catch((e: unknown) => e);
      expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_CONTROL");
      expect(log).toEqual(["c1:BEGIN", "c1:ROLLBACK", "c1:release"]);
    },
  );

  // A classificação detalhada do texto SQL fica em sql-guard.test.ts.
  it.each([
    ["SELECT 1; COMMIT", "DATABASE_TRANSACTION_MULTIPLE_STATEMENTS"],
    ["INSERT INTO t VALUES (1) /* x */ ; -- y\n ROLLBACK", "DATABASE_TRANSACTION_MULTIPLE_STATEMENTS"],
    ["SET search_path = public", "DATABASE_TRANSACTION_SESSION_STATE"],
    ["SET LOCAL statement_timeout = 0", "DATABASE_TRANSACTION_SESSION_STATE"],
    ["RESET ALL", "DATABASE_TRANSACTION_SESSION_STATE"],
    ["SELECT set_config('app.account_id', $1, false)", "DATABASE_TRANSACTION_SESSION_STATE"],
    ["SELECT 'sem fim", "DATABASE_TRANSACTION_MALFORMED"],
  ])("tx.query(%j) é recusado com %s, sem ir ao banco, e nada é confirmado", async (statement, code) => {
    const { db, log } = setup();
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO t VALUES (0)");
        await tx.query(statement, statement.includes("$1") ? ["x"] : undefined);
      })
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe(code);
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (0)", "c1:ROLLBACK", "c1:release"]);
  });

  it("set_config(..., true) para app.account_id e app.tenant_id continua permitido", async () => {
    const { db, log } = setup();
    await db.transaction(async (tx) => {
      await tx.query("SELECT set_config('app.account_id', $1, true)", ["00000000-0000-4000-8000-000000000001"]);
      await tx.query("SELECT set_config('app.tenant_id', $1, true);", ["00000000-0000-4000-8000-000000000002"]);
    });
    expect(log.at(-2)).toBe("c1:COMMIT");
  });

  it("recusa absorvida pelo callback não vira COMMIT: ROLLBACK e ABORTED", async () => {
    const { db, log } = setup();
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO t VALUES (1)");
        await tx.query("SET search_path = x").catch(() => undefined);
        return "parece ok";
      })
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_ABORTED");
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (1)", "c1:ROLLBACK", "c1:release"]);
  });

  it("db.query ou db.transaction recusados e absorvidos dentro do callback também não viram COMMIT", async () => {
    for (const misuse of ["query", "transaction"] as const) {
      const { db, log, pool } = setup();
      const error = await db
        .transaction(async (tx) => {
          await tx.query("INSERT INTO t VALUES (1)");
          if (misuse === "query") await db.query("SELECT 1").catch(() => undefined);
          else await db.transaction(async () => undefined).catch(() => undefined);
        })
        .catch((e: unknown) => e);
      expect((error as DatabaseTransactionError).code, misuse).toBe("DATABASE_TRANSACTION_ABORTED");
      expect(log, misuse).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (1)", "c1:ROLLBACK", "c1:release"]);
      expect(pool.query).not.toHaveBeenCalled();
      expect(pool.connect).toHaveBeenCalledTimes(1);
    }
  });
});

describe("db.transaction: consultas não aguardadas e resposta do COMMIT", () => {
  it("consulta NÃO aguardada que falha depois do retorno do callback: espera, ROLLBACK e ABORTED (nunca COMMIT)", async () => {
    const { db, log, failOn } = setup();
    failOn("UPDATE lento", pgError("23514"), 20);
    const error = await db
      .transaction(async (tx) => {
        await tx.query("INSERT INTO t VALUES (1)");
        void tx.query("UPDATE lento").catch(() => undefined); // sem await
        return "retornou cedo";
      })
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_ABORTED");
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (1)", "c1:UPDATE lento", "c1:ROLLBACK", "c1:release"]);
  });

  it("consulta NÃO aguardada que dá certo: o COMMIT só sai depois dela terminar", async () => {
    const { db, log, delay } = setup();
    delay("UPDATE lento", 20);
    let finished = false;
    await db.transaction(async (tx) => {
      void tx.query("UPDATE lento").then(() => (finished = true));
    });
    expect(finished).toBe(true);
    expect(log).toEqual(["c1:BEGIN", "c1:UPDATE lento", "c1:COMMIT", "c1:release"]);
  });

  it("servidor responde ROLLBACK ao COMMIT: ABORTED em vez de sucesso; conexão (já fora de transação) devolvida", async () => {
    const { db, log, respond } = setup();
    respond("COMMIT", { rows: [], rowCount: null, command: "ROLLBACK" });
    const error = await db.transaction(async (tx) => tx.query("INSERT INTO t VALUES (1)")).catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_ABORTED");
    expect(log).toEqual(["c1:BEGIN", "c1:INSERT INTO t VALUES (1)", "c1:COMMIT", "c1:release"]);
  });
});

describe("db.query, ping e close inalterados", () => {
  it("db.query continua pelo pool global, sem BEGIN", async () => {
    const { db, pool, log } = setup();
    await db.query("SELECT $1::int", [1]);
    expect(pool.query).toHaveBeenCalledWith({ text: "SELECT $1::int", values: [1] });
    expect(pool.connect).not.toHaveBeenCalled();
    expect(log).toEqual(["pool:SELECT $1::int"]);
  });
});

describe("db.query protegido no pool global (P1.3.4C.2)", () => {
  it.each([
    ["SELECT set_config('app.account_id', $1, true)", "DATABASE_STATEMENT_SESSION_STATE"],
    ["SELECT set_config('app.tenant_id', $1, true)", "DATABASE_STATEMENT_SESSION_STATE"],
    ["SELECT set_config('search_path', 'x', false)", "DATABASE_STATEMENT_SESSION_STATE"],
    ["SET search_path = public", "DATABASE_STATEMENT_SESSION_STATE"],
    ["RESET ALL", "DATABASE_STATEMENT_SESSION_STATE"],
    ["DISCARD ALL", "DATABASE_STATEMENT_SESSION_STATE"],
    ["PREPARE p AS SELECT 1", "DATABASE_STATEMENT_SESSION_STATE"],
    ["DEALLOCATE ALL", "DATABASE_STATEMENT_SESSION_STATE"],
    ["LISTEN canal", "DATABASE_STATEMENT_SESSION_STATE"],
    ["UNLISTEN *", "DATABASE_STATEMENT_SESSION_STATE"],
    ["LOAD 'lib'", "DATABASE_STATEMENT_SESSION_STATE"],
    ["BEGIN", "DATABASE_STATEMENT_CONTROL"],
    ["COMMIT", "DATABASE_STATEMENT_CONTROL"],
    ["ROLLBACK", "DATABASE_STATEMENT_CONTROL"],
    ["SAVEPOINT s", "DATABASE_STATEMENT_CONTROL"],
    ["SELECT 1; COMMIT", "DATABASE_STATEMENT_MULTIPLE_STATEMENTS"],
    ["SELECT 1 /* a */ ; -- b\n SET role x", "DATABASE_STATEMENT_MULTIPLE_STATEMENTS"],
    ["SELECT 'sem fim", "DATABASE_STATEMENT_MALFORMED"],
  ])("db.query(%j) → %s, sem chegar ao pool", async (statement, code) => {
    const { db, pool } = setup();
    const error = await db.query(statement, statement.includes("$1") ? ["x"] : undefined).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(DatabaseStatementError);
    expect((error as DatabaseStatementError).code).toBe(code);
    expect((error as Error).message).not.toContain(statement);
    expect(pool.query).not.toHaveBeenCalled();
    expect(pool.connect).not.toHaveBeenCalled();
  });

  it.each([
    "SELECT 1",
    "SELECT version() AS version",
    "SELECT current_setting('app.account_id', true)",
    "INSERT INTO iam.accounts (id, email) VALUES ($1, $2)",
    "UPDATE iam.accounts SET status = 'disabled' WHERE id = $1",
    "DELETE FROM t WHERE id = $1",
    "WITH old AS (UPDATE t SET x = 1 RETURNING *) INSERT INTO h SELECT * FROM old",
  ])("consulta normal continua indo ao pool: %j", async (statement) => {
    const { db, pool } = setup();
    await expect(db.query(statement)).resolves.toBeDefined();
    expect(pool.query).toHaveBeenCalledExactlyOnceWith({ text: statement });
  });

  it("UPDATE real do rehash de senha (password-rehash.ts) passa pela proteção", async () => {
    const { db, pool } = setup();
    const hasher = createPasswordHasher({ config: loadConfig({ NODE_ENV: "test" }).passwordHashing });
    const newHash = await hasher.hash("senha-sintetica");
    await replacePasswordHashIfUnchanged(db, {
      accountId: "00000000-0000-4000-8000-000000000001",
      expectedHash: "$argon2id$anterior",
      newHash,
    });
    expect(pool.query).toHaveBeenCalledTimes(1);
  });

  it("dentro da transação, set_config continua permitido só pelos dois nomes autorizados", async () => {
    const { db, log } = setup();
    const error = await db
      .transaction(async (tx) => {
        await tx.query("SELECT set_config('app.account_id', $1, true)", ["a"]);
        await tx.query("SELECT set_config('app.tenant_id', $1, true)", ["b"]);
        await tx.query("SELECT set_config('role', $1, true)", ["postgres"]);
      })
      .catch((e: unknown) => e);
    expect((error as DatabaseTransactionError).code).toBe("DATABASE_TRANSACTION_SESSION_STATE");
    expect(log).toEqual([
      "c1:BEGIN",
      "c1:SELECT set_config('app.account_id', $1, true)",
      "c1:SELECT set_config('app.tenant_id', $1, true)",
      "c1:ROLLBACK",
      "c1:release",
    ]);
  });
});

describe("conexão reservada que cai fora de uma consulta", () => {
  it("o erro é ouvido só durante a reserva: registra, e o processo não cai", async () => {
    const { db, pool, entries } = setup();
    const connect = pool.connect.getMockImplementation()!;
    const emitter = new EventEmitter();
    pool.connect.mockImplementation(async () => Object.assign(await connect(), { on: emitter.on.bind(emitter), off: emitter.off.bind(emitter) }));
    await db.transaction(async () => {
      expect(emitter.listenerCount("error")).toBe(1);
      expect(() => emitter.emit("error", pgError("57P01"))).not.toThrow();
    });
    expect(entries.map((entry) => entry.message)).toEqual(["postgres reserved connection error"]);
    expect(JSON.stringify(entries)).not.toMatch(/12345678909|senhaBancoFicticia/);
    // Devolvida ao pool: quem ouve a partir daqui é o próprio pool.
    expect(emitter.listenerCount("error")).toBe(0);
  });
});
