import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, loadAuthCleanupConfig } from "../../server/src/config/env.ts";
import { evaluateAuthCleanupRole, verifyAuthCleanupDatabaseRole } from "../../server/src/infra/database/auth-cleanup-role-guard.ts";
import { DatabaseQueryError, type Database, type DatabaseTransaction } from "../../server/src/infra/database/postgres.ts";
import type { SessionAdvisoryLock } from "../../server/src/infra/database/session-advisory-lock.ts";
import { inspectTransactionStatement } from "../../server/src/infra/database/sql-guard.ts";
import {
  AUTH_CLEANUP_LOCK_KEY,
  AUTH_CLEANUP_RETENTION,
  AUTH_CLEANUP_TASKS,
  authCleanupExitCode,
  DELETE_EXPIRED_LOGIN_ATTEMPTS_SQL,
  DELETE_EXPIRED_MFA_RESET_ATTEMPTS_SQL,
  runAuthCleanup,
  type AuthCleanupOptions,
  type AuthCleanupTask,
} from "../../server/src/modules/auth/cleanup/auth-cleanup.ts";
import { DELETE_EXPIRED_CHALLENGES_SQL } from "../../server/src/modules/auth/mfa/mfa-challenge-repository.ts";
import { DELETE_ABANDONED_FACTORS_SQL, RETIRE_STALE_PENDING_FACTORS_SQL } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import { PHOTO_MAINTENANCE_LOCK_KEY } from "../../server/src/modules/vistoria/photos/photo-maintenance.ts";

/** Limpeza da autenticação sem banco. No PostgreSQL, com o papel real: auth-cleanup.integration.test.ts. */

const TASK_SQL: Record<AuthCleanupTask, string> = {
  login_attempts: DELETE_EXPIRED_LOGIN_ATTEMPTS_SQL,
  mfa_reset_attempts: DELETE_EXPIRED_MFA_RESET_ATTEMPTS_SQL,
  mfa_challenges: DELETE_EXPIRED_CHALLENGES_SQL,
  mfa_abandoned_enrollments: DELETE_ABANDONED_FACTORS_SQL,
};
const LEAK = "pessoa@exemplo.test";

/** Banco falso: quantas linhas cada exclusão ainda encontra; só o que é confirmado sai do estoque. */
function world(stock: Partial<Record<AuthCleanupTask, number>> = {}, options: { failOn?: (sql: string, call: number) => boolean; busy?: boolean } = {}) {
  const left = { login_attempts: 0, mfa_reset_attempts: 0, mfa_challenges: 0, mfa_abandoned_enrollments: 0, ...stock };
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  const logs: unknown[] = [];
  const state = { lost: false, released: 0, transactions: 0, afterCommit: () => undefined as void };
  const calls = new Map<string, number>();

  const db: Pick<Database, "transaction"> = {
    async transaction(work) {
      state.transactions += 1;
      const pending: Array<() => void> = [];
      const tx = {
        query: async (sql: string, values: unknown[] = []) => {
          expect(inspectTransactionStatement(sql)).toBeNull();
          statements.push({ sql, values });
          const call = (calls.get(sql) ?? 0) + 1;
          calls.set(sql, call);
          if (options.failOn?.(sql, call)) throw new DatabaseQueryError("PG_57014");
          const task = AUTH_CLEANUP_TASKS.find((name) => TASK_SQL[name] === sql);
          const removed = task ? Math.min(left[task], Number(values[1])) : 0;
          if (task) pending.push(() => void (left[task] -= removed));
          // O banco devolveria chaves e ids: nada disso pode sair daqui.
          return { rows: Array.from({ length: removed }, () => ({ id: LEAK, scope: LEAK })), rowCount: removed };
        },
      } as unknown as DatabaseTransaction;
      const result = await work(tx);
      for (const apply of pending) apply();
      state.afterCommit();
      return result;
    },
  };
  const lock: SessionAdvisoryLock = {
    tryAcquire: async () => !options.busy,
    isLost: () => state.lost,
    release: async () => void (state.released += 1),
  };
  const logger = { info: (...entry: unknown[]) => logs.push(entry), error: (...entry: unknown[]) => logs.push(entry) };
  const run = (over: Partial<AuthCleanupOptions> = {}) => runAuthCleanup({ db, lock, logger, batchSize: 10, ...over });
  return { left, statements, logs, state, run };
}
const reportOf = async (summary: ReturnType<typeof runAuthCleanup>, task: AuthCleanupTask) => (await summary).tasks.find((item) => item.task === task)!;

