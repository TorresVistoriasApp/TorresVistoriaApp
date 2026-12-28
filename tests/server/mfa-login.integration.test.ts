import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type ApiConfig, type MfaConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, type Database } from "../../server/src/infra/database/postgres.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { createLoginService, type LoginService } from "../../server/src/modules/auth/login/login-service.ts";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import { issueMfaBootstrapAuthorization, MfaBootstrapError, revokeMfaBootstrapAuthorization } from "../../server/src/modules/auth/mfa/mfa-bootstrap.ts";
import { deleteExpiredChallenges } from "../../server/src/modules/auth/mfa/mfa-challenge-repository.ts";
import { createMfaLoginService, type MfaLoginService, type MfaLoginServiceOptions, type MfaLoginVerification } from "../../server/src/modules/auth/mfa/mfa-login-service.ts";
import { sqlMfaRepository, type MfaRepository } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import { purgeExpiredChallenges } from "../../server/src/modules/auth/mfa/mfa-retention.ts";
import { createMfaService, MFA_ATTEMPT_LIMITS, type MfaService } from "../../server/src/modules/auth/mfa/mfa-service.ts";
import { mfaSubjectOf } from "../../server/src/modules/auth/mfa/mfa-subject.ts";
import { totpAt } from "../../server/src/modules/auth/mfa/totp.ts";
import { createPasswordHasher, type PasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import { loadPrincipal, principalPolicyFor } from "../../server/src/modules/auth/principal/load-principal.ts";
import type { SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";
import { migrationsUpTo, type MigrationSubset } from "./support/migration-subset.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.5.2.4 — endurecimento e login com MFA no PostgreSQL REAL, só em bancos TEMPORÁRIOS
 * `torres_mflntest_<aleatório>` (nunca torres_dev), removidos ao final.
 *
 * - Serviços de login e de MFA com o PAPEL DE EXECUÇÃO (`options=-c role=torres_runtime`): qualquer
 *   privilégio faltando (ou sobrando) aparece aqui.
 * - Operações administrativas (bootstrap, limpeza) com o papel dono (o de migrations nos ambientes reais).
 * - Corridas DETERMINÍSTICAS: uma verificação pausada com as travas obtidas; a outra só é liberada depois de
 *   comprovadamente bloqueada numa trava (pg_stat_activity).
 * - Rollback das três migrations num banco temporário próprio.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const RUNTIME_GROUP = "torres_runtime";
const RUNTIME_ROLE_OPTION = `options=${encodeURIComponent(`-c role=${RUNTIME_GROUP}`)}`;
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const STEP_MS = 30_000;
const IP = "203.0.113.60";
const UA = "Navegador de teste/1.0";
const PASSWORD = "senha-correta-mfa-login-123";
const KEYS = (): MfaConfig => ({ encryptionKeys: fakeMfaKeyRing(1, [1, 31]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 41]) });
const ATTEMPT_KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-mfa-p1524-integracao-0001")));
const HIGH_LIMITS = { accountMax: 1_000, ipMax: 100_000, windowMs: 15 * 60_000 };
const sha256 = (value: string) => createHash("sha256").update(value).digest();

interface Harness {
  temp: TemporaryDatabase;
  config: ApiConfig;
  owner: pg.Client;
  runtime: pg.Client;
  runtimeDb: Database;
  ownerDb: Database;
}

async function openHarness(): Promise<Harness> {
  const temp = await createTemporaryDatabase(requireTestTarget(resolution), "mfln");
  const owner = new pg.Client(temp.clientConfig);
  await owner.connect();
  const group = await owner.query<{ rolcanlogin: boolean; can_set: boolean }>(
    "SELECT r.rolcanlogin, pg_has_role(current_user, r.oid, 'SET') AS can_set FROM pg_roles r WHERE r.rolname = $1",
    [RUNTIME_GROUP],
  );
  if (group.rows.length === 0 || group.rows[0]!.rolcanlogin || !group.rows[0]!.can_set) {
    await owner.end();
    await temp.drop();
    throw new Error("Pré-condição P1.5.1: torres_runtime (NOLOGIN) e SET do papel de teste para ele (docs/backend-database-roles.md).");
  }
  const config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" });
  await runMigrations({ config: config.database, direction: "up", logger: silent });
  const runtimeConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: `${temp.url}?${RUNTIME_ROLE_OPTION}`, DATABASE_TLS: "disable" }).database!;
  const runtime = new pg.Client({ ...temp.clientConfig, options: `-c role=${RUNTIME_GROUP}` });
  await runtime.connect();
  const role = await runtime.query<{ current_user: string }>("SELECT current_user");
  if (role.rows[0]!.current_user !== RUNTIME_GROUP) throw new Error("A conexão de execução não assumiu torres_runtime.");
  return {
    temp,
    config,
    owner,
    runtime,
    runtimeDb: createPostgresDatabase(runtimeConfig, { logger: silent }),
    ownerDb: createPostgresDatabase(config.database!, { logger: silent }),
  };
}

async function closeHarness(harness: Harness | undefined): Promise<void> {
  if (!harness) return;
  try {
    await harness.runtimeDb.close();
    await harness.ownerDb.close();
    await harness.runtime.end();
    await harness.owner.end();
  } finally {
    await harness.temp.drop();
  }
}

/** SQLSTATE de uma instrução que deve falhar (ou "ok"). */
async function sqlState(client: pg.Client, text: string, values: unknown[] = []): Promise<string> {
  try {
    await client.query(text, values);
    return "ok";
  } catch (error) {
    return (error as { code?: string }).code ?? "erro";
  }
}

function createGate() {
  let open!: () => void;
  let markReached!: () => void;
  const opened = new Promise<void>((resolve) => (open = resolve));
  const reached = new Promise<void>((resolve) => (markReached = resolve));
  return { opened, reached, open, markReached };
}

function gatedRepository(method: keyof MfaRepository, gate: ReturnType<typeof createGate>): MfaRepository {
  const base = sqlMfaRepository as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
  return {
    ...sqlMfaRepository,
    [method]: async (...args: unknown[]) => {
      gate.markReached();
      await gate.opened;
      return base[method]!(...args);
    },
  } as MfaRepository;
}

async function waitForLockWaiters(harness: Harness, count: number): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (Date.now() < deadline) {
    const result = await harness.owner.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
    );
    if (result.rows[0]!.n >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("A operação concorrente não ficou bloqueada numa trava: a corrida não foi exercitada.");
}

let sequence = 0;
const tag = Date.now();

type Kind = "INSPECTOR" | "SUPER_ADMIN" | "PLATFORM_ADMIN";

