import { randomBytes, randomUUID } from "node:crypto";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type MfaConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { createLoginService } from "../../server/src/modules/auth/login/login-service.ts";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import { createBootstrapEnrollmentService, type BootstrapEnrollmentService, type BootstrapEnrollmentServiceOptions } from "../../server/src/modules/auth/mfa/mfa-bootstrap-enrollment-service.ts";
import { issueMfaBootstrapAuthorization, revokeMfaBootstrapAuthorization } from "../../server/src/modules/auth/mfa/mfa-bootstrap.ts";
import { createMfaLoginService } from "../../server/src/modules/auth/mfa/mfa-login-service.ts";
import { sqlMfaRepository, type MfaRepository } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import { totpAt } from "../../server/src/modules/auth/mfa/totp.ts";
import { createPasswordHasher, type PasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { generateSessionToken, hashSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import { migrationsLogger, openSessionDbHarness, RUNTIME_GROUP, sqlState, waitForLockWaiters, type SessionDbHarness } from "./support/session-db.ts";
import { resolveTestDatabaseUrl } from "./support/test-database.ts";

/**
 * Primeiro acesso com autorização de bootstrap no PostgreSQL REAL, só em bancos TEMPORÁRIOS `torres_mfbetest_*`:
 * serviço com o PAPEL DE EXECUÇÃO, gatilhos, política e auditoria do consumo, corridas determinísticas, falhas de
 * auditoria e o Down da migration audit-mfa-bootstrap-consumption.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const MIGRATION = "audit-mfa-bootstrap-consumption";
const PASSWORD = "senha-correta-primeiro-acesso-1";
const IP = "203.0.113.77";
const STEP_MS = 30_000;
const WINDOW_MS = 15 * 60_000;
const KEYS = (): MfaConfig => ({ encryptionKeys: fakeMfaKeyRing(1, [1, 31]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 41]) });
const ATTEMPT_KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-primeiro-acesso-000001")));
const LOGIN_LIMITS = { emailMax: 1_000, ipMax: 100_000, windowMs: WINDOW_MS };
const MFA_LIMITS = { accountMax: 1_000, ipMax: 100_000, windowMs: WINDOW_MS };

describe.skipIf(resolution.status === "absent")("primeiro acesso com bootstrap no PostgreSQL (integração, papel de execução)", () => {
  let h: SessionDbHarness;
  let runtimeDb: Database;
  let ownerDb: Database;
  let hasher: PasswordHasher;
  let passwordHash: string;
  let sequence = 0;

  beforeAll(async () => {
    h = await openSessionDbHarness(resolution, "mfbe");
    const config = (url: string) => loadConfig({ NODE_ENV: "test", DATABASE_URL: url, DATABASE_TLS: "disable" }).database!;
    runtimeDb = createPostgresDatabase(config(`${h.temp.url}?options=${encodeURIComponent(`-c role=${RUNTIME_GROUP}`)}`), { logger: migrationsLogger });
    ownerDb = createPostgresDatabase(config(h.temp.url), { logger: migrationsLogger });
    hasher = createPasswordHasher({ config: h.config.passwordHashing });
    passwordHash = await hasher.hash(PASSWORD);
  });
  afterAll(async () => {
    await runtimeDb?.close();
    await ownerDb?.close();
    await h?.close();
  });

  const serviceWith = (overrides: Partial<BootstrapEnrollmentServiceOptions> = {}): BootstrapEnrollmentService =>
    createBootstrapEnrollmentService({ db: runtimeDb, hasher, keys: KEYS(), attemptKeys: ATTEMPT_KEYS, loginLimits: LOGIN_LIMITS, limits: MFA_LIMITS, ...overrides });

  async function administrator(kind: "platform" | "tenant" = "platform") {
    const id = randomUUID();
    const email = `mfbe-${Date.now()}-${++sequence}@exemplo.test`;
    await h.owner.query("INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at) VALUES ($1, $2, $3, 'argon2id', now() - interval '1 day')", [id, email, passwordHash]);
    if (kind === "platform") await h.owner.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [id]);
    else {
      const tenant = randomUUID();
      await h.owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [tenant, `Empresa MFBE ${sequence}`]);
      await h.owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, 'SUPER_ADMIN', 'active')", [id, tenant]);
    }
    return { id, email };
  }
  const issue = async (accountId: string) => (await issueMfaBootstrapAuthorization({ db: ownerDb, accountId })).token.reveal();
  const codeAt = async (secret: Buffer, steps = 0) =>
    totpAt(secret, Number((await h.owner.query<{ ms: number }>("SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS ms")).rows[0]!.ms) + steps * STEP_MS);
  async function wrongCode(secret: Buffer) {
    const near = await Promise.all([-1, 0, 1, 2].map((step) => codeAt(secret, step)));
    return ["000000", "111111", "222222", "333333", "444444"].find((code) => !near.includes(code))!;
  }
  const start = (email: string, bootstrapCode: string, service = serviceWith(), password = PASSWORD) => service.start({ email, password, bootstrapCode, ip: IP, userAgent: "Teste/1.0" });
  async function started(email: string, code: string) {
    const result = await start(email, code);
    if (!result.ok) throw new Error(`início recusado: ${JSON.stringify(result)}`);
    return { token: result.challenge.token.reveal(), secret: decodeBase32(result.manualEntryKey.reveal()) };
  }
  const confirm = (token: string, code: string, service = serviceWith()) => service.confirm({ token, code, ip: IP });

  /** Tudo o que o fluxo pode ter gravado para a conta. */
  const stateOf = async (accountId: string) => {
    const one = async (sql: string) => (await h.owner.query<{ v: unknown }>(sql, [accountId])).rows[0]!.v;
    return {
      factors: await one("SELECT COALESCE(json_agg(status ORDER BY created_at), '[]') AS v FROM iam.mfa_totp_factors WHERE account_id = $1"),
      codes: await one("SELECT count(*)::int AS v FROM iam.mfa_recovery_codes WHERE account_id = $1"),
      consumed: await one("SELECT count(consumed_at)::int AS v FROM iam.mfa_bootstrap_authorizations WHERE account_id = $1"),
      challengesDone: await one("SELECT count(consumed_at)::int AS v FROM iam.mfa_challenges WHERE account_id = $1"),
      sessions: await one("SELECT count(*)::int AS v FROM iam.sessions WHERE account_id = $1 AND revoked_at IS NULL"),
      events: await one("SELECT COALESCE(json_agg(event ORDER BY event), '[]') AS v FROM iam.auth_events WHERE account_id = $1 AND event NOT IN ('mfa_bootstrap_issued')"),
    };
  };
  /** Linhas inteiras da conta em todas as tabelas do fluxo, para provar que um rollback não deixou NADA diferente. */
  const rowsOf = async (accountId: string) =>
    (
      await h.owner.query<{ v: unknown }>(
        `SELECT json_build_object(${["accounts:id", "mfa_bootstrap_authorizations", "mfa_challenges", "mfa_totp_factors", "mfa_recovery_codes", "sessions", "auth_events"]
          .map((item) => item.split(":"))
          .map(([table, key = "account_id"]) => `'${table}', (SELECT COALESCE(json_agg(to_jsonb(t) ORDER BY t.id), '[]') FROM iam.${table} t WHERE t.${key} = $1)`)
          .join(", ")}) AS v`,
        [accountId],
      )
    ).rows[0]!.v;
  const openSession = (accountId: string) =>
    h.owner.query(
      "INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at) VALUES ($1, $2, 'PLATFORM_ADMIN', now() + interval '30 minutes', now() + interval '12 hours')",
      [accountId, randomBytes(32)],
    );
  const PENDING = { factors: ["pending"], codes: 0, consumed: 0, challengesDone: 0, sessions: 0, events: ["mfa_enrollment_started"] };

  for (const kind of ["platform", "tenant"] as const) {
    it(`caminho completo (${kind}): fator ativo, consumo auditado pelo banco, 10 códigos, sessões anteriores encerradas e nenhuma criada; depois o login exige o segundo fator`, async () => {
      const admin = await administrator(kind);
      await h.owner.query(
        "INSERT INTO iam.sessions (account_id, token_hash, principal_type, idle_expires_at, absolute_expires_at) VALUES ($1, $2, $3, now() + interval '30 minutes', now() + interval '12 hours')",
        [admin.id, randomBytes(32), kind === "platform" ? "PLATFORM_ADMIN" : "TENANT_MEMBER"],
      );
      const { token, secret } = await started(admin.email, await issue(admin.id));
      expect(await stateOf(admin.id)).toEqual({ ...PENDING, sessions: 1 });

      const result = await confirm(token, await codeAt(secret));
      expect(result).toMatchObject({ ok: true, sessionsRevoked: 1 });
      const state = await stateOf(admin.id);
      expect(state).toMatchObject({ factors: ["active"], codes: 10, consumed: 1, challengesDone: 1, sessions: 0 });
      expect([...(state.events as string[])].sort()).toEqual(["mfa_bootstrap_consumed", "mfa_enrolled", "mfa_enrollment_started"]);
      const event = await h.owner.query(
        `SELECT e.bootstrap_authorization_id = b.id AS same, e.session_id, e.operation_proof_id, e.ip_hash
           FROM iam.auth_events e JOIN iam.mfa_bootstrap_authorizations b ON b.account_id = e.account_id
          WHERE e.account_id = $1 AND e.event = 'mfa_bootstrap_consumed'`,
        [admin.id],
      );
      expect(event.rows).toEqual([{ same: true, session_id: null, operation_proof_id: null, ip_hash: null }]);

      // Login normal, com a política de production: senha → desafio → código NOVO → sessão com MFA.
      const mfa = createMfaLoginService({ db: runtimeDb, keys: KEYS(), attemptKeys: ATTEMPT_KEYS, sessionConfig: h.config.session, limits: MFA_LIMITS });
      const login = createLoginService({ db: runtimeDb, hasher, keys: ATTEMPT_KEYS, sessionConfig: h.config.session, limits: LOGIN_LIMITS, environment: "production", mfa });
      const first = await login.login({ product: "vistoria", email: admin.email, password: PASSWORD, ip: IP, userAgent: "Teste/1.0", previousToken: null });
      if (first.ok || first.kind !== "mfa_required") throw new Error(JSON.stringify(first));
      expect(await mfa.verify({ product: "vistoria", token: first.challenge.token.reveal(), proof: { type: "totp", code: await codeAt(secret, 1) }, ip: IP, previousToken: null })).toMatchObject({ ok: true });
    });
  }

  it("código errado, vencido, usado, revogado e de outra conta; senha errada; conta inativa; conta com MFA: recusa e nada aberto", async () => {
    const unknown = await administrator();
    await issue(unknown.id);
    const other = await administrator();
    const otherCode = await issue(other.id);
    const expired = await administrator();
    const expiredCode = generateSessionToken().reveal();
    await h.owner.query("INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, created_at, expires_at) VALUES ($1, $2, now() - interval '2 hours', now() - interval '1 hour')", [
      expired.id,
      hashSessionToken(expiredCode),
    ]);
    const revoked = await administrator();
    const revokedCode = await issue(revoked.id);
    await revokeMfaBootstrapAuthorization({ db: ownerDb, accountId: revoked.id, revokedByAccountId: null });
    const inactive = await administrator();
    const inactiveCode = await issue(inactive.id);
    await h.owner.query("UPDATE iam.accounts SET status = 'disabled' WHERE id = $1", [inactive.id]);
    for (const [admin, code, reason, password] of [
      [unknown, generateSessionToken().reveal(), "code_not_found", PASSWORD],
      [unknown, otherCode, "code_of_another_account", PASSWORD],
      [other, otherCode, "invalid_credentials", "senha errada"],
      [expired, expiredCode, "code_expired", PASSWORD],
      [revoked, revokedCode, "code_revoked", PASSWORD],
      [inactive, inactiveCode, "account_inactive", PASSWORD],
    ] as const) {
      expect(await start(admin.email, code, serviceWith(), password)).toEqual({ ok: false, kind: "invalid", reason });
      expect(await stateOf(admin.id)).toMatchObject({ factors: [], codes: 0, consumed: 0, sessions: 0 });
      expect((await h.owner.query("SELECT 1 FROM iam.mfa_challenges WHERE account_id = $1", [admin.id])).rowCount).toBe(0);
    }
    const done = await administrator();
    const doneCode = await issue(done.id);
    const { token, secret } = await started(done.email, doneCode);
    expect((await confirm(token, await codeAt(secret))).ok).toBe(true);
    expect(await start(done.email, doneCode)).toEqual({ ok: false, kind: "invalid", reason: "already_enrolled" });
    expect(await confirm(token, await codeAt(secret, 1))).toMatchObject({ ok: false, kind: "invalid" });
    expect(await stateOf(done.id)).toMatchObject({ factors: ["active"], codes: 10, consumed: 1 });
  });

  it("código TOTP errado: grava só a falha; na 5ª tentativa o desafio acaba e a autorização continua aberta", async () => {
    const admin = await administrator();
    const { token, secret } = await started(admin.email, await issue(admin.id));
    for (let attempt = 1; attempt <= 5; attempt++) {
      expect(await confirm(token, await wrongCode(secret))).toEqual({ ok: false, kind: "invalid", reason: "invalid_code", challengeEnded: attempt === 5 });
    }
    expect(await confirm(token, await codeAt(secret))).toMatchObject({ ok: false, reason: "challenge_unusable" });
    expect(await stateOf(admin.id)).toEqual({ ...PENDING, events: ["mfa_enrollment_started", ...Array<string>(5).fill("mfa_failed")] });
  });

  it("dois inícios simultâneos: um abre o desafio, o outro espera; um só fator pendente", async () => {
    const admin = await administrator();
    const code = await issue(admin.id);
    const results = await Promise.all([start(admin.email, code), start(admin.email, code)]);
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    expect(results.find((result) => !result.ok)).toMatchObject({ kind: "rate_limited", scope: "bootstrap_challenge_open" });
    expect(await stateOf(admin.id)).toEqual(PENDING);
  });

  /** Confirmação parada com as travas obtidas, até `release()`. */
  function pausedAt(method: keyof MfaRepository) {
    let release!: () => void;
    let reached!: () => void;
    const open = new Promise<void>((resolve) => (release = resolve));
    const arrived = new Promise<void>((resolve) => (reached = resolve));
    const base = sqlMfaRepository as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const repository = {
      ...sqlMfaRepository,
      [method]: async (...args: unknown[]) => {
        reached();
        await open;
        return base[method]!(...args);
      },
    } as MfaRepository;
    return { service: serviceWith({ repository }), release, arrived };
  }

  it("duas confirmações com o código certo: a segunda espera na trava da conta e é recusada; um lote de códigos e um evento", async () => {
    const admin = await administrator();
    const { token, secret } = await started(admin.email, await issue(admin.id));
    const code = await codeAt(secret);
    const gate = pausedAt("activateFactor");
    const first = confirm(token, code, gate.service);
    try {
      await gate.arrived;
      const second = confirm(token, code);
      await waitForLockWaiters(h.owner, 1);
      gate.release();
      expect(await first).toMatchObject({ ok: true });
      expect(await second).toMatchObject({ ok: false, kind: "invalid" });
    } finally {
      gate.release();
      await first.catch(() => undefined);
    }
    const state = await stateOf(admin.id);
    expect(state).toMatchObject({ factors: ["active"], codes: 10, consumed: 1 });
    expect((state.events as string[]).filter((event) => event === "mfa_bootstrap_consumed")).toHaveLength(1);
  });

  it("revogação durante a confirmação: sem deadlock; quem chega depois não encontra nada a fazer", async () => {
    const admin = await administrator();
    const { token, secret } = await started(admin.email, await issue(admin.id));
    const gate = pausedAt("activateFactor");
    const confirming = confirm(token, await codeAt(secret), gate.service);
    try {
      await gate.arrived;
      const revoking = revokeMfaBootstrapAuthorization({ db: ownerDb, accountId: admin.id, revokedByAccountId: null });
      await waitForLockWaiters(h.owner, 1);
      gate.release();
      expect(await confirming).toMatchObject({ ok: true });
      expect(await revoking).toBe(0);
    } finally {
      gate.release();
      await confirming.catch(() => undefined);
    }

    const revokedFirst = await administrator();
    const enrollment = await started(revokedFirst.email, await issue(revokedFirst.id));
    expect(await revokeMfaBootstrapAuthorization({ db: ownerDb, accountId: revokedFirst.id, revokedByAccountId: null })).toBe(1);
    expect(await confirm(enrollment.token, await codeAt(enrollment.secret))).toMatchObject({ ok: false, reason: "challenge_unusable" });
    expect(await stateOf(revokedFirst.id)).toMatchObject({ factors: ["pending"], codes: 0, consumed: 0 });
  });

  it("revogação que chega primeiro à autorização: a confirmação espera, é recusada e não grava nada", async () => {
    const admin = await administrator();
    const { token, secret } = await started(admin.email, await issue(admin.id));
    const code = await codeAt(secret);
    const revoker = new pg.Client(h.temp.clientConfig);
    await revoker.connect();
    try {
      // Só a linha da autorização fica travada, como na revogação pela API: a conta continua livre para a confirmação.
      await revoker.query("BEGIN");
      await revoker.query("UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now() WHERE account_id = $1", [admin.id]);
      const confirming = confirm(token, code);
      await waitForLockWaiters(h.owner, 1);
      await revoker.query("COMMIT");
      expect(await confirming).toMatchObject({ ok: false, kind: "invalid", reason: "challenge_unusable" });
    } finally {
      await revoker.end();
    }
    expect(await stateOf(admin.id)).toEqual({ ...PENDING, events: ["mfa_bootstrap_revoked", "mfa_enrollment_started"] });
  });

  it("dois consumos diretos da mesma autorização, em transações concorrentes: só um altera a linha e um só evento", async () => {
    const admin = await administrator();
    await started(admin.email, await issue(admin.id));
    await h.runtime.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE account_id = $1", [admin.id]);
    const consume = "UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() WHERE account_id = $1 AND consumed_at IS NULL";
    await h.runtime.query("BEGIN");
    expect((await h.runtime.query(consume, [admin.id])).rowCount).toBe(1);
    const second = h.runtime2.query(consume, [admin.id]);
    await waitForLockWaiters(h.owner, 1);
    await h.runtime.query("COMMIT");
    expect((await second).rowCount).toBe(0);
    const state = await stateOf(admin.id);
    expect(state).toMatchObject({ consumed: 1, factors: ["pending"], codes: 0 });
    expect((state.events as string[]).filter((event) => event === "mfa_bootstrap_consumed")).toHaveLength(1);
  });

  it("dois desafios da mesma autorização confirmados ao mesmo tempo: só o vigente a consome", async () => {
    const admin = await administrator();
    const authorization = await issue(admin.id);
    const old = await started(admin.email, authorization);
    // Só o preparo: o gatilho do desafio impede mudar o prazo, então fica desligado enquanto o primeiro é vencido.
    await h.owner.query("ALTER TABLE iam.mfa_challenges DISABLE TRIGGER USER");
    try {
      await h.owner.query("UPDATE iam.mfa_challenges SET created_at = created_at - interval '10 minutes', expires_at = expires_at - interval '10 minutes' WHERE account_id = $1", [admin.id]);
    } finally {
      await h.owner.query("ALTER TABLE iam.mfa_challenges ENABLE TRIGGER USER");
    }
    const current = await started(admin.email, authorization);
    const [first, second] = await Promise.all([confirm(old.token, await codeAt(old.secret)), confirm(current.token, await codeAt(current.secret))]);
    expect(first).toMatchObject({ ok: false, kind: "invalid" });
    expect(second).toMatchObject({ ok: true });
    const state = await stateOf(admin.id);
    expect(state).toMatchObject({ codes: 10, consumed: 1, challengesDone: 1 });
    expect([...(state.factors as string[])].sort()).toEqual(["active", "disabled"]);
    expect((state.events as string[]).filter((event) => event === "mfa_bootstrap_consumed")).toHaveLength(1);
  });

  it.each([
    ["auditoria do consumo", "mfa_bootstrap_consumed"],
    ["auditoria do cadastro", "mfa_enrolled"],
  ])("falha na %s: a transação inteira é desfeita e a mesma confirmação funciona depois", async (_label, event) => {
    const admin = await administrator();
    await openSession(admin.id);
    const { token, secret } = await started(admin.email, await issue(admin.id));
    const before = await rowsOf(admin.id);
    await h.owner.query("CREATE FUNCTION public.mfbe_reject() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'auditoria simulada'; END $$");
    await h.owner.query(`CREATE TRIGGER zz_mfbe_reject BEFORE INSERT ON iam.auth_events FOR EACH ROW WHEN (NEW.event = '${event}') EXECUTE FUNCTION public.mfbe_reject()`);
    try {
      await expect(confirm(token, await codeAt(secret))).rejects.toThrow();
    } finally {
      await h.owner.query("DROP TRIGGER zz_mfbe_reject ON iam.auth_events");
      await h.owner.query("DROP FUNCTION public.mfbe_reject()");
    }
    expect(await rowsOf(admin.id)).toEqual(before);
    expect(await stateOf(admin.id)).toEqual({ ...PENDING, sessions: 1 });
    expect(await confirm(token, await codeAt(secret))).toMatchObject({ ok: true, sessionsRevoked: 1 });
  });

  it("gatilho da auditoria desligado: o serviço recusa consumir e desfaz tudo", async () => {
    const admin = await administrator();
    const { token, secret } = await started(admin.email, await issue(admin.id));
    const before = await rowsOf(admin.id);
    const trigger = "TRIGGER mfa_bootstrap_authorizations_consumption_event";
    await h.owner.query(`ALTER TABLE iam.mfa_bootstrap_authorizations DISABLE ${trigger}`);
    try {
      await expect(confirm(token, await codeAt(secret))).rejects.toThrow(/consumo sem auditoria/);
    } finally {
      await h.owner.query(`ALTER TABLE iam.mfa_bootstrap_authorizations ENABLE ${trigger}`);
    }
    expect(await rowsOf(admin.id)).toEqual(before);
    expect(await stateOf(admin.id)).toEqual(PENDING);
  });

  it("gravação direta do evento é recusada para a API e para o dono, mesmo com uma autorização realmente consumida", async () => {
    const admin = await administrator();
    const { token, secret } = await started(admin.email, await issue(admin.id));
    expect((await confirm(token, await codeAt(secret))).ok).toBe(true);
    const id = (await h.owner.query<{ id: string }>("SELECT id FROM iam.mfa_bootstrap_authorizations WHERE account_id = $1", [admin.id])).rows[0]!.id;
    for (const client of [h.runtime, h.owner]) {
      expect(await sqlState(client, "INSERT INTO iam.auth_events (account_id, event, bootstrap_authorization_id) VALUES ($1, 'mfa_bootstrap_consumed', $2)", [admin.id, id])).toBe("23514");
      expect(await sqlState(client, "INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'mfa_bootstrap_consumed')", [admin.id])).toBe("23514");
    }
  });

  it("catálogo: gatilhos ligados, funções sem SECURITY DEFINER e com search_path fixo; nenhum privilégio a mais para a API", async () => {
    const triggers = await h.owner.query<{ v: string }>(
      `SELECT concat_ws(' ', t.tgname, t.tgenabled, p.prosecdef, array_to_string(p.proconfig, ',')) AS v FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid
        WHERE t.tgname IN ('auth_events_bootstrap_consumed_guard', 'mfa_bootstrap_authorizations_consumption_event') ORDER BY 1`,
    );
    expect(triggers.rows.map((row) => row.v)).toEqual([
      "auth_events_bootstrap_consumed_guard O f search_path=pg_catalog, pg_temp",
      "mfa_bootstrap_authorizations_consumption_event O f search_path=pg_catalog, pg_temp",
    ]);
    const columns = await h.owner.query<{ v: string }>(
      `SELECT privilege_type || ':' || column_name AS v FROM information_schema.column_privileges
        WHERE grantee = 'torres_runtime' AND table_schema = 'iam' AND table_name = 'mfa_bootstrap_authorizations' ORDER BY 1`,
    );
    expect(columns.rows.map((row) => row.v)).toEqual(
      [
        ...["account_id", "consumed_at", "created_at", "expires_at", "id", "revocation_proof_id", "revoked_at", "token_hash"].map((column) => `SELECT:${column}`),
        ...["consumed_at", "revoked_at", "revoked_by_account_id"].map((column) => `UPDATE:${column}`),
      ].sort(),
    );
  });
});