describe("retenções", () => {
  it("são as documentadas, e o SQL recebe exatamente elas", async () => {
    expect(AUTH_CLEANUP_RETENTION).toEqual({ login_attempts: 0, mfa_reset_attempts: 7, mfa_challenges: 7, mfa_abandoned_enrollments: 30 });
    const docs = readFileSync(path.resolve("docs/backend-mfa.md"), "utf8");
    expect(docs).toContain("Retenção padrão de 30 dias, mínimo de 7");
    expect(docs).toContain("padrão 7 dias, mínimo 2");

    const w = world();
    await w.run();
    const DAY = 86_400_000;
    expect(w.statements).toEqual([
      { sql: DELETE_EXPIRED_LOGIN_ATTEMPTS_SQL, values: [0, 10] },
      { sql: DELETE_EXPIRED_MFA_RESET_ATTEMPTS_SQL, values: [7, 10] },
      { sql: DELETE_EXPIRED_CHALLENGES_SQL, values: [7 * DAY, 10] },
      { sql: RETIRE_STALE_PENDING_FACTORS_SQL, values: [30 * DAY, 10] },
      { sql: DELETE_ABANDONED_FACTORS_SQL, values: [30 * DAY, 10] },
    ]);
  });

  it("tentativas: cada tarefa só alcança os próprios escopos, e só janelas expiradas", () => {
    expect(DELETE_EXPIRED_MFA_RESET_ATTEMPTS_SQL.match(/scope IN \('mfa_account', 'mfa_ip', 'reset_email', 'reset_ip'\)/g)).toHaveLength(2);
    expect(DELETE_EXPIRED_MFA_RESET_ATTEMPTS_SQL.match(/expires_at < now\(\) - \$1::integer/g)).toHaveLength(2);
    expect(DELETE_EXPIRED_MFA_RESET_ATTEMPTS_SQL).not.toContain("login_");
    expect(DELETE_EXPIRED_LOGIN_ATTEMPTS_SQL.match(/scope IN \('login_email', 'login_ip'\)/g)).toHaveLength(2);
    expect(DELETE_EXPIRED_LOGIN_ATTEMPTS_SQL.match(/expires_at < now\(\)/g)).toHaveLength(2);
    expect(DELETE_EXPIRED_LOGIN_ATTEMPTS_SQL).not.toMatch(/mfa_|reset_/);
  });

  it.each(AUTH_CLEANUP_TASKS)("%s sem retenção definida: não executa, é informada; as outras seguem", async (task) => {
    const w = world({ login_attempts: 3, mfa_reset_attempts: 3, mfa_challenges: 3, mfa_abandoned_enrollments: 3 });
    const summary = await w.run({ retention: { ...AUTH_CLEANUP_RETENTION, [task]: null } });
    expect(summary.status).toBe("incomplete");
    expect(authCleanupExitCode(summary)).toBe(2);
    expect(summary.tasks.map((item) => item.status === "retention_undefined")).toEqual(AUTH_CLEANUP_TASKS.map((name) => name === task));
    expect(w.statements.map((item) => item.sql)).not.toContain(TASK_SQL[task]);
    expect(w.left[task]).toBe(3);
    expect(JSON.stringify(w.logs)).toContain("AUTH_CLEANUP_RETENTION_UNDEFINED");
  });

  it("abaixo do mínimo documentado → tarefa falha sem apagar", async () => {
    const w = world({ mfa_challenges: 3, mfa_abandoned_enrollments: 3 });
    const summary = await w.run({ retention: { login_attempts: 0, mfa_reset_attempts: 7, mfa_challenges: 1, mfa_abandoned_enrollments: 6 } });
    expect(summary.tasks.map((item) => item.status)).toEqual(["completed", "completed", "failed", "failed"]);
    expect(w.left).toMatchObject({ mfa_challenges: 3, mfa_abandoned_enrollments: 3 });
  });
});

