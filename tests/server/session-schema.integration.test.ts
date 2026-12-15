import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import { migrationsLogger, newAccount, newSession, openSessionDbHarness, sqlState, type SessionDbHarness } from "./support/session-db.ts";
import { resolveTestDatabaseUrl } from "./support/test-database.ts";

/**
 * P1.5.2.5.2 — eventos e motivos do gerenciamento de sessões (migration B), rótulo do dispositivo
 * (migration C) e rollback/reaplicação das três migrations da etapa, no PostgreSQL REAL, só em bancos
 * TEMPORÁRIOS `torres_sesmtest_<aleatório>` (nunca torres_dev), removidos ao final.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const TAG = "sesm";

describe.skipIf(resolution.status === "absent")("eventos, motivos e rótulo de sessão no PostgreSQL (integração, papel de execução)", () => {
  let h: SessionDbHarness;

  beforeAll(async () => {
    h = await openSessionDbHarness(resolution, "sesm");
  });

  afterAll(async () => {
    await h?.close();
  });

  const insertEvent = (client: SessionDbHarness["runtime"], event: string, accountId: string) =>
    sqlState(client, "INSERT INTO iam.auth_events (account_id, event, ip_hash, session_id) VALUES ($1, $2, $3, $4) RETURNING id", [
      accountId,
      event,
      randomBytes(32),
      randomUUID(),
    ]);

  it.each(["mfa_elevated", "session_revoked", "logout_all"])("13. evento novo permitido %s: o papel de execução grava (com RETURNING id); o dono também", async (event) => {
    const accountId = await newAccount(h.owner, { factor: "none", tag: TAG });
    expect(await insertEvent(h.runtime, event, accountId)).toBe("ok");
    expect(await insertEvent(h.owner, event, accountId)).toBe("ok");
  });

  it.each(["mfa_disabled", "mfa_recovery_regenerated", "mfa_bootstrap_issued", "password_changed", "account_unlocked", "email_verified"])(
    "14. evento não autorizado %s: papel de execução → 42501 (RLS); o dono grava",
    async (event) => {
      const accountId = await newAccount(h.owner, { factor: "none", tag: TAG });
      expect(await insertEvent(h.runtime, event, accountId)).toBe("42501");
      expect(await insertEvent(h.owner, event, accountId)).toBe("ok");
    },
  );

  it("14b. evento fora do CHECK: papel de execução → 42501 (política antes do CHECK); dono → 23514; continua sem UPDATE/DELETE/leitura de conteúdo", async () => {
    const accountId = await newAccount(h.owner, { factor: "none", tag: TAG });
    expect(await insertEvent(h.runtime, "evento_inexistente", accountId)).toBe("42501");
    expect(await insertEvent(h.owner, "evento_inexistente", accountId)).toBe("23514");
    expect(await sqlState(h.runtime, "UPDATE iam.auth_events SET event = 'logout' WHERE false")).toBe("42501");
    expect(await sqlState(h.runtime, "DELETE FROM iam.auth_events WHERE false")).toBe("42501");
    expect(await sqlState(h.runtime, "SELECT event FROM iam.auth_events LIMIT 1")).toBe("42501");
    const policy = await h.owner.query<{ with_check: string }>(
      "SELECT with_check FROM pg_policies WHERE schemaname = 'iam' AND tablename = 'auth_events' AND policyname = 'auth_events_runtime_insert'",
    );
    expect([...policy.rows[0]!.with_check.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort()).toEqual(
      [
        "login_succeeded",
        "login_failed",
        "logout",
        "tenant_switched",
        "mfa_enrollment_started",
        "mfa_enrolled",
        "mfa_verified",
        "mfa_failed",
        "mfa_recovery_used",
        "mfa_challenge_issued",
        "mfa_lockout",
        "mfa_elevated",
        "session_revoked",
        "logout_all",
      ].sort(),
    );
  });

  it("15. motivos de revogação: user_revoked e todos os anteriores valem; motivo desconhecido → 23514", async () => {
    const reasons = [
      "logout",
      "logout_all",
      "password_changed",
      "password_reset",
      "account_disabled",
      "account_deleted",
      "role_changed",
      "tenant_changed",
      "mfa_elevated",
      "rotated",
      "admin",
      "token_reuse",
      "mfa_changed",
      "user_revoked",
    ];
    const accountId = await newAccount(h.owner, { factor: "none", tag: TAG });
    for (const reason of reasons) {
      const sessionId = await newSession(h.owner, accountId);
      expect(await sqlState(h.runtime, "UPDATE iam.sessions SET revoked_at = now(), revoked_reason = $2 WHERE id = $1", [sessionId, reason]), reason).toBe("ok");
    }
    const sessionId = await newSession(h.owner, accountId);
    expect(await sqlState(h.runtime, "UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'motivo_inexistente' WHERE id = $1", [sessionId])).toBe("23514");
    expect(await sqlState(h.owner, "UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'motivo_inexistente' WHERE id = $1", [sessionId])).toBe("23514");
  });

  it("16. client_label: opcional; 1 a 64 caracteres sem controle; o papel de execução grava na criação e não altera depois", async () => {
    const accountId = await newAccount(h.owner, { factor: "none", tag: TAG });
    const insert = (label: string | null) =>
      sqlState(
        h.runtime,
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at, client_label)
         VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '30 minutes', now() + interval '12 hours', $3)`,
        [accountId, randomBytes(32), label],
      );
    expect(await insert("Chrome · Windows")).toBe("ok");
    expect(await insert("Safari · iOS")).toBe("ok");
    expect(await insert(null)).toBe("ok");
    expect(await insert("a".repeat(64))).toBe("ok");
    expect(await insert("a".repeat(65))).toBe("23514");
    expect(await insert("")).toBe("23514");
    expect(await insert("Chrome\nWindows")).toBe("23514");
    expect(await insert("Chrome\u0000")).not.toBe("ok");
    const sessionId = await newSession(h.owner, accountId, { clientLabel: "Firefox · Linux" });
    expect(await sqlState(h.runtime, "UPDATE iam.sessions SET client_label = 'Outro' WHERE id = $1", [sessionId])).toBe("42501");
    const priv = await h.owner.query<{ insert: boolean; update: boolean; select: boolean }>(
      `SELECT has_column_privilege('torres_runtime', 'iam.sessions', 'client_label', 'INSERT') AS insert,
              has_column_privilege('torres_runtime', 'iam.sessions', 'client_label', 'UPDATE') AS update,
              has_column_privilege('torres_runtime', 'iam.sessions', 'client_label', 'SELECT') AS select`,
    );
    expect(priv.rows[0]).toEqual({ insert: true, update: false, select: true });
  });
});

describe.skipIf(resolution.status === "absent")("rollback e reaplicação das migrations da P1.5.2.5.2 (banco temporário)", () => {
  let h: SessionDbHarness;
  // Só até a última migration da P1.5.2.5.2: `down --count 1` atinge sempre a mesma, quaisquer que sejam as
  // migrations acrescentadas depois.
  let subset: MigrationSubset;

  beforeAll(async () => {
    subset = await migrationsUpTo("bind-session-mfa-elevation-proofs");
    h = await openSessionDbHarness(resolution, "sesm", { migrationsDir: subset.dir });
  });

  afterAll(async () => {
    try {
      await h?.close();
    } finally {
      await subset?.remove();
    }
  });

  /** Retrato do catálogo do que as três migrations tocam (estrutura, gatilhos, funções, políticas, privilégios). */
  const snapshot = async () => {
    const list = async (text: string) => (await h.owner.query<{ v: string }>(text)).rows.map((r) => r.v);
    const one = async (text: string) => (await h.owner.query<{ v: string }>(text)).rows[0]?.v ?? null;
    return {
      elevationsTable: await one("SELECT to_regclass('iam.session_mfa_elevations')::text AS v"),
      sessionColumns: await list(
        "SELECT column_name AS v FROM information_schema.columns WHERE table_schema = 'iam' AND table_name = 'sessions' ORDER BY column_name",
      ),
      sessionConstraints: await list(
        "SELECT conname || ':' || pg_get_constraintdef(oid) AS v FROM pg_constraint WHERE conrelid = 'iam.sessions'::regclass ORDER BY conname",
      ),
      eventCheck: await one(
        "SELECT pg_get_constraintdef(oid) AS v FROM pg_constraint WHERE conname = 'auth_events_event_check' AND conrelid = 'iam.auth_events'::regclass",
      ),
      policies: await list(
        "SELECT policyname || ':' || cmd || ':' || coalesce(with_check, '') AS v FROM pg_policies WHERE schemaname = 'iam' AND tablename = 'auth_events' ORDER BY policyname",
      ),
      triggers: await list(
        "SELECT tgname AS v FROM pg_trigger WHERE tgname IN ('session_mfa_elevations_guard', 'sessions_revoke_mfa_elevations') ORDER BY tgname",
      ),
      functions: await list(
        "SELECT p.proname || ':' || coalesce(array_to_string(p.proconfig, ','), '') || ':' || p.prosecdef::text AS v FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'iam' AND p.proname IN ('session_mfa_elevations_guard', 'sessions_revoke_mfa_elevations') ORDER BY 1",
      ),
      runtimePrivileges: await list(
        `SELECT table_name || ':table:' || privilege_type AS v FROM information_schema.role_table_grants
          WHERE grantee = 'torres_runtime' AND table_schema = 'iam' AND table_name IN ('sessions', 'session_mfa_elevations', 'auth_events')
         UNION ALL
         SELECT table_name || ':' || column_name || ':' || privilege_type FROM information_schema.column_privileges
          WHERE grantee = 'torres_runtime' AND table_schema = 'iam' AND table_name IN ('sessions', 'session_mfa_elevations', 'auth_events')
         ORDER BY 1`,
      ),
    };
  };
  const history = async () => (await h.owner.query<{ name: string }>("SELECT name FROM public.pgmigrations ORDER BY id")).rows.map((r) => r.name);
  const down = (count: number) => runMigrations({ config: h.config.database, direction: "down", count, logger: migrationsLogger, dir: subset.dir });

  it("17. cada Down recusa quando apagaria informação; sem ela desfaz exatamente; o Up reaplica com estrutura, gatilhos, funções e privilégios idênticos", async () => {
    expect((await history()).slice(-4)).toEqual([
      "20261214170000000_create-session-mfa-elevations",
      "20261214170100000_allow-session-management-events",
      "20261214170200000_add-session-client-label",
      "20261214180000000_bind-session-mfa-elevation-proofs",
    ]);
    const initial = await snapshot();
    expect(initial.runtimePrivileges).toContain("session_mfa_elevations:totp_step:INSERT");
    // A migration da prova sai primeiro (sem elevações, o Down passa); o resto do cenário é o das três primeiras.
    await down(1);
    const full = await snapshot();
    expect(full.runtimePrivileges.some((p) => /factor_id|totp_step|recovery_code_id|login_challenge_id/.test(p))).toBe(false);
    expect(full.elevationsTable).toBe("iam.session_mfa_elevations");
    expect(full.sessionColumns).toContain("client_label");
    expect(full.sessionConstraints.some((c) => c.startsWith("sessions_id_account_id_key:UNIQUE (id, account_id)"))).toBe(true);
    expect(full.triggers).toEqual(["session_mfa_elevations_guard", "sessions_revoke_mfa_elevations"]);
    // search_path fixo e SECURITY INVOKER (prosecdef = false).
    expect(full.functions).toEqual([
      "session_mfa_elevations_guard:search_path=pg_catalog, pg_temp:false",
      "sessions_revoke_mfa_elevations:search_path=pg_catalog, pg_temp:false",
    ]);
    expect(full.runtimePrivileges.filter((p) => p.startsWith("session_mfa_elevations:"))).toEqual([
      "session_mfa_elevations:account_id:INSERT",
      "session_mfa_elevations:account_id:SELECT",
      "session_mfa_elevations:created_at:SELECT",
      "session_mfa_elevations:expires_at:INSERT",
      "session_mfa_elevations:expires_at:SELECT",
      "session_mfa_elevations:id:SELECT",
      "session_mfa_elevations:revoked_at:SELECT",
      "session_mfa_elevations:revoked_at:UPDATE",
      "session_mfa_elevations:session_id:INSERT",
      "session_mfa_elevations:session_id:SELECT",
      "session_mfa_elevations:source:INSERT",
      "session_mfa_elevations:source:SELECT",
      "session_mfa_elevations:table:SELECT",
    ]);

    // Dados que cada Down apagaria.
    const accountId = await newAccount(h.owner, { factor: "active", tag: TAG });
    const labeled = await newSession(h.owner, accountId, { clientLabel: "Chrome · Windows" });
    await h.runtime.query(
      "INSERT INTO iam.session_mfa_elevations (session_id, account_id, source, expires_at) VALUES ($1, $2, 'totp', now() + interval '10 minutes')",
      [labeled, accountId],
    );
    await h.runtime.query("INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'mfa_elevated')", [accountId]);
    const userRevoked = await newSession(h.owner, accountId);
    await h.runtime.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'user_revoked' WHERE id = $1", [userRevoked]);

    // C recusa (rótulo gravado) sem mudar nada.
    await expect(down(1)).rejects.toThrow();
    expect(await snapshot()).toEqual(full);
    await h.owner.query("UPDATE iam.sessions SET client_label = NULL WHERE client_label IS NOT NULL");
    await down(1);
    const withoutC = await snapshot();
    expect(withoutC.sessionColumns).not.toContain("client_label");

    // B recusa (mfa_elevated e user_revoked) sem mudar nada.
    await expect(down(1)).rejects.toThrow();
    expect(await snapshot()).toEqual(withoutC);
    await h.owner.query("DELETE FROM iam.auth_events WHERE event = 'mfa_elevated'");
    await h.owner.query("UPDATE iam.sessions SET revoked_reason = 'logout' WHERE revoked_reason = 'user_revoked'");
    await down(1);
    const withoutB = await snapshot();
    expect(withoutB.eventCheck).not.toContain("mfa_elevated");
    expect(withoutB.policies.find((p) => p.startsWith("auth_events_runtime_insert"))).not.toMatch(/mfa_elevated|session_revoked|logout_all/);
    expect(withoutB.sessionConstraints.find((c) => c.startsWith("sessions_revoked_reason_check"))).not.toContain("user_revoked");

    // A recusa (elevação gravada) sem mudar nada.
    await expect(down(1)).rejects.toThrow();
    expect(await snapshot()).toEqual(withoutB);
    await h.owner.query("DELETE FROM iam.session_mfa_elevations");
    await down(1);
    const withoutA = await snapshot();
    expect(withoutA).toMatchObject({ elevationsTable: null, triggers: [], functions: [] });
    expect(withoutA.sessionConstraints.some((c) => c.startsWith("sessions_id_account_id_key"))).toBe(false);
    expect(withoutA.runtimePrivileges.some((p) => p.startsWith("session_mfa_elevations:"))).toBe(false);
    expect(await history()).not.toContain("20261214170000000_create-session-mfa-elevations");
    // A revogação de sessão continua funcionando sem o gatilho de elevações.
    const plain = await newSession(h.owner, accountId);
    expect(await sqlState(h.runtime, "UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1", [plain])).toBe("ok");

    // Reaplica as quatro (checkOrder): catálogo idêntico ao inicial.
    await runMigrations({ config: h.config.database, direction: "up", logger: migrationsLogger, dir: subset.dir });
    expect(await snapshot()).toEqual(initial);

    // Down da prova com elevação gravada: recusa sem mudar nada; sem elevações, desfaz; o Up reaplica igual.
    const proven = await newAccount(h.owner, { factor: "active", tag: TAG });
    const provenSession = await newSession(h.owner, proven);
    const step = (
      await h.runtime.query<{ id: string; step: string }>(
        "UPDATE iam.mfa_totp_factors SET last_used_step = last_used_step + 1 WHERE account_id = $1 AND status = 'active' RETURNING id, last_used_step::text AS step",
        [proven],
      )
    ).rows[0]!;
    await h.runtime.query(
      "INSERT INTO iam.session_mfa_elevations (session_id, account_id, source, expires_at, factor_id, totp_step) VALUES ($1, $2, 'totp', now() + interval '10 minutes', $3, $4)",
      [provenSession, proven, step.id, step.step],
    );
    await expect(down(1)).rejects.toThrow();
    expect(await snapshot()).toEqual(initial);
    expect((await h.owner.query("SELECT 1 FROM iam.session_mfa_elevations WHERE totp_step IS NOT NULL")).rowCount).toBe(1);
    await h.owner.query("DELETE FROM iam.session_mfa_elevations");
    // Sessão nascida do login com prova gravada também impede o Down (a ligação seria perdida).
    const challenge = (
      await h.runtime.query<{ id: string }>("INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash) VALUES ($1, 'login', $2) RETURNING id", [
        proven,
        randomBytes(32),
      ])
    ).rows[0]!.id;
    await h.runtime.query("BEGIN");
    try {
      const next = (
        await h.runtime.query<{ step: string }>(
          "UPDATE iam.mfa_totp_factors SET last_used_step = last_used_step + 1 WHERE account_id = $1 AND status = 'active' RETURNING last_used_step::text AS step",
          [proven],
        )
      ).rows[0]!.step;
      await h.runtime.query(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at, mfa_verified_at, mfa_challenge_id, mfa_factor_id, mfa_totp_step)
         VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '30 minutes', now() + interval '12 hours', now(), $3, $4, $5)`,
        [proven, randomBytes(32), challenge, step.id, next],
      );
      await h.runtime.query("COMMIT");
    } catch (error) {
      await h.runtime.query("ROLLBACK").catch(() => undefined);
      throw error;
    }
    await expect(down(1)).rejects.toThrow();
    expect(await snapshot()).toEqual(initial);
    await h.owner.query("DELETE FROM iam.sessions WHERE mfa_challenge_id IS NOT NULL");
    await down(1);
    expect(await snapshot()).toEqual(full);
    await runMigrations({ config: h.config.database, direction: "up", logger: migrationsLogger, dir: subset.dir });
    expect(await snapshot()).toEqual(initial);
  });
});