describe.skipIf(resolution.status === "absent")("migration audit-mfa-bootstrap-consumption: Down e Up (integração, banco temporário)", () => {
  let subset: MigrationSubset;
  let h: SessionDbHarness;
  beforeAll(async () => {
    subset = await migrationsUpTo(MIGRATION);
    h = await openSessionDbHarness(resolution, "mfbe", { migrationsDir: subset.dir });
  });
  afterAll(async () => {
    await h?.close();
    await subset?.remove();
  });
  const migrate = (direction: "up" | "down") =>
    runMigrations({ config: h.config.database, direction, logger: migrationsLogger, dir: subset.dir, ...(direction === "down" ? { count: 1 } : {}) });
  const catalog = async () =>
    (
      await h.owner.query<{ v: string }>(
        `SELECT 'check ' || pg_get_constraintdef(oid) AS v FROM pg_constraint WHERE conname = 'auth_events_bootstrap_revocation_check'
         UNION ALL SELECT 'policy ' || policyname FROM pg_policies WHERE schemaname = 'iam' AND tablename = 'auth_events'
         UNION ALL SELECT 'trigger ' || tgname FROM pg_trigger WHERE NOT tgisinternal AND tgrelid IN ('iam.auth_events'::regclass, 'iam.mfa_bootstrap_authorizations'::regclass)
         ORDER BY 1`,
      )
    ).rows.map((row) => row.v);

  it("sem eventos: Down volta ao estado anterior e Up refaz; com consumo registrado, o Down recusa e nada muda", async () => {
    const applied = await catalog();
    expect(applied).toContain("policy auth_events_runtime_bootstrap_consumed");
    await migrate("down");
    const before = await catalog();
    expect(before.some((item) => item.includes("consum"))).toBe(false);
    await migrate("up");
    expect(await catalog()).toEqual(applied);

    const id = randomUUID();
    await h.owner.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [id, `mfbe-down-${Date.now()}@exemplo.test`]);
    await h.owner.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [id]);
    const authorization = (
      await h.owner.query<{ id: string }>("INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour') RETURNING id", [id, randomBytes(32)])
    ).rows[0]!.id;
    const challenge = (
      await h.runtime.query<{ id: string }>("INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, bootstrap_id) VALUES ($1, 'enroll', $2, $3) RETURNING id", [id, randomBytes(32), authorization])
    ).rows[0]!.id;
    await h.runtime.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [challenge]);
    await h.runtime.query("UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() WHERE id = $1", [authorization]);
    await expect(migrate("down")).rejects.toThrow();
    expect(await catalog()).toEqual(applied);
    expect((await h.owner.query("SELECT 1 FROM iam.auth_events WHERE event = 'mfa_bootstrap_consumed' AND bootstrap_authorization_id = $1", [authorization])).rowCount).toBe(1);
  });
});