describe("lotes", () => {
  it("uma transação por lote até esgotar; repetir não encontra nada", async () => {
    const w = world({ login_attempts: 25, mfa_reset_attempts: 12, mfa_challenges: 20, mfa_abandoned_enrollments: 1 });
    const summary = await w.run();
    expect(summary).toEqual({
      status: "completed",
      tasks: [
        { task: "login_attempts", status: "completed", deleted: 25, batches: 3 },
        { task: "mfa_reset_attempts", status: "completed", deleted: 12, batches: 2 },
        { task: "mfa_challenges", status: "completed", deleted: 20, batches: 2 },
        { task: "mfa_abandoned_enrollments", status: "completed", deleted: 1, batches: 1 },
      ],
    });
    expect(authCleanupExitCode(summary)).toBe(0);
    expect(w.state.released).toBe(1);
    expect((await w.run()).tasks.every((item) => item.deleted === 0 && item.status === "completed")).toBe(true);
  });

  it.each(AUTH_CLEANUP_TASKS)("%s: falha no segundo lote mantém e conta só o primeiro; as outras tarefas seguem; a próxima execução termina", async (task) => {
    let failing = true;
    const w = world({ login_attempts: 15, mfa_reset_attempts: 15, mfa_challenges: 15, mfa_abandoned_enrollments: 15 }, { failOn: (sql, call) => failing && sql === TASK_SQL[task] && call === 2 });
    const summary = await w.run();
    expect(authCleanupExitCode(summary)).toBe(2);
    for (const item of summary.tasks) {
      expect(item).toMatchObject(item.task === task ? { status: "failed", deleted: 10, batches: 1 } : { status: "completed", deleted: 15 });
    }
    expect(w.left[task]).toBe(5);
    expect(w.state.released).toBe(1);

    failing = false;
    expect(await reportOf(w.run(), task)).toMatchObject({ status: "completed", deleted: 5 });
  });

  it("erro no COMMIT do lote: não conta como excluído", async () => {
    const w = world({ login_attempts: 5 });
    w.state.afterCommit = () => {
      throw new DatabaseQueryError("PG_40001");
    };
    expect(await reportOf(w.run(), "login_attempts")).toEqual({ task: "login_attempts", status: "failed", deleted: 0, batches: 0 });
  });

  it.each([0, 1001, 1.5])("lote de %s → recusado antes da trava", async (batchSize) => {
    const w = world();
    await expect(w.run({ batchSize })).rejects.toThrow(RangeError);
    expect(w.state.transactions).toBe(0);
  });
});

describe("concorrência", () => {
  it("outra execução em andamento: nada é consultado, código 0", async () => {
    const w = world({ login_attempts: 5 }, { busy: true });
    const summary = await w.run();
    expect(summary).toEqual({ status: "skipped", tasks: [] });
    expect(authCleanupExitCode(summary)).toBe(0);
    expect(w.state.transactions).toBe(0);
  });

  it("trava perdida: nenhum lote novo começa", async () => {
    const w = world({ login_attempts: 25, mfa_challenges: 5 });
    w.state.afterCommit = () => void (w.state.lost = true);
    const summary = await w.run();
    expect(summary.tasks.map((item) => [item.status, item.deleted])).toEqual([["failed", 10], ["not_run", 0], ["not_run", 0], ["not_run", 0]]);
    expect(w.state.transactions).toBe(1);
    expect(authCleanupExitCode(summary)).toBe(2);
  });

  it("parada pedida: termina o lote em andamento, não começa outro e sai com 2", async () => {
    const w = world({ login_attempts: 25, mfa_challenges: 5 });
    let stop = false;
    w.state.afterCommit = () => void (stop = true);
    const summary = await w.run({ stopRequested: () => stop });
    expect(summary.tasks.map((item) => [item.status, item.deleted])).toEqual([["failed", 10], ["not_run", 0], ["not_run", 0], ["not_run", 0]]);
    expect([w.state.transactions, w.state.released, authCleanupExitCode(summary)]).toEqual([1, 1, 2]);
  });

  it("chave própria, diferente das outras rotinas", () => {
    expect(new Set([AUTH_CLEANUP_LOCK_KEY, PHOTO_MAINTENANCE_LOCK_KEY, "7241865325823964"]).size).toBe(3);
  });
});

it("logs e resumo: só tarefa, contagens e códigos; nada das linhas nem do banco", async () => {
  const w = world({ login_attempts: 15, mfa_challenges: 5 }, { failOn: (sql) => sql === DELETE_ABANDONED_FACTORS_SQL });
  const text = JSON.stringify([await w.run(), w.logs]);
  expect(text).toContain("PG_57014");
  expect(text).not.toMatch(/exemplo\.test|DELETE|SELECT|key_hash|account_id/);
});

