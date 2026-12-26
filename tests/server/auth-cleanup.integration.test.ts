import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "../../server/src/config/env.ts";
import { verifyAuthCleanupDatabaseRole } from "../../server/src/infra/database/auth-cleanup-role-guard.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { createSessionAdvisoryLock } from "../../server/src/infra/database/session-advisory-lock.ts";
import { AUTH_CLEANUP_LOCK_KEY, runAuthCleanup } from "../../server/src/modules/auth/cleanup/auth-cleanup.ts";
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

  it("limites do gatilho: DELETE e UPDATE diretos fora da retenção são recusados; o dono não é afetado", async () => {
    const mfaCounter = await attempt("mfa_account", 48);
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
    const expired = await Promise.all([1, 2, 3, 4, 5].map((hours) => attempt(hours % 2 ? "login_email" : "login_ip", hours)));
    const kept = [await attempt("mfa_account", 48), await attempt("mfa_ip", 48), await attempt("reset_email", 48)];
    const accountId = await newAccount(h.owner, { factor: "none", tag: "desafio" });
    const oldChallenges = [await challenge(accountId, 8), await challenge(accountId, 30), await challenge(accountId, 9)];
    const recentChallenge = await challenge(accountId, 6);
    const oldFactors = [await factor(31, true), await factor(40, false)];
    const recentFactors = [await factor(29, true), await factor(29, false)];

    const summary = await run();
    expect(summary).toEqual({
      status: "completed",
      tasks: [
        { task: "login_attempts", status: "completed", deleted: 5, batches: 3 },
        { task: "mfa_challenges", status: "completed", deleted: 3, batches: 2 },
        { task: "mfa_abandoned_enrollments", status: "completed", deleted: 2, batches: 1 },
      ],
    });
    const keys = async (list: Buffer[]) => (await h.owner.query("SELECT 1 FROM iam.auth_attempts WHERE key_hash = ANY ($1::bytea[])", [list])).rows.length;
    expect(await keys(expired)).toBe(0);
    expect(await keys(kept)).toBe(3);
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
