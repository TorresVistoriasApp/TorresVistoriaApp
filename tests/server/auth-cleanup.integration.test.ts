import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../server/src/config/env.ts";
import { verifyAuthCleanupDatabaseRole } from "../../server/src/infra/database/auth-cleanup-role-guard.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { createSessionAdvisoryLock } from "../../server/src/infra/database/session-advisory-lock.ts";
import { AUTH_CLEANUP_LOCK_KEY, DELETE_EXPIRED_MFA_RESET_ATTEMPTS_SQL, runAuthCleanup } from "../../server/src/modules/auth/cleanup/auth-cleanup.ts";
import { lockedUntilMs, MFA_LOCKOUT_POLICY } from "../../server/src/modules/auth/mfa/mfa-lockout.ts";
import { sqlMfaRepository } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import { newAccount, openSessionDbHarness, sqlState, type SessionDbHarness } from "./support/session-db.ts";
import { resolveTestDatabaseUrl } from "./support/test-database.ts";

/**
 * Limpeza da autenticação no PostgreSQL real, em banco TEMPORÁRIO, com o papel torres_auth_maintenance (`-c role=`):
 * privilégios mínimos, gatilho de limites, retenções, lotes e trava.
 *
 * Pré-requisito: torres_auth_maintenance (NOLOGIN) e SET do papel de teste para ele (docs/backend-database-roles.md).
 */
const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const ROLE_OPTION = "-c role=torres_auth_maintenance";