describe("papel do banco", () => {
  const ROLE = {
    same_identity: true, identity_rows: 1, superuser: false, bypass_rls: false, admin_attributes: false, admin_membership: false,
    object_owner: false, admin_privileges: false, app_schemas: 3, rls_tables: 5, rls_not_enforced: false,
  };
  const MEMBER = { cleanup_member: true, other_member: false };

  it.each<[string, object, unknown, string[] | null]>([
    ["só o grupo da limpeza", {}, MEMBER, null],
    ["fora do grupo", {}, { ...MEMBER, cleanup_member: false }, ["not_auth_maintenance_member"]],
    ["também na API ou nas fotos", {}, { ...MEMBER, other_member: true }, ["other_group_member"]],
    ["papel trocado", { same_identity: false }, MEMBER, ["role_switched"]],
    ["superusuário", { superuser: true }, MEMBER, ["superuser"]],
    ["dono de objetos", { object_owner: true }, MEMBER, ["object_owner"]],
    ["privilégio administrativo", { admin_privileges: true }, MEMBER, ["admin_privileges"]],
    ["pertencimento ausente", {}, null, ["verification_failed"]],
    ["pertencimento em texto", {}, { cleanup_member: "t", other_member: false }, ["verification_failed"]],
  ])("%s", (_label, change, membership, reasons) => {
    expect(evaluateAuthCleanupRole({ ...ROLE, ...change }, membership)).toEqual(reasons === null ? { ok: true } : { ok: false, reasons });
  });

  it("erro na consulta nunca aprova", async () => {
    const query = async () => Promise.reject(new Error("x"));
    expect(await verifyAuthCleanupDatabaseRole({ query } as unknown as Pick<Database, "query">)).toEqual({ ok: false, reasons: ["verification_failed"] });
  });

  it("o processo confere o papel antes da limpeza, e nenhuma parte da API a dispara", () => {
    const read = (file: string) => readFileSync(path.resolve("server/src", file), "utf8");
    const cli = read("auth-cleanup.ts");
    expect(cli.indexOf("verifyAuthCleanupDatabaseRole(db)")).toBeGreaterThan(-1);
    expect(cli.indexOf("verifyAuthCleanupDatabaseRole(db)")).toBeLessThan(cli.indexOf("runAuthCleanup({"));
    for (const file of ["app.ts", "main.ts", "startup.ts"]) expect(read(file), file).not.toMatch(/auth-cleanup|remote-admin|AUTH_CLEANUP/);
  });
});

describe("configuração", () => {
  const URL_OK = "postgresql://torres_auth_cleanup:senha-ficticia@db.exemplo.test:5432/torres_exemplo";
  const env = (over: Record<string, string | undefined> = {}) => ({ NODE_ENV: "production", AUTH_CLEANUP_DATABASE_URL: URL_OK, AUTH_CLEANUP_DATABASE_TLS: "verify", ...over });

  it("válida: lote padrão 500, sem segredo serializável", () => {
    const config = loadAuthCleanupConfig(env());
    expect(config).toMatchObject({ env: "production", batchSize: 500, database: { tls: "verify", poolMax: 1 } });
    expect(JSON.stringify(config)).not.toContain("senha-ficticia");
  });

  it.each<[string, Record<string, string | undefined>, string]>([
    ["sem URL", { AUTH_CLEANUP_DATABASE_URL: undefined }, "AUTH_CLEANUP_DATABASE_URL é obrigatória"],
    ["URL inválida", { AUTH_CLEANUP_DATABASE_URL: "x" }, "postgresql:// válida"],
    ["TLS na URL", { AUTH_CLEANUP_DATABASE_URL: `${URL_OK}?sslmode=disable` }, "parâmetros de TLS"],
    ["TLS ausente", { AUTH_CLEANUP_DATABASE_TLS: undefined }, "AUTH_CLEANUP_DATABASE_TLS=verify"],
    ["TLS desligado", { AUTH_CLEANUP_DATABASE_TLS: "disable" }, "AUTH_CLEANUP_DATABASE_TLS=verify"],
    ["lote zero", { AUTH_CLEANUP_BATCH_SIZE: "0" }, "entre 1 e 1000"],
    ["credencial do dono", { MIGRATION_DATABASE_URL: URL_OK }, "MIGRATION_DATABASE_URL não pode estar"],
    ["credencial da API", { DATABASE_URL: URL_OK }, "DATABASE_URL não pode estar"],
  ])("%s → recusada", (_label, over, message) => {
    let error: unknown;
    try {
      loadAuthCleanupConfig(env(over));
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(ConfigError);
    expect((error as Error).message).toContain(message);
    expect((error as Error).message).not.toContain("senha-ficticia");
  });
});