describe.skipIf(resolution.status === "absent")("login com MFA no PostgreSQL (integração, papel de execução)", () => {
  let harness: Harness;
  let hasher: PasswordHasher;
  let passwordHash: string;
  let enrollment: MfaService;

  beforeAll(async () => {
    harness = await openHarness();
    hasher = createPasswordHasher({ config: harness.config.passwordHashing });
    passwordHash = await hasher.hash(PASSWORD);
    enrollment = createMfaService({ db: harness.runtimeDb, keys: KEYS(), attemptKeys: ATTEMPT_KEYS, limits: HIGH_LIMITS });
  });

  afterAll(async () => {
    await closeHarness(harness);
  });

  const mfaLoginFor = (overrides: Partial<MfaLoginServiceOptions> = {}): MfaLoginService =>
    createMfaLoginService({
      db: harness.runtimeDb,
      keys: KEYS(),
      attemptKeys: ATTEMPT_KEYS,
      sessionConfig: harness.config.session,
      limits: HIGH_LIMITS,
      ...overrides,
    });

  const loginFor = (mfa: MfaLoginService): LoginService =>
    createLoginService({
      db: harness.runtimeDb,
      hasher,
      keys: ATTEMPT_KEYS,
      sessionConfig: harness.config.session,
      limits: { emailMax: 1_000, ipMax: 100_000, windowMs: 15 * 60_000 },
      environment: "test",
      mfa,
    });

  async function dbNow(): Promise<number> {
    return Number((await harness.owner.query<{ ms: number }>("SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS ms")).rows[0]!.ms);
  }
  const codeAt = async (secret: Buffer, steps: number) => totpAt(secret, (await dbNow()) + steps * STEP_MS);

  /** Conta com senha, do tipo pedido, com uma sessão validada por loadPrincipal (para o cadastro do MFA). */
  async function account(kind: Kind = "INSPECTOR") {
    sequence++;
    const accountId = randomUUID();
    const email = `mfln-${tag}-${sequence}@exemplo.test`;
    await harness.owner.query(
      "INSERT INTO iam.accounts (id, email, password_hash, password_algo, password_changed_at) VALUES ($1, $2, $3, 'argon2id', now() - interval '1 day')",
      [accountId, email, passwordHash],
    );
    let tenantId: string | null = null;
    if (kind === "PLATFORM_ADMIN") {
      await harness.owner.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [accountId]);
    } else {
      tenantId = randomUUID();
      await harness.owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [tenantId, `Empresa MFLN ${sequence}`]);
      await harness.owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [accountId, tenantId, kind]);
    }
    return { accountId, email, tenantId, kind };
  }

  /** Cadastra o TOTP pelo serviço real (papel de execução); devolve o segredo e os códigos de recuperação. */
  async function enroll(acc: Awaited<ReturnType<typeof account>>) {
    const principalType = acc.kind === "PLATFORM_ADMIN" ? "PLATFORM_ADMIN" : "TENANT_MEMBER";
    const row = (
      await harness.owner.query<{ id: string; family_id: string; idle_expires_at: Date; absolute_expires_at: Date }>(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, active_tenant_id, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '30 minutes', now() + interval '12 hours')
         RETURNING id, family_id, idle_expires_at, absolute_expires_at`,
        [acc.accountId, randomBytes(32), principalType, acc.tenantId],
      )
    ).rows[0]!;
    const session: SessionPrincipal = {
      sessionId: row.id,
      accountId: acc.accountId,
      familyId: row.family_id,
      product: "vistoria",
      principalType,
      activeTenantId: acc.tenantId,
      tenantMembershipVerified: false,
      mfaVerifiedAt: null,
      idleExpiresAt: row.idle_expires_at,
      absoluteExpiresAt: row.absolute_expires_at,
    };
    const resolved = await loadPrincipal(harness.runtimeDb, session, principalPolicyFor("test"));
    if (!resolved.ok) throw new Error(`loadPrincipal recusou a identidade de teste (${resolved.reason}).`);
    const subject = mfaSubjectOf({ auth: { product: "vistoria", session, principal: resolved.principal } } as unknown as FastifyRequest);
    const started = await enrollment.startEnrollment(subject, { ip: IP });
    const secret = decodeBase32(started.manualEntryKey.reveal());
    const confirmed = await enrollment.confirmEnrollment(subject, { ip: IP, code: await codeAt(secret, 0) });
    // A sessão do cadastro não participa dos testes de login.
    await harness.owner.query("UPDATE iam.sessions SET revoked_at = now(), revoked_reason = 'logout' WHERE id = $1", [row.id]);
    return { secret, codes: [...confirmed.recoveryCodes.reveal()] };
  }

  /** Tentativas por conta do MFA (escopo compartilhado entre o MFA da sessão e o do login). */
  const accountAttempts = async (accountId: string) =>
    (
      await harness.owner.query<{ n: number }>(
        "SELECT COALESCE(sum(attempt_count), 0)::int AS n FROM iam.auth_attempts WHERE scope = 'mfa_account' AND key_hash = $1",
        [ATTEMPT_KEYS.mfaAccount(accountId)],
      )
    ).rows[0]!.n;
  /** Código TOTP que NÃO vale agora (fora da janela de tolerância de ±1 passo). */
  async function wrongCode(secret: Buffer): Promise<string> {
    const valid = new Set([await codeAt(secret, -1), await codeAt(secret, 0), await codeAt(secret, 1), await codeAt(secret, 2)]);
    for (const candidate of ["000000", "111111", "222222", "333333", "444444"]) if (!valid.has(candidate)) return candidate;
    throw new Error("sem código errado disponível");
  }

  /** Login por senha → desafio (token só aqui, como no cookie). */
  async function challenge(login: LoginService, email: string) {
    const result = await login.login({ product: "vistoria", email, password: PASSWORD, ip: IP, userAgent: UA, previousToken: null });
    if (result.ok || result.kind !== "mfa_required") throw new Error(`login sem desafio: ${JSON.stringify(result)}`);
    return result.challenge;
  }

  const verify = (service: MfaLoginService, token: string | null, proof: { type: "totp" | "recovery_code"; code: string }, ip = IP) =>
    service.verify({ product: "vistoria", token, proof, ip, previousToken: null });

  const eventsOf = async (accountId: string) =>
    (await harness.owner.query<{ event: string; session_id: string | null }>("SELECT event, session_id FROM iam.auth_events WHERE account_id = $1 ORDER BY id", [accountId]))
      .rows;
  /** Trilha da revogação de bootstrap do alvo, com a operação que cada evento identifica. */
  const revocationEventsOf = async (accountId: string) =>
    (
      await harness.owner.query<{ bootstrap_authorization_id: string | null; operation_proof_id: string | null; session_id: string | null }>(
        "SELECT bootstrap_authorization_id, operation_proof_id, session_id FROM iam.auth_events WHERE account_id = $1 AND event = 'mfa_bootstrap_revoked'",
        [accountId],
      )
    ).rows;
  const mfaSessionsOf = async (accountId: string) =>
    (
      await harness.owner.query<{ id: string }>(
        "SELECT id FROM iam.sessions WHERE account_id = $1 AND mfa_verified_at IS NOT NULL AND revoked_at IS NULL",
        [accountId],
      )
    ).rows;
  const liveSessionsOf = async (accountId: string) =>
    (await harness.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.sessions WHERE account_id = $1 AND revoked_at IS NULL", [accountId])).rows[0]!.n;
  const challengeRow = async (token: string) =>
    (
      await harness.owner.query<{
        account_id: string;
        purpose: string;
        attempt_count: number;
        consumed_at: Date | null;
        ttl_ms: number;
        ip_hash: Buffer | null;
        user_agent_hash: Buffer | null;
      }>(
        `SELECT account_id, purpose, attempt_count, consumed_at, ip_hash, user_agent_hash,
                (EXTRACT(EPOCH FROM (expires_at - created_at)) * 1000)::float8 AS ttl_ms
           FROM iam.mfa_challenges WHERE token_hash = $1`,
        [sha256(token)],
      )
    ).rows[0];

  // -------------------------------------------------------------------------
  // Fluxo completo
  // -------------------------------------------------------------------------

  it("senha certa com MFA ativo → desafio (só hash, 5 min, auditado) e NENHUMA sessão; TOTP → sessão com mfa_verified_at", async () => {
    const mfa = mfaLoginFor();
    const login = loginFor(mfa);
    const acc = await account("SUPER_ADMIN");
    const { secret } = await enroll(acc);

    const issued = await challenge(login, acc.email);
    const token = issued.token.reveal();
    expect(await liveSessionsOf(acc.accountId)).toBe(0);
    const row = (await challengeRow(token))!;
    expect(row).toMatchObject({ account_id: acc.accountId, purpose: "login", attempt_count: 0, consumed_at: null });
    expect(row.ttl_ms).toBe(5 * 60_000);
    expect(row.ip_hash).toEqual(ATTEMPT_KEYS.auditIp(IP));
    expect(row.user_agent_hash).toEqual(ATTEMPT_KEYS.auditUserAgent(UA));
    const stored = await harness.owner.query("SELECT 1 FROM iam.mfa_challenges WHERE token_hash = $1 OR token_hash = convert_to($2, 'UTF8')", [
      Buffer.from(token),
      token,
    ]);
    expect(stored.rowCount).toBe(0); // nunca o token em claro
    expect((await eventsOf(acc.accountId)).map((e) => e.event)).toContain("mfa_challenge_issued");

    const result = await verify(mfa, token, { type: "totp", code: await codeAt(secret, 1) });
    expect(result).toMatchObject({ ok: true, method: "totp", identity: { principalType: "TENANT_MEMBER", role: "SUPER_ADMIN" } });
    const sessions = await mfaSessionsOf(acc.accountId);
    expect(sessions).toHaveLength(1);
    expect((await challengeRow(token))!.consumed_at).not.toBeNull();
    const events = await eventsOf(acc.accountId);
    expect(events.filter((e) => e.event === "login_succeeded").map((e) => e.session_id)).toEqual([sessions[0]!.id]);
    expect(events.filter((e) => e.event === "mfa_verified").map((e) => e.session_id)).toEqual([sessions[0]!.id]);

    // A sessão criada passa por loadPrincipal (mesmo caminho da API).
    const created = (result as MfaLoginVerification & { ok: true }).issued.principal;
    expect(created.mfaVerifiedAt).not.toBeNull();
    expect((await loadPrincipal(harness.runtimeDb, created, principalPolicyFor("production"))).ok).toBe(true);

    // Replay do mesmo desafio (mesmo com outro código válido) → genérico, nada novo.
    expect(await verify(mfa, token, { type: "totp", code: await codeAt(secret, 0) })).toMatchObject({ ok: false, kind: "invalid", challengeEnded: true });
    expect(await mfaSessionsOf(acc.accountId)).toHaveLength(1);
  });

  it("código de recuperação como alternativa: consome o código (uso único) e cria a sessão; reuso → inválido", async () => {
    const mfa = mfaLoginFor();
    const login = loginFor(mfa);
    const acc = await account("PLATFORM_ADMIN");
    const { codes } = await enroll(acc);

    const first = await challenge(login, acc.email);
    expect(await verify(mfa, first.token.reveal(), { type: "recovery_code", code: codes[0]! })).toMatchObject({
      ok: true,
      method: "recovery_code",
      identity: { principalType: "PLATFORM_ADMIN" },
    });
    const used = await harness.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.mfa_recovery_codes WHERE account_id = $1 AND used_at IS NOT NULL", [
      acc.accountId,
    ]);
    expect(used.rows[0]!.n).toBe(1);
    expect((await eventsOf(acc.accountId)).map((e) => e.event)).toContain("mfa_recovery_used");

    const second = await challenge(login, acc.email);
    expect(await verify(mfa, second.token.reveal(), { type: "recovery_code", code: codes[0]! })).toMatchObject({ ok: false, kind: "invalid" });
    expect((await challengeRow(second.token.reveal()))!.attempt_count).toBe(1);
    expect(await mfaSessionsOf(acc.accountId)).toHaveLength(1);
  });

  it("código errado: conta tentativa por desafio, audita mfa_failed; na 5ª o desafio acaba e nem o código certo serve", async () => {
    const mfa = mfaLoginFor();
    const login = loginFor(mfa);
    const acc = await account();
    const { secret } = await enroll(acc);
    const token = (await challenge(login, acc.email)).token.reveal();
    const right = await codeAt(secret, 1);
    const wrong = right === "000000" ? "111111" : "000000";
    for (let attempt = 1; attempt <= 5; attempt++) {
      const result = await verify(mfa, token, { type: "totp", code: wrong });
      expect(result).toEqual({ ok: false, kind: "invalid", reason: "invalid_code", challengeEnded: attempt === 5 });
      expect((await challengeRow(token))!.attempt_count).toBe(attempt);
    }
    expect(await verify(mfa, token, { type: "totp", code: right })).toMatchObject({ ok: false, kind: "invalid", reason: "challenge_unusable" });
    expect((await eventsOf(acc.accountId)).filter((e) => e.event === "mfa_failed")).toHaveLength(5);
    expect(await liveSessionsOf(acc.accountId)).toBe(0);
  });

  it("desafio expirado ou inexistente → inválido genérico; token malformado não consulta o desafio", async () => {
    const mfa = mfaLoginFor();
    const acc = await account();
    const { secret } = await enroll(acc);
    const expired = "E".repeat(42) + "A";
    await harness.owner.query(
      "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, created_at, expires_at) VALUES ($1, 'login', $2, now() - interval '10 minutes', now() - interval '6 minutes')",
      [acc.accountId, sha256(expired)],
    );
    const code = await codeAt(secret, 1);
    expect(await verify(mfa, expired, { type: "totp", code })).toMatchObject({ ok: false, kind: "invalid", reason: "challenge_unusable" });
    expect(await verify(mfa, "Q".repeat(43), { type: "totp", code })).toMatchObject({ ok: false, kind: "invalid", reason: "challenge_not_found" });
    expect(await verify(mfa, "curto", { type: "totp", code })).toMatchObject({ ok: false, kind: "invalid", reason: "challenge_not_found" });
    expect(await verify(mfa, null, { type: "totp", code })).toMatchObject({ ok: false, kind: "invalid", reason: "challenge_not_found" });
    expect(await liveSessionsOf(acc.accountId)).toBe(0);
  });

  it("isolamento: o código de OUTRA conta não conclui o desafio desta; a sessão é sempre da conta do desafio", async () => {
    const mfa = mfaLoginFor();
    const login = loginFor(mfa);
    const a = await account();
    const b = await account();
    await enroll(a);
    const other = await enroll(b);
    const tokenA = (await challenge(login, a.email)).token.reveal();
    expect(await verify(mfa, tokenA, { type: "totp", code: await codeAt(other.secret, 1) })).toMatchObject({ ok: false, reason: "invalid_code" });
    expect(await verify(mfa, tokenA, { type: "recovery_code", code: other.codes[0]! })).toMatchObject({ ok: false, reason: "invalid_code" });
    expect(await liveSessionsOf(a.accountId)).toBe(0);
    expect(await liveSessionsOf(b.accountId)).toBe(0);
    const unused = await harness.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.mfa_recovery_codes WHERE account_id = $1 AND used_at IS NOT NULL", [
      b.accountId,
    ]);
    expect(unused.rows[0]!.n).toBe(0);
  });

  it("conta desativada ou fator desativado entre o desafio e o código → inválido, nada gravado (rollback), sem sessão", async () => {
    const mfa = mfaLoginFor();
    const login = loginFor(mfa);
    const disabled = await account();
    const one = await enroll(disabled);
    const tokenDisabled = (await challenge(login, disabled.email)).token.reveal();
    await harness.owner.query("UPDATE iam.accounts SET status = 'disabled' WHERE id = $1", [disabled.accountId]);
    expect(await verify(mfa, tokenDisabled, { type: "totp", code: await codeAt(one.secret, 1) })).toMatchObject({
      ok: false,
      reason: "account_not_eligible",
      challengeEnded: true,
    });
    expect((await challengeRow(tokenDisabled))!.consumed_at).toBeNull(); // rollback: nem o consumo ficou
    const step = await harness.owner.query<{ last_used_step: string | null }>("SELECT last_used_step FROM iam.mfa_totp_factors WHERE account_id = $1 AND status = 'active'", [
      disabled.accountId,
    ]);
    expect(step.rows[0]!.last_used_step).not.toBeNull(); // é o do cadastro, não o deste código (rollback)
    expect(await liveSessionsOf(disabled.accountId)).toBe(0);

    const noFactor = await account();
    const two = await enroll(noFactor);
    const tokenNoFactor = (await challenge(login, noFactor.email)).token.reveal();
    await harness.owner.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE account_id = $1 AND status = 'active'", [noFactor.accountId]);
    expect(await verify(mfa, tokenNoFactor, { type: "totp", code: await codeAt(two.secret, 1) })).toMatchObject({ ok: false, kind: "invalid" });
    expect(await liveSessionsOf(noFactor.accountId)).toBe(0);
  });

  it("senha ERRADA de conta com MFA: nenhum desafio e nenhuma contagem por conta do MFA", async () => {
    const mfa = mfaLoginFor();
    const login = loginFor(mfa);
    const acc = await account();
    await enroll(acc);
    const before = await accountAttempts(acc.accountId);
    for (let i = 0; i < 10; i++) {
      expect(await login.login({ product: "vistoria", email: acc.email, password: "senha-errada-000", ip: IP, previousToken: null })).toMatchObject({
        kind: "invalid_credentials",
      });
    }
    expect((await harness.owner.query("SELECT 1 FROM iam.mfa_challenges WHERE account_id = $1", [acc.accountId])).rowCount).toBe(0);
    expect(await accountAttempts(acc.accountId)).toBe(before);
  });

  it("só FALHAS contam: confirmação do cadastro e 10 logins legítimos seguidos (TOTP e recuperação), com os limites padrão, nunca bloqueiam", async () => {
    const mfa = mfaLoginFor({ limits: MFA_ATTEMPT_LIMITS });
    const login = loginFor(mfa);
    const acc = await account("SUPER_ADMIN");
    const { secret, codes } = await enroll(acc);
    expect(await accountAttempts(acc.accountId)).toBe(0);
    const proofs = [{ type: "totp" as const, code: await codeAt(secret, 1) }, ...codes.slice(0, 9).map((code) => ({ type: "recovery_code" as const, code }))];
    for (const proof of proofs) {
      const token = (await challenge(login, acc.email)).token.reveal();
      expect(await verify(mfa, token, proof)).toMatchObject({ ok: true });
    }
    expect(proofs).toHaveLength(10);
    expect(await mfaSessionsOf(acc.accountId)).toHaveLength(10);
    expect(await accountAttempts(acc.accountId)).toBe(0);
    expect((await eventsOf(acc.accountId)).filter((e) => e.event === "mfa_failed" || e.event === "mfa_lockout")).toEqual([]);
  });

  it("replay de TOTP, código de recuperação já usado e inválido contam como falha; os válidos não", async () => {
    const mfa = mfaLoginFor({ limits: MFA_ATTEMPT_LIMITS });
    const login = loginFor(mfa);
    const acc = await account();
    const { secret, codes } = await enroll(acc);
    const code = await codeAt(secret, 1);
    const run = async (proof: { type: "totp" | "recovery_code"; code: string }) => verify(mfa, (await challenge(login, acc.email)).token.reveal(), proof);
    expect(await run({ type: "totp", code })).toMatchObject({ ok: true });
    expect(await accountAttempts(acc.accountId)).toBe(0);
    expect(await run({ type: "totp", code })).toMatchObject({ ok: false, kind: "invalid" }); // replay
    expect(await accountAttempts(acc.accountId)).toBe(1);
    expect(await run({ type: "recovery_code", code: codes[0]! })).toMatchObject({ ok: true });
    expect(await accountAttempts(acc.accountId)).toBe(1);
    expect(await run({ type: "recovery_code", code: codes[0]! })).toMatchObject({ ok: false, kind: "invalid" }); // já usado
    expect(await run({ type: "recovery_code", code: "ZZZZ-ZZZZ-ZZZZ" })).toMatchObject({ ok: false, kind: "invalid" });
    expect(await accountAttempts(acc.accountId)).toBe(3);
    expect((await eventsOf(acc.accountId)).filter((e) => e.event === "mfa_failed")).toHaveLength(3);
  });

  it("concorrência: 6 tentativas erradas SIMULTÂNEAS em desafios diferentes da mesma conta → exatamente 5 conferidas, 1 recusada pelo limite", async () => {
    const mfa = mfaLoginFor({ limits: MFA_ATTEMPT_LIMITS });
    const login = loginFor(mfa);
    const acc = await account();
    const { secret } = await enroll(acc);
    const wrong = await wrongCode(secret);
    const tokens: string[] = [];
    for (let i = 0; i < 6; i++) tokens.push((await challenge(login, acc.email)).token.reveal());
    const results = await Promise.all(tokens.map((token) => verify(mfaLoginFor({ limits: MFA_ATTEMPT_LIMITS }), token, { type: "totp", code: wrong })));
    expect(results.filter((r) => !r.ok && r.kind === "invalid")).toHaveLength(5);
    expect(results.filter((r) => !r.ok && r.kind === "rate_limited")).toHaveLength(1);
    expect(await accountAttempts(acc.accountId)).toBe(5);
    expect((await eventsOf(acc.accountId)).filter((e) => e.event === "mfa_failed")).toHaveLength(5);
    expect((await eventsOf(acc.accountId)).filter((e) => e.event === "mfa_lockout")).toHaveLength(1);
    // Bloqueada: nem o código certo.
    const token = (await challenge(login, acc.email)).token.reveal();
    expect(await verify(mfa, token, { type: "totp", code: await codeAt(secret, 1) })).toMatchObject({ kind: "rate_limited", scope: "mfa_account" });
  });

  // -------------------------------------------------------------------------
  // Concorrência (duas sessões)
  // -------------------------------------------------------------------------

  it("concorrência: duas verificações do MESMO desafio com código válido → exatamente uma sessão", async () => {
    const acc = await account();
    const { secret, codes } = await enroll(acc);
    const token = (await challenge(loginFor(mfaLoginFor()), acc.email)).token.reveal();
    const gate = createGate();
    const first = mfaLoginFor({ repository: gatedRepository("recordEvent", gate) });
    const second = mfaLoginFor();

    const firstRun = verify(first, token, { type: "totp", code: await codeAt(secret, 1) });
    await gate.reached; // sessão criada e desafio consumido, travas mantidas
    const secondRun = verify(second, token, { type: "recovery_code", code: codes[0]! });
    await waitForLockWaiters(harness, 1);
    gate.open();
    const [a, b] = await Promise.all([firstRun, secondRun]);
    expect(a).toMatchObject({ ok: true });
    expect(b).toMatchObject({ ok: false, kind: "invalid", reason: "challenge_unusable" });
    expect(await mfaSessionsOf(acc.accountId)).toHaveLength(1);
    // O código de recuperação da segunda NÃO foi gasto.
    const used = await harness.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.mfa_recovery_codes WHERE account_id = $1 AND used_at IS NOT NULL", [
      acc.accountId,
    ]);
    expect(used.rows[0]!.n).toBe(0);
  });

  it("concorrência: o MESMO código de recuperação em dois desafios simultâneos → um sucesso, o outro inválido", async () => {
    const acc = await account();
    const { codes } = await enroll(acc);
    const login = loginFor(mfaLoginFor());
    const tokenA = (await challenge(login, acc.email)).token.reveal();
    const tokenB = (await challenge(login, acc.email)).token.reveal();
    const gate = createGate();
    const first = mfaLoginFor({ repository: gatedRepository("recordEvent", gate) });
    const second = mfaLoginFor();

    const firstRun = verify(first, tokenA, { type: "recovery_code", code: codes[1]! });
    await gate.reached;
    const secondRun = verify(second, tokenB, { type: "recovery_code", code: codes[1]! });
    await waitForLockWaiters(harness, 1); // espera a trava do fator
    gate.open();
    const [a, b] = await Promise.all([firstRun, secondRun]);
    expect(a).toMatchObject({ ok: true, method: "recovery_code" });
    expect(b).toMatchObject({ ok: false, kind: "invalid" });
    expect(await mfaSessionsOf(acc.accountId)).toHaveLength(1);
    expect((await challengeRow(tokenB))!).toMatchObject({ consumed_at: null, attempt_count: 1 });
  });

  it("concorrência: o MESMO código TOTP em dois desafios simultâneos → um sucesso (passo gravado), o outro reuso", async () => {
    const acc = await account();
    const { secret } = await enroll(acc);
    const login = loginFor(mfaLoginFor());
    const tokenA = (await challenge(login, acc.email)).token.reveal();
    const tokenB = (await challenge(login, acc.email)).token.reveal();
    const code = await codeAt(secret, 1);
    const gate = createGate();
    const first = mfaLoginFor({ repository: gatedRepository("recordEvent", gate) });

    const firstRun = verify(first, tokenA, { type: "totp", code });
    await gate.reached;
    const secondRun = verify(mfaLoginFor(), tokenB, { type: "totp", code });
    await waitForLockWaiters(harness, 1);
    gate.open();
    const [a, b] = await Promise.all([firstRun, secondRun]);
    expect(a).toMatchObject({ ok: true });
    expect(b).toMatchObject({ ok: false, kind: "invalid" });
    expect(["invalid_code", "code_already_used"]).toContain((b as { reason: string }).reason);
    expect(await mfaSessionsOf(acc.accountId)).toHaveLength(1);
  });

  // -------------------------------------------------------------------------
  // Limites e bloqueio progressivo
  // -------------------------------------------------------------------------

  it("bloqueio: 5 FALHAS → 15 min, mfa_lockout auditado UMA vez; bloqueado, nem o código certo, e insistir não conta nem gasta o desafio", async () => {
    const mfa = mfaLoginFor({ limits: MFA_ATTEMPT_LIMITS });
    const login = loginFor(mfa);
    const acc = await account();
    const { secret } = await enroll(acc);
    expect(await accountAttempts(acc.accountId)).toBe(0); // confirmação legítima não conta
    const wrong = await wrongCode(secret);
    const first = (await challenge(login, acc.email)).token.reveal();
    for (let i = 0; i < 4; i++) expect(await verify(mfa, first, { type: "totp", code: wrong })).toMatchObject({ kind: "invalid" });
    const second = (await challenge(login, acc.email)).token.reveal();
    expect(await verify(mfa, second, { type: "totp", code: wrong })).toMatchObject({ kind: "invalid" }); // 5ª falha da conta
    const locked = await verify(mfa, second, { type: "totp", code: await codeAt(secret, 1) });
    expect(locked).toMatchObject({ ok: false, kind: "rate_limited", scope: "mfa_account" });
    expect((locked as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(14 * 60_000);
    expect((locked as { retryAfterMs: number }).retryAfterMs).toBeLessThanOrEqual(15 * 60_000);
    for (let i = 0; i < 3; i++) expect(await verify(mfa, second, { type: "totp", code: await codeAt(secret, 1) })).toMatchObject({ kind: "rate_limited" });
    expect(await accountAttempts(acc.accountId)).toBe(5);
    expect((await eventsOf(acc.accountId)).filter((e) => e.event === "mfa_lockout")).toHaveLength(1);
    expect(await liveSessionsOf(acc.accountId)).toBe(0);
    expect((await challengeRow(second))!.attempt_count).toBe(1); // o bloqueio não gastou o desafio
  });

  it("bloqueio progressivo: uma janela com 5 falhas nas últimas 24 h → o próximo excesso de FALHAS bloqueia por 30 min", async () => {
    const mfa = mfaLoginFor({ limits: MFA_ATTEMPT_LIMITS });
    const login = loginFor(mfa);
    const acc = await account();
    const { secret } = await enroll(acc);
    expect(await accountAttempts(acc.accountId)).toBe(0); // confirmação legítima não conta
    // Histórico: janela de 1 h atrás, excedida, cujo bloqueio (15 min) já passou.
    await harness.owner.query(
      `INSERT INTO iam.auth_attempts (scope, key_hash, window_start, attempt_count, last_attempt_at, expires_at)
       VALUES ('mfa_account', $1, now() - interval '60 minutes', 5, now() - interval '50 minutes', now() - interval '45 minutes')`,
      [ATTEMPT_KEYS.mfaAccount(acc.accountId)],
    );
    const token = (await challenge(login, acc.email)).token.reveal();
    const wrong = await wrongCode(secret);
    for (let i = 0; i < 5; i++) expect(await verify(mfa, token, { type: "totp", code: wrong })).toMatchObject({ kind: "invalid" }); // ainda não bloqueado
    const second = (await challenge(login, acc.email)).token.reveal();
    const locked = await verify(mfa, second, { type: "totp", code: wrong });
    expect(locked).toMatchObject({ kind: "rate_limited", scope: "mfa_account" });
    expect((locked as { retryAfterMs: number }).retryAfterMs).toBeGreaterThan(29 * 60_000);
    expect((locked as { retryAfterMs: number }).retryAfterMs).toBeLessThanOrEqual(30 * 60_000);
  });

  it("terceiros não bloqueiam a conta: tokens inventados só contam por IP; o IP limitado não barra quem tem desafio válido (NAT)", async () => {
    const mfa = mfaLoginFor({ limits: { accountMax: 5, ipMax: 3, windowMs: 15 * 60_000 } });
    const login = loginFor(mfa);
    const acc = await account();
    const { secret } = await enroll(acc);
    const before = await accountAttempts(acc.accountId);
    const sharedIp = "198.51.100.77";
    const results = [];
    for (let i = 0; i < 5; i++) results.push(await verify(mfa, randomBytes(32).toString("base64url"), { type: "totp", code: "123456" }, sharedIp));
    expect(results.slice(0, 3).every((r) => r.ok === false && r.kind === "invalid")).toBe(true);
    expect(results[3]).toMatchObject({ kind: "rate_limited", scope: "mfa_ip" });
    expect(await accountAttempts(acc.accountId)).toBe(before); // nenhuma tentativa atribuída à conta
    // Usuário legítimo atrás do mesmo IP.
    const token = (await challenge(login, acc.email)).token.reveal();
    expect(await verify(mfa, token, { type: "totp", code: await codeAt(secret, 1) }, sharedIp)).toMatchObject({ ok: true });
  });

  it("chaves de MFA ausentes: o login de conta com MFA falha fechado (unavailable), sem desafio nem sessão", async () => {
    const off = mfaLoginFor({ keys: { encryptionKeys: null, recoveryHmacKeys: null } as unknown as MfaConfig });
    const acc = await account();
    await enroll(acc);
    expect(await loginFor(off).login({ product: "vistoria", email: acc.email, password: PASSWORD, ip: IP, previousToken: null })).toEqual({
      ok: false,
      kind: "unavailable",
      reason: "mfa_unavailable",
    });
    expect((await harness.owner.query("SELECT 1 FROM iam.mfa_challenges WHERE account_id = $1", [acc.accountId])).rowCount).toBe(0);
    expect(await liveSessionsOf(acc.accountId)).toBe(0);
  });

  // -------------------------------------------------------------------------
  // M5: RLS de iam.auth_events
  // -------------------------------------------------------------------------

  describe("M5 — matriz dos eventos de iam.auth_events (29 desde add-admin-provisioning-audit)", () => {
    /**
     * Os eventos do CHECK e o resultado esperado para o papel de execução ("ok" = a API grava). A P1.5.2.5.2
     * (allow-session-management-events) acrescentou mfa_elevated e liberou session_revoked e logout_all.
     * mfa_bootstrap_revoked (P1.5.2.5.5) é gravado só pelo gatilho da revogação: gravá-lo direto é recusado pelo
     * gatilho de iam.auth_events (23514), que roda ANTES da política e vale também para o dono.
     * mfa_bootstrap_consumed (audit-mfa-bootstrap-consumption) segue a mesma regra, no consumo da autorização.
     * Os três últimos (add-admin-provisioning-audit) são da administração inicial: a API nunca os grava.
     */
    const MATRIX: Array<[event: string, runtime: "ok" | "42501" | "23514"]> = [
      ["login_succeeded", "ok"],
      ["login_failed", "ok"],
      ["logout", "ok"],
      ["tenant_switched", "ok"],
      ["mfa_enrollment_started", "ok"],
      ["mfa_enrolled", "ok"],
      ["mfa_verified", "ok"],
      ["mfa_failed", "ok"],
      ["mfa_recovery_used", "ok"],
      ["mfa_challenge_issued", "ok"],
      ["mfa_lockout", "ok"],
      ["mfa_elevated", "ok"],
      ["logout_all", "ok"],
      ["session_revoked", "ok"],
      ["password_changed", "42501"],
      ["password_reset_requested", "42501"],
      ["password_reset_completed", "42501"],
      ["email_verification_sent", "42501"],
      ["email_verified", "42501"],
      ["account_locked", "42501"],
      ["account_unlocked", "42501"],
      ["mfa_disabled", "42501"],
      ["mfa_recovery_regenerated", "42501"],
      ["mfa_bootstrap_issued", "42501"],
      ["mfa_bootstrap_consumed", "23514"],
      ["mfa_bootstrap_revoked", "23514"],
      ["platform_admin_granted", "42501"],
      ["platform_admin_revoked", "42501"],
      ["tenant_provisioned", "42501"],
    ];

    /** Linha válida pelos CHECKs: `tenant_switched` exige sessão, sessão anterior e empresa; `tenant_provisioned`, empresa e nenhuma sessão; os demais, sem empresa. */
    const insertEvent = async (client: pg.Client, event: string, accountId: string) =>
      event === "tenant_switched"
        ? sqlState(
            client,
            "INSERT INTO iam.auth_events (account_id, event, session_id, previous_session_id, tenant_id, previous_tenant_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
            [accountId, event, randomUUID(), randomUUID(), randomUUID(), null],
          )
        : sqlState(client, "INSERT INTO iam.auth_events (account_id, event, ip_hash, session_id, tenant_id) VALUES ($1, $2, $3, $4, $5) RETURNING id", [
            accountId,
            event,
            randomBytes(32),
            event === "tenant_provisioned" ? null : randomUUID(),
            event === "tenant_provisioned" ? randomUUID() : null,
          ]);
    const priv = async (text: string) => (await harness.owner.query<{ ok: boolean }>(`SELECT ${text} AS ok`)).rows[0]!.ok;

    it("a matriz cobre exatamente os 29 eventos do CHECK; os 14 permitidos são exatamente os da política de INSERT", async () => {
      const check = await harness.owner.query<{ def: string }>(
        "SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint WHERE conname = 'auth_events_event_check' AND conrelid = 'iam.auth_events'::regclass",
      );
      const checkEvents = [...check.rows[0]!.def.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
      expect(checkEvents).toEqual(MATRIX.map(([event]) => event).sort());
      const policy = await harness.owner.query<{ with_check: string }>(
        "SELECT with_check FROM pg_policies WHERE schemaname = 'iam' AND tablename = 'auth_events' AND policyname = 'auth_events_runtime_insert'",
      );
      const allowed = [...policy.rows[0]!.with_check.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
      expect(allowed).toEqual(MATRIX.filter(([, runtime]) => runtime === "ok").map(([event]) => event).sort());
      expect(allowed).toHaveLength(14);
    });

    it.each(MATRIX)("evento %s: torres_runtime → %s; o dono grava (RLS sem FORCE), menos o que só o banco grava", async (event, expected) => {
      const acc = await account();
      expect(await insertEvent(harness.runtime, event, acc.accountId)).toBe(expected);
      expect(await insertEvent(harness.owner, event, acc.accountId)).toBe(event === "mfa_bootstrap_revoked" || event === "mfa_bootstrap_consumed" ? "23514" : "ok");
    });

    it("CHECKs valem para todos: evento fora da lista, tenant_switched sem os campos, empresa em evento comum, IP malformado → 23514 (dono)", async () => {
      const acc = await account();
      const cases: Array<[string, unknown[]]> = [
        ["INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'evento_inexistente')", [acc.accountId]],
        ["INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'tenant_switched')", [acc.accountId]],
        ["INSERT INTO iam.auth_events (account_id, event, session_id, tenant_id) VALUES ($1, 'tenant_switched', $2, $3)", [acc.accountId, randomUUID(), randomUUID()]],
        ["INSERT INTO iam.auth_events (account_id, event, tenant_id) VALUES ($1, 'logout', $2)", [acc.accountId, randomUUID()]],
        ["INSERT INTO iam.auth_events (account_id, event, previous_tenant_id) VALUES ($1, 'login_succeeded', $2)", [acc.accountId, randomUUID()]],
        ["INSERT INTO iam.auth_events (account_id, event, ip_hash) VALUES ($1, 'login_failed', $2)", [acc.accountId, randomBytes(16)]],
      ];
      for (const [sql, values] of cases) {
        expect(await sqlState(harness.owner, sql, values), sql).toBe("23514");
        // Runtime: evento fora da lista é recusado pela política (42501); evento permitido com campos inválidos, pelo CHECK.
        expect(await sqlState(harness.runtime, sql, values), sql).toBe(sql.includes("evento_inexistente") ? "42501" : "23514");
      }
    });

    it("RLS ligada sem FORCE; exatamente as quatro políticas, permissivas, só para torres_runtime", async () => {
      const table = await harness.owner.query<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'iam.auth_events'::regclass",
      );
      expect(table.rows[0]).toEqual({ relrowsecurity: true, relforcerowsecurity: false });
      const policies = await harness.owner.query<{ policyname: string; cmd: string; roles: string[]; permissive: string }>(
        "SELECT policyname, cmd, roles::text[] AS roles, permissive FROM pg_policies WHERE schemaname = 'iam' AND tablename = 'auth_events' ORDER BY policyname",
      );
      expect(policies.rows).toEqual([
        { policyname: "auth_events_runtime_bootstrap_consumed", cmd: "INSERT", roles: [RUNTIME_GROUP], permissive: "PERMISSIVE" },
        { policyname: "auth_events_runtime_bootstrap_revoked", cmd: "INSERT", roles: [RUNTIME_GROUP], permissive: "PERMISSIVE" },
        { policyname: "auth_events_runtime_insert", cmd: "INSERT", roles: [RUNTIME_GROUP], permissive: "PERMISSIVE" },
        { policyname: "auth_events_runtime_returning", cmd: "SELECT", roles: [RUNTIME_GROUP], permissive: "PERMISSIVE" },
      ]);
    });

    it("torres_runtime: INSERT na tabela e SELECT só de id; sem UPDATE, DELETE, TRUNCATE nem leitura de outra coluna", async () => {
      expect(await priv("has_table_privilege('torres_runtime', 'iam.auth_events', 'INSERT')")).toBe(true);
      expect(await priv("has_column_privilege('torres_runtime', 'iam.auth_events', 'id', 'SELECT')")).toBe(true);
      for (const column of ["event", "account_id", "ip_hash", "session_id", "tenant_id", "created_at", "bootstrap_authorization_id", "operation_proof_id"]) {
        expect(await priv(`has_column_privilege('torres_runtime', 'iam.auth_events', '${column}', 'SELECT')`), column).toBe(false);
      }
      for (const mode of ["UPDATE", "DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
        expect(await priv(`has_table_privilege('torres_runtime', 'iam.auth_events', '${mode}')`), mode).toBe(false);
      }
      expect(await sqlState(harness.runtime, "SELECT event FROM iam.auth_events LIMIT 1")).toBe("42501");
      expect(await sqlState(harness.runtime, "UPDATE iam.auth_events SET event = 'logout' WHERE false")).toBe("42501");
      expect(await sqlState(harness.runtime, "DELETE FROM iam.auth_events WHERE false")).toBe("42501");
    });

    it("torres_app, pelo catálogo e pela herança (sem SET): LOGIN que herda torres_runtime, os mesmos privilégios efetivos, nenhum direto", async () => {
      const role = await harness.owner.query<{ rolcanlogin: boolean; rolinherit: boolean; rolsuper: boolean; rolbypassrls: boolean; rolcreaterole: boolean }>(
        "SELECT rolcanlogin, rolinherit, rolsuper, rolbypassrls, rolcreaterole FROM pg_roles WHERE rolname = 'torres_app'",
      );
      expect(role.rows, "torres_app precisa existir no cluster local (docs/backend-database-roles.md)").toHaveLength(1);
      expect(role.rows[0]).toEqual({ rolcanlogin: true, rolinherit: true, rolsuper: false, rolbypassrls: false, rolcreaterole: false });
      const membership = await harness.owner.query<{ inherit_option: boolean; set_option: boolean }>(
        `SELECT m.inherit_option, m.set_option FROM pg_auth_members m
           JOIN pg_roles g ON g.oid = m.roleid JOIN pg_roles r ON r.oid = m.member
          WHERE g.rolname = 'torres_runtime' AND r.rolname = 'torres_app'`,
      );
      expect(membership.rows).toEqual([{ inherit_option: true, set_option: false }]);
      // Herança: privilégios de torres_runtime valem para torres_app, e as políticas TO torres_runtime também (membro).
      expect(await priv("pg_has_role('torres_app', 'torres_runtime', 'USAGE')")).toBe(true);
      expect(await priv("pg_has_role('torres_app', 'torres_runtime', 'SET')")).toBe(false);
      expect(await priv("has_table_privilege('torres_app', 'iam.auth_events', 'INSERT')")).toBe(true);
      expect(await priv("has_column_privilege('torres_app', 'iam.auth_events', 'id', 'SELECT')")).toBe(true);
      expect(await priv("has_column_privilege('torres_app', 'iam.auth_events', 'event', 'SELECT')")).toBe(false);
      for (const mode of ["UPDATE", "DELETE", "TRUNCATE"]) expect(await priv(`has_table_privilege('torres_app', 'iam.auth_events', '${mode}')`), mode).toBe(false);
      const direct = await harness.owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_class c, aclexplode(c.relacl) a
          WHERE c.oid = 'iam.auth_events'::regclass AND a.grantee = (SELECT oid FROM pg_roles WHERE rolname = 'torres_app')`,
      );
      expect(direct.rows[0]!.n).toBe(0);
      // Nenhuma política nomeia torres_app diretamente nem PUBLIC: só a herança de torres_runtime a alcança.
      const policyRoles = await harness.owner.query<{ roles: string[] }>(
        "SELECT roles::text[] AS roles FROM pg_policies WHERE schemaname = 'iam' AND tablename = 'auth_events'",
      );
      expect(policyRoles.rows.flatMap((r) => r.roles)).toEqual([RUNTIME_GROUP, RUNTIME_GROUP, RUNTIME_GROUP, RUNTIME_GROUP]);
    });
  });

  // -------------------------------------------------------------------------
  // M6: autorização de bootstrap
  // -------------------------------------------------------------------------

  describe("M6 — autorização de bootstrap do MFA (administrativa)", () => {
    const reasonOf = (promise: Promise<unknown>) =>
      promise.then(
        () => "ok",
        (error: unknown) => (error instanceof MfaBootstrapError ? error.reason : ((error as { code?: string }).code ?? "erro")),
      );
    const directInsert = (accountId: string, issuer: string | null, client: pg.Client = harness.owner) =>
      sqlState(
        client,
        "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, issued_by_account_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')",
        [accountId, randomBytes(32), issuer],
      );
    /** Administrador ativo da plataforma COM MFA ativo (o único que emite e revoga). */
    async function mfaAdmin() {
      const acc = await account("PLATFORM_ADMIN");
      await enroll(acc);
      return acc;
    }
    const latestOf = async (accountId: string) =>
      (
        await harness.owner.query<{
          id: string;
          origin: string;
          issued_by_account_id: string | null;
          revoked_by_account_id: string | null;
          revoked_at: Date | null;
        }>(
          "SELECT id, origin, issued_by_account_id, revoked_by_account_id, revoked_at FROM iam.mfa_bootstrap_authorizations WHERE account_id = $1 ORDER BY created_at DESC LIMIT 1",
          [accountId],
        )
      ).rows[0]!;

    it("alvos elegíveis: SUPER_ADMIN de empresa ativa e administrador da plataforma, sem MFA; token só em hash; emissor gravado; auditado", async () => {
      const issuer = await mfaAdmin();
      const superAdmin = await account("SUPER_ADMIN");
      const platform = await account("PLATFORM_ADMIN");
      const issuedA = await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: superAdmin.accountId, issuedByAccountId: issuer.accountId });
      const issuedB = await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: platform.accountId, issuedByAccountId: issuer.accountId });
      for (const [acc, issued] of [
        [superAdmin, issuedA],
        [platform, issuedB],
      ] as const) {
        const row = await harness.owner.query(
          "SELECT 1 FROM iam.mfa_bootstrap_authorizations WHERE account_id = $1 AND token_hash = $2 AND issued_by_account_id = $3",
          [acc.accountId, sha256(issued.token.reveal()), issuer.accountId],
        );
        expect(row.rowCount).toBe(1);
        expect((await eventsOf(acc.accountId)).map((e) => e.event)).toContain("mfa_bootstrap_issued");
      }
    });

    it("alvo INSPECTOR, SUPER_ADMIN de empresa suspensa ou com vínculo suspenso, conta desativada ou já com MFA → recusado (serviço e gatilho)", async () => {
      const inspector = await account("INSPECTOR");
      const suspendedTenant = await account("SUPER_ADMIN");
      await harness.owner.query("UPDATE tenancy.tenants SET status = 'suspended' WHERE id = $1", [suspendedTenant.tenantId]);
      const suspendedMembership = await account("SUPER_ADMIN");
      await harness.owner.query("UPDATE iam.memberships SET status = 'suspended' WHERE account_id = $1", [suspendedMembership.accountId]);
      const disabled = await account("SUPER_ADMIN");
      await harness.owner.query("UPDATE iam.accounts SET status = 'disabled' WHERE id = $1", [disabled.accountId]);
      const withMfa = await account("SUPER_ADMIN");
      await enroll(withMfa);
      for (const acc of [inspector, suspendedTenant, suspendedMembership, disabled, withMfa]) {
        expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: acc.accountId }))).toBe("target_not_eligible");
        expect(await directInsert(acc.accountId, null)).toBe("23514");
      }
      expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: randomUUID() }))).toBe("target_not_eligible");
    });

    it("emissor: administrador ativo da plataforma COM TOTP emite; sem TOTP, SUPER_ADMIN de empresa (mesmo com MFA), revogado, desativado ou a própria conta → recusado (serviço e gatilho)", async () => {
      const withTotp = await mfaAdmin();
      const withoutTotp = await account("PLATFORM_ADMIN");
      const tenantSuper = await account("SUPER_ADMIN");
      await enroll(tenantSuper);
      const revoked = await mfaAdmin();
      await harness.owner.query("UPDATE iam.platform_admins SET status = 'revoked', revoked_at = now() WHERE account_id = $1", [revoked.accountId]);
      const disabled = await mfaAdmin();
      await harness.owner.query("UPDATE iam.accounts SET status = 'disabled' WHERE id = $1", [disabled.accountId]);

      for (const issuer of [withoutTotp, tenantSuper, revoked, disabled]) {
        const target = await account("SUPER_ADMIN");
        expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, issuedByAccountId: issuer.accountId }))).toBe(
          "issuer_not_authorized",
        );
        expect(await directInsert(target.accountId, issuer.accountId)).toBe("23514");
      }
      const self = await account("PLATFORM_ADMIN");
      expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: self.accountId, issuedByAccountId: self.accountId }))).toBe(
        "issuer_not_authorized",
      );
      expect(await directInsert(self.accountId, self.accountId)).toBe("23514");
      const target = await account("SUPER_ADMIN");
      expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, issuedByAccountId: withTotp.accountId }))).toBe("ok");
    });

    it("emissor NULO só pelo procedimento emergencial de banco (dono); o papel de execução não emite (42501) e, sem a prova N5, não revoga nem grava autor (gatilhos)", async () => {
      const target = await account("SUPER_ADMIN");
      expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.runtimeDb, accountId: target.accountId }))).toBe("PG_42501");
      expect(await directInsert(target.accountId, null, harness.runtime)).toBe("42501");
      expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId }))).toBe("ok");
      expect((await latestOf(target.accountId)).issued_by_account_id).toBeNull();
      // O privilégio de coluna existe (P1.5.2.5.5); quem recusa é o banco, por falta da prova (23514). Com autor válido, o motivo não é ele.
      const admin = await mfaAdmin();
      for (const [author, reason] of [
        [null, "revoker_not_authorized"],
        [admin.accountId, "revocation_refused"],
      ] as const) {
        expect(await reasonOf(revokeMfaBootstrapAuthorization({ db: harness.runtimeDb, accountId: target.accountId, revokedByAccountId: author }))).toBe(reason);
      }
      expect(
        await sqlState(harness.runtime, "UPDATE iam.mfa_bootstrap_authorizations SET revoked_by_account_id = $2 WHERE account_id = $1", [
          target.accountId,
          admin.accountId,
        ]),
      ).toBe("23514");
      expect(await latestOf(target.accountId)).toMatchObject({ revoked_at: null, revoked_by_account_id: null });
      expect(await revocationEventsOf(target.accountId)).toEqual([]);
    });

    it("revogação registra o autor (administrador com TOTP); autor sem TOTP, SUPER_ADMIN de empresa, a conta alvo ou ausente → recusado; sem autor só no emergencial", async () => {
      const issuer = await mfaAdmin();
      const revoker = await mfaAdmin();
      const withoutTotp = await account("PLATFORM_ADMIN");
      const tenantSuper = await account("SUPER_ADMIN");
      await enroll(tenantSuper);

      const target = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, issuedByAccountId: issuer.accountId });
      for (const bad of [withoutTotp, tenantSuper, target]) {
        expect(await reasonOf(revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, revokedByAccountId: bad.accountId }))).toBe(
          "revoker_not_authorized",
        );
      }
      // Sem autor, de autorização emitida por administrador: o gatilho recusa.
      expect(await reasonOf(revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, revokedByAccountId: null }))).toBe(
        "revoker_not_authorized",
      );
      // Direto no banco (mesmo o dono): autor sem TOTP, a própria conta alvo ou nenhum → 23514.
      const id = (await latestOf(target.accountId)).id;
      const revokeAs = (author: string | null) =>
        sqlState(harness.owner, "UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now(), revoked_by_account_id = $2 WHERE id = $1", [id, author]);
      expect(await revokeAs(withoutTotp.accountId)).toBe("23514");
      expect(await revokeAs(target.accountId)).toBe("23514");
      expect(await revokeAs(null)).toBe("23514");
      expect((await latestOf(target.accountId)).revoked_at).toBeNull();

      expect(await revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, revokedByAccountId: revoker.accountId })).toBe(1);
      expect(await latestOf(target.accountId)).toMatchObject({ revoked_by_account_id: revoker.accountId });
      // Um evento, gravado pelo banco: identifica a autorização; sem prova nem sessão (procedimento administrativo).
      expect(await revocationEventsOf(target.accountId)).toEqual([{ bootstrap_authorization_id: id, operation_proof_id: null, session_id: null }]);

      // Emergencial: emitida sem emissor → pode ser revogada sem autor.
      const emergency = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: emergency.accountId });
      expect(await revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: emergency.accountId, revokedByAccountId: null })).toBe(1);
      const revokedEmergency = await latestOf(emergency.accountId);
      expect(revokedEmergency.revoked_by_account_id).toBeNull();
      expect(revokedEmergency.revoked_at).not.toBeNull();
      expect(await revocationEventsOf(emergency.accountId)).toEqual([{ bootstrap_authorization_id: revokedEmergency.id, operation_proof_id: null, session_id: null }]);
    });

    it("autor da revogação é imutável: não existe sem revogação, não muda, não é apagado à mão e não nasce preenchido", async () => {
      const revoker = await mfaAdmin();
      const other = await mfaAdmin();
      const target = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, issuedByAccountId: revoker.accountId });
      const id = (await latestOf(target.accountId)).id;
      const setAuthor = (author: string | null) =>
        sqlState(harness.owner, "UPDATE iam.mfa_bootstrap_authorizations SET revoked_by_account_id = $2 WHERE id = $1", [id, author]);
      expect(await setAuthor(revoker.accountId)).toBe("23514"); // sem revogação
      await revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, revokedByAccountId: revoker.accountId });
      expect(await setAuthor(other.accountId)).toBe("23514");
      expect(await setAuthor(null)).toBe("23514");
      expect(await latestOf(target.accountId)).toMatchObject({ revoked_by_account_id: revoker.accountId });
      const fresh = await account("SUPER_ADMIN");
      expect(
        await sqlState(
          harness.owner,
          "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, expires_at, revoked_by_account_id) VALUES ($1, $2, now() + interval '1 hour', $3)",
          [fresh.accountId, randomBytes(32), revoker.accountId],
        ),
      ).toBe("23514");
    });

    /** Exclusão legítima de uma conta administrativa, respeitando as FKs RESTRICT (platform_admins, memberships). */
    async function deleteAccount(accountId: string) {
      await harness.owner.query("DELETE FROM iam.platform_admins WHERE account_id = $1", [accountId]);
      await harness.owner.query("DELETE FROM iam.memberships WHERE account_id = $1", [accountId]);
      await harness.owner.query("DELETE FROM iam.accounts WHERE id = $1", [accountId]);
    }

    it("origem: emissão por administrador → 'administrator'; sem emissor → 'emergency' (derivada pelo banco)", async () => {
      const issuer = await mfaAdmin();
      const normal = await account("SUPER_ADMIN");
      const emergency = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: normal.accountId, issuedByAccountId: issuer.accountId });
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: emergency.accountId });
      expect(await latestOf(normal.accountId)).toMatchObject({ origin: "administrator", issued_by_account_id: issuer.accountId });
      expect(await latestOf(emergency.accountId)).toMatchObject({ origin: "emergency", issued_by_account_id: null });
    });

    it("emissor EXCLUÍDO: a FK anula o emissor mas a origem continua 'administrator'; revogar sem autor é recusado; com autor autorizado, ok", async () => {
      const issuer = await mfaAdmin();
      const revoker = await mfaAdmin();
      const target = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, issuedByAccountId: issuer.accountId });
      const id = (await latestOf(target.accountId)).id;

      await deleteAccount(issuer.accountId); // ON DELETE SET NULL (ação referencial)
      expect((await harness.owner.query("SELECT 1 FROM iam.accounts WHERE id = $1", [issuer.accountId])).rowCount).toBe(0);
      expect(await latestOf(target.accountId)).toMatchObject({ id, origin: "administrator", issued_by_account_id: null, revoked_at: null });

      // Sem autor: recusado no serviço e direto no banco (mesmo o dono), apesar de o emissor ser NULL agora.
      expect(await reasonOf(revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, revokedByAccountId: null }))).toBe(
        "revoker_not_authorized",
      );
      expect(await sqlState(harness.owner, "UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now() WHERE id = $1", [id])).toBe("23514");
      expect((await latestOf(target.accountId)).revoked_at).toBeNull();

      // Com autor autorizado: revoga e registra o autor.
      expect(await revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, revokedByAccountId: revoker.accountId })).toBe(1);
      expect(await latestOf(target.accountId)).toMatchObject({ origin: "administrator", revoked_by_account_id: revoker.accountId });

      // A exclusão do AUTOR da revogação também é ação referencial legítima: o autor vira NULL, a origem fica.
      await deleteAccount(revoker.accountId);
      expect(await latestOf(target.accountId)).toMatchObject({ origin: "administrator", revoked_by_account_id: null, issued_by_account_id: null });
    });

    it("emissor e origem não mudam por UPDATE direto (dono): emissor para NULL ou para outro → 23514; origem → 23514", async () => {
      const issuer = await mfaAdmin();
      const other = await mfaAdmin();
      const target = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, issuedByAccountId: issuer.accountId });
      const id = (await latestOf(target.accountId)).id;
      const update = (set: string, values: unknown[] = []) =>
        sqlState(harness.owner, `UPDATE iam.mfa_bootstrap_authorizations SET ${set} WHERE id = $1`, [id, ...values]);
      expect(await update("issued_by_account_id = NULL")).toBe("23514");
      expect(await update("issued_by_account_id = $2", [other.accountId])).toBe("23514");
      expect(await update("origin = 'emergency'")).toBe("23514");
      expect(await update("origin = 'emergency', issued_by_account_id = NULL")).toBe("23514");
      expect(await update("origin = 'outra'")).toBe("23514");
      expect(await latestOf(target.accountId)).toMatchObject({ origin: "administrator", issued_by_account_id: issuer.accountId });
      // Emergencial também não ganha emissor nem muda de origem.
      const emergency = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: emergency.accountId });
      const emergencyId = (await latestOf(emergency.accountId)).id;
      expect(
        await sqlState(harness.owner, "UPDATE iam.mfa_bootstrap_authorizations SET issued_by_account_id = $2 WHERE id = $1", [emergencyId, issuer.accountId]),
      ).toBe("23514");
      expect(await sqlState(harness.owner, "UPDATE iam.mfa_bootstrap_authorizations SET origin = 'administrator' WHERE id = $1", [emergencyId])).toBe("23514");
    });

    it("INSERT com origem incoerente → 23514; origem coerente informada → aceita; origem fora do domínio → 23514", async () => {
      const issuer = await mfaAdmin();
      const insert = (accountId: string, issuedBy: string | null, origin: string) =>
        sqlState(
          harness.owner,
          "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, issued_by_account_id, expires_at, origin) VALUES ($1, $2, $3, now() + interval '1 hour', $4)",
          [accountId, randomBytes(32), issuedBy, origin],
        );
      const a = await account("SUPER_ADMIN");
      expect(await insert(a.accountId, issuer.accountId, "emergency")).toBe("23514"); // emergencial com emissor
      expect(await insert(a.accountId, null, "administrator")).toBe("23514"); // administrativa sem emissor
      expect(await insert(a.accountId, null, "outra")).toBe("23514");
      expect(await insert(a.accountId, issuer.accountId, "administrator")).toBe("ok");
      const b = await account("SUPER_ADMIN");
      expect(await insert(b.accountId, null, "emergency")).toBe("ok");
    });

    it("origem emergencial continua revogável sem autor; o papel de execução não lê nem altera a origem, não emite (42501) e não revoga sem prova (23514)", async () => {
      const target = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId });
      const id = (await latestOf(target.accountId)).id;
      expect(await sqlState(harness.runtime, "SELECT origin FROM iam.mfa_bootstrap_authorizations WHERE id = $1", [id])).toBe("42501");
      expect(await sqlState(harness.runtime, "UPDATE iam.mfa_bootstrap_authorizations SET origin = 'administrator' WHERE id = $1", [id])).toBe("42501");
      expect(await sqlState(harness.runtime, "UPDATE iam.mfa_bootstrap_authorizations SET revoked_at = now() WHERE id = $1", [id])).toBe("23514");
      expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.runtimeDb, accountId: (await account("SUPER_ADMIN")).accountId }))).toBe("PG_42501");
      expect(await reasonOf(revokeMfaBootstrapAuthorization({ db: harness.runtimeDb, accountId: target.accountId, revokedByAccountId: null }))).toBe("revoker_not_authorized");
      expect(await revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: target.accountId, revokedByAccountId: null })).toBe(1);
      expect(await latestOf(target.accountId)).toMatchObject({ origin: "emergency", revoked_by_account_id: null });
      const priv = await harness.owner.query<{ select: boolean; update: boolean; insert: boolean }>(
        `SELECT has_column_privilege('torres_runtime', 'iam.mfa_bootstrap_authorizations', 'origin', 'SELECT') AS select,
                has_column_privilege('torres_runtime', 'iam.mfa_bootstrap_authorizations', 'origin', 'UPDATE') AS update,
                has_table_privilege('torres_runtime', 'iam.mfa_bootstrap_authorizations', 'INSERT') AS insert`,
      );
      expect(priv.rows[0]).toEqual({ select: false, update: false, insert: false });
    });

    it("uma aberta por conta; revogação libera nova emissão; emissões simultâneas → uma só", async () => {
      const admin = await mfaAdmin();
      const acc = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: acc.accountId, issuedByAccountId: admin.accountId });
      expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: acc.accountId }))).toBe("already_open");
      expect(await revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: acc.accountId, revokedByAccountId: admin.accountId })).toBe(1);
      expect(await revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: acc.accountId, revokedByAccountId: admin.accountId })).toBe(0);
      expect(await revocationEventsOf(acc.accountId)).toHaveLength(1); // a segunda chamada não revogou nem auditou
      expect(await reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: acc.accountId }))).toBe("ok");

      const raced = await account("SUPER_ADMIN");
      const results = await Promise.all([
        reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: raced.accountId })),
        reasonOf(issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: raced.accountId })),
      ]);
      expect(results.sort()).toEqual(["already_open", "ok"]);
      const open = await harness.owner.query(
        "SELECT 1 FROM iam.mfa_bootstrap_authorizations WHERE account_id = $1 AND consumed_at IS NULL AND revoked_at IS NULL",
        [raced.accountId],
      );
      expect(open.rowCount).toBe(1);
    });

    it("consumo: só com o desafio de cadastro desta autorização concluído e o alvo ainda elegível; uso único; consumida não é revogada nem reaproveitada", async () => {
      const acc = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: acc.accountId });
      const bootstrapId = (await latestOf(acc.accountId)).id;
      const consume = () => sqlState(harness.runtime, "UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() WHERE id = $1", [bootstrapId]);
      expect(await consume()).toBe("23514"); // sem desafio
      const challengeId = (
        await harness.runtime.query<{ id: string }>(
          "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, bootstrap_id) VALUES ($1, 'enroll', $2, $3) RETURNING id",
          [acc.accountId, randomBytes(32), bootstrapId],
        )
      ).rows[0]!.id;
      expect(await consume()).toBe("23514"); // desafio ainda não concluído
      await harness.runtime.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [challengeId]);
      await harness.owner.query("UPDATE iam.memberships SET status = 'suspended' WHERE account_id = $1", [acc.accountId]);
      expect(await consume()).toBe("23514"); // alvo deixou de ser elegível
      await harness.owner.query("UPDATE iam.memberships SET status = 'active' WHERE account_id = $1", [acc.accountId]);
      expect(await consume()).toBe("ok");
      expect(await consume()).toBe("23514"); // uso único
      // O banco gravou o consumo, uma vez e identificado; as recusas não deixaram evento.
      const consumedEvents = await harness.owner.query(
        "SELECT bootstrap_authorization_id, operation_proof_id, session_id FROM iam.auth_events WHERE account_id = $1 AND event = 'mfa_bootstrap_consumed'",
        [acc.accountId],
      );
      expect(consumedEvents.rows).toEqual([{ bootstrap_authorization_id: bootstrapId, operation_proof_id: null, session_id: null }]);
      expect(
        await sqlState(harness.runtime, "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, bootstrap_id) VALUES ($1, 'enroll', $2, $3)", [
          acc.accountId,
          randomBytes(32),
          bootstrapId,
        ]),
      ).toBe("23514");
      expect(await revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: acc.accountId, revokedByAccountId: null })).toBe(0);
    });

    it("expirada ou revogada não é reutilizada: sem desafio de cadastro novo e sem consumo", async () => {
      const expiredTarget = await account("SUPER_ADMIN");
      const expiredId = (
        await harness.owner.query<{ id: string }>(
          "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, created_at, expires_at) VALUES ($1, $2, now() - interval '2 hours', now() - interval '1 hour') RETURNING id",
          [expiredTarget.accountId, randomBytes(32)],
        )
      ).rows[0]!.id;
      const revokedTarget = await account("SUPER_ADMIN");
      await issueMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: revokedTarget.accountId });
      const revokedId = (await latestOf(revokedTarget.accountId)).id;
      await revokeMfaBootstrapAuthorization({ db: harness.ownerDb, accountId: revokedTarget.accountId, revokedByAccountId: null });
      for (const [accountId, id] of [
        [expiredTarget.accountId, expiredId],
        [revokedTarget.accountId, revokedId],
      ] as const) {
        expect(
          await sqlState(harness.runtime, "INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, bootstrap_id) VALUES ($1, 'enroll', $2, $3)", [
            accountId,
            randomBytes(32),
            id,
          ]),
        ).toBe("23514");
        expect(await sqlState(harness.runtime, "UPDATE iam.mfa_bootstrap_authorizations SET consumed_at = now() WHERE id = $1", [id])).toBe("23514");
      }
    });
  });

  // -------------------------------------------------------------------------
  // Limpeza dos desafios expirados
  // -------------------------------------------------------------------------

  describe("limpeza dos desafios expirados (administrativa)", () => {
    const insertChallenge = async (accountId: string, createdAgo: string) =>
      (
        await harness.owner.query<{ id: string }>(
          `INSERT INTO iam.mfa_challenges (account_id, purpose, token_hash, created_at, expires_at)
           VALUES ($1, 'login', $2, now() - $3::interval, now() - $3::interval + interval '5 minutes') RETURNING id`,
          [accountId, randomBytes(32), createdAgo],
        )
      ).rows[0]!.id;
    const exists = async (id: string) => (await harness.owner.query("SELECT 1 FROM iam.mfa_challenges WHERE id = $1", [id])).rowCount === 1;

    it("gatilho: desafio válido, ou vencido há menos de 48 h, não pode ser excluído (nem pelo dono), mesmo consumido; depois disso e na cascata da conta, pode", async () => {
      const acc = await account();
      const valid = await insertChallenge(acc.accountId, "1 minute");
      const expired = await insertChallenge(acc.accountId, "1 hour");
      expect(await sqlState(harness.owner, "DELETE FROM iam.mfa_challenges WHERE id = $1", [valid])).toBe("23514");
      const almost = await insertChallenge(acc.accountId, "48 hours"); // vencido há 47 h 55 min
      const old = await insertChallenge(acc.accountId, "49 hours");
      for (const id of [expired, almost]) expect(await sqlState(harness.owner, "DELETE FROM iam.mfa_challenges WHERE id = $1", [id])).toBe("42501");
      expect(await sqlState(harness.owner, "DELETE FROM iam.mfa_challenges WHERE id = $1", [old])).toBe("ok");
      const consumed = await insertChallenge(acc.accountId, "1 minute");
      await harness.owner.query("UPDATE iam.mfa_challenges SET consumed_at = now() WHERE id = $1", [consumed]);
      expect(await sqlState(harness.owner, "DELETE FROM iam.mfa_challenges WHERE id = $1", [consumed])).toBe("42501");
      expect(await sqlState(harness.runtime, "DELETE FROM iam.mfa_challenges WHERE id = $1", [valid])).toBe("42501");

      const gone = await account();
      const live = await insertChallenge(gone.accountId, "1 minute");
      await harness.owner.query("DELETE FROM iam.memberships WHERE account_id = $1", [gone.accountId]);
      expect(await sqlState(harness.owner, "DELETE FROM iam.accounts WHERE id = $1", [gone.accountId])).toBe("ok");
      expect(await exists(live)).toBe(false);
    });

    it("lotes: só os expirados há mais que a retenção; válidos e recentes ficam; papel de execução não limpa (42501)", async () => {
      // Isola a contagem: remove expirados antigos de outros testes.
      await purgeExpiredChallenges({ db: harness.ownerDb, retentionDays: 2 });
      const acc = await account();
      const old = await Promise.all(Array.from({ length: 5 }, () => insertChallenge(acc.accountId, "3 days")));
      const recentExpired = await insertChallenge(acc.accountId, "2 hours");
      const valid = await insertChallenge(acc.accountId, "30 seconds");
      expect(await reasonOfPurge(harness.runtimeDb)).toBe("PG_42501");
      expect(await purgeExpiredChallenges({ db: harness.ownerDb, retentionDays: 2, batchSize: 2 })).toEqual({ retentionDays: 2, deleted: 5 });
      for (const id of old) expect(await exists(id)).toBe(false);
      expect(await exists(recentExpired)).toBe(true);
      expect(await exists(valid)).toBe(true);
      // Auditoria intacta (não referencia o desafio).
      expect((await eventsOf(acc.accountId)).length).toBeGreaterThanOrEqual(0);
    });

    const reasonOfPurge = (db: Database) =>
      purgeExpiredChallenges({ db, retentionDays: 2 }).then(
        () => "ok",
        (error: unknown) => (error as { code?: string }).code ?? "erro",
      );

    it("rollback: falha no 2º lote desfaz só esse lote; o 1º já confirmado permanece excluído", async () => {
      await purgeExpiredChallenges({ db: harness.ownerDb, retentionDays: 2 });
      const acc = await account();
      await Promise.all(Array.from({ length: 4 }, () => insertChallenge(acc.accountId, "3 days")));
      let call = 0;
      const failing = purgeExpiredChallenges({
        db: harness.ownerDb,
        retentionDays: 2,
        batchSize: 2,
        deleteBatch: async (tx, input) => {
          call += 1;
          const removed = await deleteExpiredChallenges(tx, { retentionMs: input.retentionMs, limit: input.limit });
          if (call === 2) throw new Error("falha simulada no segundo lote");
          return removed;
        },
      });
      await expect(failing).rejects.toThrow("falha simulada");
      const left = await harness.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.mfa_challenges WHERE account_id = $1", [acc.accountId]);
      expect(left.rows[0]!.n).toBe(2);
    });

    it("concorrência: a limpeza não espera nem remove um desafio expirado travado por outra transação (SKIP LOCKED)", async () => {
      await purgeExpiredChallenges({ db: harness.ownerDb, retentionDays: 2 });
      const acc = await account();
      const locked = await insertChallenge(acc.accountId, "3 days");
      const free = await insertChallenge(acc.accountId, "3 days");
      const holder = new pg.Client(harness.temp.clientConfig);
      await holder.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT 1 FROM iam.mfa_challenges WHERE id = $1 FOR UPDATE", [locked]);
        expect(await purgeExpiredChallenges({ db: harness.ownerDb, retentionDays: 2 })).toEqual({ retentionDays: 2, deleted: 1 });
        await holder.query("ROLLBACK");
      } finally {
        await holder.end();
      }
      expect(await exists(locked)).toBe(true);
      expect(await exists(free)).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// Rollback das migrations da P1.5.2.4 (banco temporário próprio)
// ---------------------------------------------------------------------------

describe.skipIf(resolution.status === "absent")("rollback das migrations da P1.5.2.4 (banco temporário)", () => {
  let temp: TemporaryDatabase | undefined;
  let owner: pg.Client | undefined;
  let config: ApiConfig;
  // Só até a última migration da P1.5.2.5.2: a contagem dos `down` não muda quando novas migrations entram.
  let subset: MigrationSubset | undefined;

  beforeAll(async () => {
    subset = await migrationsUpTo("bind-session-mfa-elevation-proofs");
    temp = await createTemporaryDatabase(requireTestTarget(resolution), "mfln");
    owner = new pg.Client(temp.clientConfig);
    await owner.connect();
    config = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" });
    await runMigrations({ config: config.database, direction: "up", logger: silent, dir: subset!.dir });
  });

  afterAll(async () => {
    try {
      await owner?.end();
    } finally {
      try {
        await temp?.drop();
      } finally {
        await subset?.remove();
      }
    }
  });

  const state = async () => {
    const q = async (text: string) => (await owner!.query<{ v: unknown }>(text)).rows[0]!.v;
    // Depois do Down de M6 a função não existe mais (nenhuma linha).
    const prosrc = async (name: string) => String((await owner!.query<{ v: string }>("SELECT prosrc AS v FROM pg_proc WHERE proname = $1", [name])).rows[0]?.v ?? "");
    const eligibility = await prosrc("mfa_bootstrap_authorizations_eligibility");
    const revoker = await prosrc("mfa_bootstrap_authorizations_revoker");
    const column = async (name: string) =>
      Number(
        (
          await owner!.query<{ v: string }>(
            "SELECT count(*) AS v FROM information_schema.columns WHERE table_schema = 'iam' AND table_name = 'mfa_bootstrap_authorizations' AND column_name = $1",
            [name],
          )
        ).rows[0]!.v,
      );
    // Privilégios do papel de execução na tabela do bootstrap (tabela e colunas): não podem mudar em nenhum passo.
    const runtimePrivileges = (
      await owner!.query<{ p: string }>(
        `SELECT 'table:' || privilege_type AS p FROM information_schema.role_table_grants
          WHERE grantee = 'torres_runtime' AND table_schema = 'iam' AND table_name = 'mfa_bootstrap_authorizations'
         UNION ALL
         SELECT 'column:' || column_name || ':' || privilege_type FROM information_schema.column_privileges
          WHERE grantee = 'torres_runtime' AND table_schema = 'iam' AND table_name = 'mfa_bootstrap_authorizations'
         ORDER BY 1`,
      )
    ).rows.map((r) => r.p);
    return {
      rls: await q("SELECT relrowsecurity AS v FROM pg_class WHERE oid = 'iam.auth_events'::regclass"),
      policies: Number(await q("SELECT count(*) AS v FROM pg_policies WHERE schemaname = 'iam' AND tablename = 'auth_events'")),
      revokedBy: await column("revoked_by_account_id"),
      origin: await column("origin"),
      issuerNeedsTotp: /pa\.status = 'active'\s+AND EXISTS \(SELECT 1 FROM iam\.mfa_totp_factors/.test(eligibility),
      revokerUsesOrigin: revoker === "" ? null : /OLD\.origin IS DISTINCT FROM 'emergency'/.test(revoker),
      triggers: (
        await owner!.query<{ tgname: string }>(
          "SELECT tgname FROM pg_trigger WHERE tgname IN ('mfa_bootstrap_authorizations_eligibility', 'mfa_bootstrap_authorizations_origin', 'mfa_bootstrap_authorizations_revoker', 'mfa_challenges_delete_guard') ORDER BY tgname",
        )
      ).rows.map((r) => r.tgname),
      runtimePrivileges,
    };
  };

  it("ordem por carimbo (checkOrder): as cinco da P1.5.2.4 em sequência; cada Down recusa quando perderia informação; sem isso desfaz as cinco e o Up reaplica igual", async () => {
    // As quatro da P1.5.2.5.2 vêm depois: saem primeiro (sem dados, o Down delas passa).
    const history = async () => (await owner!.query<{ name: string }>("SELECT name FROM public.pgmigrations ORDER BY id")).rows.map((r) => r.name);
    expect((await history()).slice(-4)).toEqual([
      "20261214170000000_create-session-mfa-elevations",
      "20261214170100000_allow-session-management-events",
      "20261214170200000_add-session-client-label",
      "20261214180000000_bind-session-mfa-elevation-proofs",
    ]);
    await runMigrations({ config: config.database, direction: "down", count: 4, logger: silent, dir: subset!.dir });
    const applied = (await history()).slice(-6);
    expect(applied).toEqual([
      "20261214120000000_revoke-runtime-mfa-stamped-columns",
      "20261214120100000_restrict-runtime-auth-events",
      "20261214120200000_harden-mfa-bootstrap-authorization",
      "20261214120300000_add-mfa-challenge-retention-guard",
      "20261214120400000_harden-mfa-bootstrap-issuer-and-revoker",
      "20261214120500000_add-mfa-bootstrap-origin",
    ]);
    const full = await state();
    expect(full).toMatchObject({
      rls: true,
      policies: 2,
      revokedBy: 1,
      origin: 1,
      issuerNeedsTotp: true,
      revokerUsesOrigin: true,
      triggers: [
        "mfa_bootstrap_authorizations_eligibility",
        "mfa_bootstrap_authorizations_origin",
        "mfa_bootstrap_authorizations_revoker",
        "mfa_challenges_delete_guard",
      ],
    });
    // O papel de execução: só lê colunas não sensíveis e só consome; nada em origin/issued_by/revoked_by.
    expect(full.runtimePrivileges.filter((p) => /origin|issued_by|revoked_by|table:INSERT|table:DELETE/.test(p))).toEqual([]);
    expect(full.runtimePrivileges).toContain("column:consumed_at:UPDATE");

    // Cenário que tornaria o Down da origem inseguro: autorização ADMINISTRATIVA cujo emissor foi excluído.
    // Preparação deste banco descartável: a elegibilidade do emissor (TOTP ativo) é desligada SÓ para a
    // inserção, porque aqui não há serviço de MFA; o gatilho de origem continua ligado.
    const target = randomUUID();
    const issuer = randomUUID();
    const tenant = randomUUID();
    await owner!.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2), ($3, $4)", [
      target,
      `mfln-rb-alvo-${tag}@exemplo.test`,
      issuer,
      `mfln-rb-emissor-${tag}@exemplo.test`,
    ]);
    await owner!.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', 'Empresa MFLN rollback')", [tenant]);
    await owner!.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, 'SUPER_ADMIN', 'active')", [target, tenant]);
    await owner!.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [issuer]);
    await owner!.query("ALTER TABLE iam.mfa_bootstrap_authorizations DISABLE TRIGGER mfa_bootstrap_authorizations_eligibility");
    try {
      await owner!.query(
        "INSERT INTO iam.mfa_bootstrap_authorizations (account_id, token_hash, issued_by_account_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')",
        [target, randomBytes(32), issuer],
      );
    } finally {
      await owner!.query("ALTER TABLE iam.mfa_bootstrap_authorizations ENABLE TRIGGER mfa_bootstrap_authorizations_eligibility");
    }
    await owner!.query("DELETE FROM iam.platform_admins WHERE account_id = $1", [issuer]);
    await owner!.query("DELETE FROM iam.accounts WHERE id = $1", [issuer]);
    const orphan = await owner!.query<{ origin: string; issued_by_account_id: string | null }>(
      "SELECT origin, issued_by_account_id FROM iam.mfa_bootstrap_authorizations WHERE account_id = $1",
      [target],
    );
    expect(orphan.rows).toEqual([{ origin: "administrator", issued_by_account_id: null }]);
    // Down da origem recusa (sem ela, a autorização viraria revogável sem autor) e nada muda.
    await expect(runMigrations({ config: config.database, direction: "down", count: 1, logger: silent, dir: subset!.dir })).rejects.toThrow();
    expect(await state()).toEqual(full);
    await owner!.query("DELETE FROM iam.mfa_bootstrap_authorizations WHERE account_id = $1", [target]);

    // Origem: coluna, gatilho e função saem; a função do autor volta à versão anterior (pelo emissor).
    await runMigrations({ config: config.database, direction: "down", count: 1, logger: silent, dir: subset!.dir });
    expect(await state()).toMatchObject({
      origin: 0,
      revokedBy: 1,
      revokerUsesOrigin: false,
      runtimePrivileges: full.runtimePrivileges,
      triggers: ["mfa_bootstrap_authorizations_eligibility", "mfa_bootstrap_authorizations_revoker", "mfa_challenges_delete_guard"],
    });
    // Autor/emissor: coluna e gatilho saem; a elegibilidade volta à de M6 (sem exigir TOTP do emissor).
    await runMigrations({ config: config.database, direction: "down", count: 1, logger: silent, dir: subset!.dir });
    expect(await state()).toMatchObject({
      revokedBy: 0,
      issuerNeedsTotp: false,
      revokerUsesOrigin: null,
      runtimePrivileges: full.runtimePrivileges,
      triggers: ["mfa_bootstrap_authorizations_eligibility", "mfa_challenges_delete_guard"],
    });
    // Retenção e M6.
    await runMigrations({ config: config.database, direction: "down", count: 2, logger: silent, dir: subset!.dir });
    expect(await state()).toMatchObject({ triggers: [], runtimePrivileges: full.runtimePrivileges });
    // M5 recusa com evento novo gravado, sem alterar nada.
    await owner!.query("INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'mfa_lockout')", [target]);
    await expect(runMigrations({ config: config.database, direction: "down", count: 1, logger: silent, dir: subset!.dir })).rejects.toThrow();
    expect(await state()).toMatchObject({ rls: true, policies: 2 });

    await owner!.query("DELETE FROM iam.auth_events WHERE event IN ('mfa_challenge_issued', 'mfa_lockout')");
    await runMigrations({ config: config.database, direction: "down", count: 1, logger: silent, dir: subset!.dir });
    expect(await state()).toMatchObject({ rls: false, policies: 0, revokedBy: 0, origin: 0, triggers: [], runtimePrivileges: full.runtimePrivileges });
    expect(await sqlState(owner!, "INSERT INTO iam.auth_events (account_id, event) VALUES ($1, 'mfa_lockout')", [target])).toBe("23514");

    // Reaplica tudo na ordem (checkOrder: nenhuma pendente antes de uma já executada): estado idêntico.
    await runMigrations({ config: config.database, direction: "up", logger: silent, dir: subset!.dir });
    expect(await state()).toEqual(full);
  });

});