describe.skipIf(resolution.status === "absent")("limpeza da autenticação no PostgreSQL (integração, banco temporário)", () => {
  let h: SessionDbHarness;
  let client: pg.Client;
  let db: Database;
  const logs: unknown[] = [];

  beforeAll(async () => {
    h = await openSessionDbHarness(resolution, "mfsv");
    client = new pg.Client({ ...h.temp.clientConfig, options: ROLE_OPTION });
    await client.connect();
    const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: `${h.temp.url}?options=${encodeURIComponent(ROLE_OPTION)}`, DATABASE_TLS: "disable" });
    db = createPostgresDatabase(config.database!, { logger: { error: () => undefined } });
  }, 60_000);
  afterAll(async () => {
    await db?.close();
    await client?.end();
    await h?.close();
  });

  const logger = { info: (...entry: unknown[]) => logs.push(entry), error: (...entry: unknown[]) => logs.push(entry) };
  const lock = () => createSessionAdvisoryLock({ key: AUTH_CLEANUP_LOCK_KEY, clientConfig: { ...h.temp.clientConfig, options: ROLE_OPTION } });
  const run = () => runAuthCleanup({ db, lock: lock(), logger, batchSize: 2 });

  const attempt = async (scope: string, expiredHours: number) => {
    const key = randomBytes(32);
    await h.owner.query("INSERT INTO iam.auth_attempts (scope, key_hash, window_start, expires_at) VALUES ($1, $2, now() - make_interval(hours => $3) - interval '1 hour', now() - make_interval(hours => $3))", [scope, key, expiredHours]);
    return key;
  };
  const challenge = async (accountId: string, days: number) => {
    const id = randomUUID();
    await h.owner.query(
      "INSERT INTO iam.mfa_challenges (id, account_id, purpose, token_hash, created_at, expires_at) VALUES ($1, $2, 'login', $3, now() - make_interval(days => $4), now() - make_interval(days => $4) + interval '5 minutes')",
      [id, accountId, randomBytes(32), days],
    );
    return id;
  };
  /** Pendente antigo; `abandoned` o desativa sem confirmar. */
  const factor = async (days: number, abandoned: boolean) => {
    const accountId = await newAccount(h.owner, { factor: "none", tag: "limpeza" });
    const { rows } = await h.owner.query<{ id: string }>(
      `INSERT INTO iam.mfa_totp_factors (account_id, secret_ciphertext, secret_nonce, key_version, created_at, pending_expires_at)
       VALUES ($1, $2, $3, 1, now() - make_interval(days => $4), now() - make_interval(days => $4) + interval '15 minutes') RETURNING id`,
      [accountId, randomBytes(48), randomBytes(12), days],
    );
    if (abandoned) await h.owner.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [rows[0]!.id]);
    return rows[0]!.id;
  };
  const existing = async (table: string, ids: string[]) =>
    (await h.owner.query<{ id: string }>(`SELECT id::text FROM ${table} WHERE id = ANY ($1::uuid[])`, [ids])).rows.map((row) => row.id).sort();

  it("papel: a guarda só acusa a troca de papel usada pelo teste", async () => {
    expect(await verifyAuthCleanupDatabaseRole(db)).toEqual({ ok: false, reasons: ["role_switched"] });
  });

  it("privilégios: não lê dado pessoal nem segredo; não altera nada além do necessário", async () => {
    for (const sql of [
      "SELECT email FROM iam.accounts", "SELECT token_hash FROM iam.sessions", "SELECT account_id FROM iam.sessions", "SELECT event FROM iam.auth_events",
      "SELECT secret_ciphertext FROM iam.mfa_totp_factors", "SELECT account_id FROM iam.mfa_totp_factors", "SELECT token_hash FROM iam.mfa_challenges",
      "SELECT attempt_count FROM iam.auth_attempts", "UPDATE iam.auth_attempts SET attempt_count = 1", "UPDATE iam.mfa_challenges SET expires_at = now()",
      "DELETE FROM iam.sessions", "DELETE FROM iam.auth_events", "DELETE FROM iam.accounts", "TRUNCATE iam.auth_attempts", "SELECT id FROM tenancy.tenants",
    ]) {
      expect(await sqlState(client, sql), sql).toBe("42501");
    }
  });

  /** Prepara vencidos antigos sem que a linha seguinte já os elimine (a eliminação automática tem teste próprio). */
  const withoutPurge = async <T>(work: () => Promise<T>): Promise<T> => {
    const toggle = async (verb: "DISABLE" | "ENABLE") => {
      await h.owner.query(`ALTER TABLE iam.auth_attempts ${verb} TRIGGER auth_attempts_expired_purge`);
      await h.owner.query(`ALTER TABLE iam.mfa_challenges ${verb} TRIGGER mfa_challenges_expired_purge`);
    };
    await toggle("DISABLE");
    try {
      return await work();
    } finally {
      await toggle("ENABLE");
    }
  };
  const SCOPES = ["mfa_account", "mfa_ip", "reset_email", "reset_ip"];

  it("mínimo de 48 h: DELETE direto de contador mfa_*/reset_* e de desafio é recusado para a limpeza e para o dono; depois, aceito", async () => {
    const accountId = await newAccount(h.owner, { factor: "none", tag: "minimo" });
    const challengeExpired = async (hours: number) =>
      (
        await h.owner.query<{ id: string }>(
          "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, created_at, expires_at) VALUES ($1, 'login', $2, now() - make_interval(hours => $3) - interval '5 minutes', now() - make_interval(hours => $3)) RETURNING id",
          [accountId, randomBytes(32), hours],
        )
      ).rows[0]!.id;
    for (const [role, connection] of [["limpeza", client], ["dono", h.owner]] as const) {
      for (const scope of SCOPES) {
        for (const [hours, expected] of [[1, "42501"], [47, "42501"], [49, "ok"]] as const) {
          const key = await attempt(scope, hours);
          expect(await sqlState(connection, "DELETE FROM iam.auth_attempts WHERE key_hash = $1", [key]), `${role} ${scope} ${hours} h`).toBe(expected);
          expect((await h.owner.query("SELECT 1 FROM iam.auth_attempts WHERE key_hash = $1", [key])).rows).toHaveLength(expected === "ok" ? 0 : 1);
        }
      }
      for (const [hours, expected] of [[1, "42501"], [47, "42501"], [49, "ok"]] as const) {
        expect(await sqlState(connection, "DELETE FROM iam.mfa_challenges WHERE id = $1", [await challengeExpired(hours)]), `${role} desafio ${hours} h`).toBe(expected);
      }
    }
    // Nem um DELETE geral, nem o SQL da rotina com retenção zero: a instrução inteira é recusada e nada sai.
    const before = (await h.owner.query("SELECT 1 FROM iam.auth_attempts")).rows.length;
    for (const connection of [client, h.owner]) {
      expect(await sqlState(connection, DELETE_EXPIRED_MFA_RESET_ATTEMPTS_SQL, [0, 1000])).toBe("42501");
    }
    expect(await sqlState(client, "DELETE FROM iam.auth_attempts")).toBe("42501");
    expect((await h.owner.query("SELECT 1 FROM iam.auth_attempts")).rows).toHaveLength(before);
    // A API não exclui contador nem desafio, de idade nenhuma.
    for (const table of ["iam.auth_attempts", "iam.mfa_challenges"]) expect(await sqlState(h.runtime, `DELETE FROM ${table}`), table).toBe("42501");
    // Um relógio de sessão diferente não muda o limite: ele vem do servidor.
    await client.query("SET TIME ZONE 'Pacific/Kiritimati'");
    expect(await sqlState(client, "DELETE FROM iam.auth_attempts WHERE key_hash = $1", [await attempt("mfa_ip", 47)])).toBe("42501");
    await client.query("RESET TIME ZONE");
  });

  it("sem o agendador: um contador ou desafio novo elimina os vencidos há mais de 7 dias, em lotes, inclusive gravado pela API", async () => {
    const accountId = await newAccount(h.owner, { factor: "none", tag: "sem-agendador" });
    const { stale, kept, staleChallenges, keptChallenge } = await withoutPurge(async () => ({
      stale: await Promise.all(Array.from({ length: 25 }, (_, index) => attempt(SCOPES[index % 4]!, 7 * 24 + 1 + index))),
      kept: [await attempt("mfa_account", 6 * 24), await attempt("reset_ip", 49), await attempt("login_email", 30 * 24)],
      staleChallenges: [await challenge(accountId, 8), await challenge(accountId, 30)],
      keptChallenge: await challenge(accountId, 6),
    }));
    const left = async (keys: Buffer[]) => (await h.owner.query("SELECT 1 FROM iam.auth_attempts WHERE key_hash = ANY ($1::bytea[])", [keys])).rows.length;
    const byApi = () => h.runtime.query("INSERT INTO iam.auth_attempts (scope, key_hash, window_start, expires_at) VALUES ('mfa_ip', $1, now(), now() + interval '15 minutes')", [randomBytes(32)]);
    await byApi();
    expect(await left(stale)).toBe(5);
    await byApi();
    expect(await left(stale)).toBe(0);
    expect(await left(kept)).toBe(3);

    await h.runtime.query("INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash) VALUES ($1, 'login', $2)", [accountId, randomBytes(32)]);
    expect(await existing("iam.mfa_challenges", [...staleChallenges, keptChallenge])).toEqual([keptChallenge]);

    // Desligar a eliminação ou chamar as funções não está ao alcance da API nem da limpeza.
    for (const connection of [client, h.runtime]) {
      expect(await sqlState(connection, "SELECT iam.auth_attempts_expired_purge()")).not.toBe("ok");
      expect(await sqlState(connection, "ALTER TABLE iam.auth_attempts DISABLE TRIGGER USER")).toBe("42501");
    }
  });

  it("bloqueio progressivo de 24 h: a limpeza e a eliminação automática não mudam o nível nem o horário do bloqueio", async () => {
    const accountKey = randomBytes(32);
    // Janelas excedidas às 23, 12 e 1 h atrás: três níveis, todas já vencidas.
    for (const hours of [23, 12, 1]) {
      await h.owner.query(
        "INSERT INTO iam.auth_attempts (scope, key_hash, window_start, expires_at, attempt_count, last_attempt_at) VALUES ('mfa_account', $1, now() - make_interval(hours => $2), now() - make_interval(hours => $2) + interval '15 minutes', 5, now() - make_interval(hours => $2) + interval '1 minute')",
        [accountKey, hours],
      );
    }
    const state = async () => {
      const read = await sqlMfaRepository.readAttemptState(h.owner as never, { accountKey, ipKey: null, accountMax: 5, horizonMs: MFA_LOCKOUT_POLICY.horizonMs, windowMs: 900_000 });
      return { exceededWindows: read.exceededWindows, lastExceededAtMs: read.lastExceededAtMs, locked: lockedUntilMs(read) };
    };
    const before = await state();
    expect(before.exceededWindows).toBe(3);
    expect(before.locked).not.toBeNull();
    expect((await run()).status).toBe("completed");
    await attempt("mfa_ip", 1); // dispara a eliminação automática
    for (const connection of [client, h.owner]) expect(await sqlState(connection, "DELETE FROM iam.auth_attempts WHERE key_hash = $1", [accountKey])).toBe("42501");
    expect(await state()).toEqual(before);
  });

  it("limites do gatilho: DELETE e UPDATE diretos fora da retenção são recusados; a exclusão da conta pelo dono continua", async () => {
    const mfaCounter = await attempt("mfa_account", 47);
    const current = randomBytes(32);
    await h.owner.query("INSERT INTO iam.auth_attempts (scope, key_hash, window_start, expires_at) VALUES ('login_email', $1, now(), now() + interval '15 minutes')", [current]);
    for (const key of [mfaCounter, current]) expect(await sqlState(client, "DELETE FROM iam.auth_attempts WHERE key_hash = $1", [key])).toBe("42501");

    const active = await newAccount(h.owner, { factor: "active", tag: "ativo" });
    const activeFactor = (await h.owner.query<{ id: string }>("SELECT id::text FROM iam.mfa_totp_factors WHERE account_id = $1", [active])).rows[0]!.id;
    expect(await sqlState(client, "UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE id = $1", [activeFactor])).toBe("42501");
    const recent = await factor(1, true);
    expect(await sqlState(client, "DELETE FROM iam.mfa_totp_factors WHERE id = $1", [recent])).toBe("42501");
    expect(await existing("iam.mfa_totp_factors", [activeFactor, recent])).toHaveLength(2);

    expect(await sqlState(h.owner, "DELETE FROM iam.mfa_totp_factors WHERE id = $1", [recent])).toBe("ok");
    expect(await sqlState(h.owner, "DELETE FROM iam.accounts WHERE id = $1", [active])).toBe("ok"); // a cascata continua
  });

  it("execução: sai só o que passou da retenção, em lotes; repetir não encontra nada; resumo só com contagens", async () => {
    await run(); // o que os testes anteriores deixaram
    const accountId = await newAccount(h.owner, { factor: "none", tag: "desafio" });
    const expired = await Promise.all([1, 2, 3, 4, 5].map((hours) => attempt(hours % 2 ? "login_email" : "login_ip", hours)));
    const WEEK = 7 * 24;
    // Entre o mínimo do banco e os 7 dias, a rotina não toca.
    const { kept, old, oldChallenges, recentChallenge } = await withoutPurge(async () => ({
      kept: [await attempt("mfa_account", 48), await attempt("mfa_ip", WEEK - 1), await attempt("reset_email", 48), await attempt("reset_ip", WEEK - 1)],
      old: await Promise.all(SCOPES.map((scope) => attempt(scope, WEEK + 1))),
      oldChallenges: [await challenge(accountId, 8), await challenge(accountId, 30), await challenge(accountId, 9)],
      recentChallenge: await challenge(accountId, 6),
    }));
    const oldFactors = [await factor(31, true), await factor(40, false)];
    const recentFactors = [await factor(29, true), await factor(29, false)];

    const summary = await run();
    expect(summary).toEqual({
      status: "completed",
      tasks: [
        { task: "login_attempts", status: "completed", deleted: 5, batches: 3 },
        { task: "mfa_reset_attempts", status: "completed", deleted: 4, batches: 2 },
        { task: "mfa_challenges", status: "completed", deleted: 3, batches: 2 },
        { task: "mfa_abandoned_enrollments", status: "completed", deleted: 2, batches: 1 },
      ],
    });
    const keys = async (list: Buffer[]) => (await h.owner.query("SELECT 1 FROM iam.auth_attempts WHERE key_hash = ANY ($1::bytea[])", [list])).rows.length;
    expect(await keys(expired)).toBe(0);
    expect(await keys(old)).toBe(0);
    expect(await keys(kept)).toBe(4);
    expect(await existing("iam.mfa_challenges", [...oldChallenges, recentChallenge])).toEqual([recentChallenge]);
    expect(await existing("iam.mfa_totp_factors", [...oldFactors, ...recentFactors])).toEqual([...recentFactors].sort());

    expect((await run()).tasks.every((item) => item.status === "completed" && item.deleted === 0)).toBe(true);
    expect(JSON.stringify(logs)).not.toMatch(/@|[0-9a-f]{8}-[0-9a-f]{4}-/);
  });

  it("outra execução em andamento → skipped, sem apagar", async () => {
    const key = await attempt("login_ip", 1);
    const held = lock();
    expect(await held.tryAcquire()).toBe(true);
    try {
      expect(await run()).toEqual({ status: "skipped", tasks: [] });
      expect((await h.owner.query("SELECT 1 FROM iam.auth_attempts WHERE key_hash = $1", [key])).rows).toHaveLength(1);
    } finally {
      await held.release();
    }
    expect((await run()).tasks[0]).toMatchObject({ deleted: 1 });
  });
});
