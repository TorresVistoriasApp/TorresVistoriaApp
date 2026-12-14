import { randomBytes, randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig, type MfaConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { runMigrations } from "../../server/src/infra/database/migrations.ts";
import { createPostgresDatabase, DatabaseQueryError, type Database } from "../../server/src/infra/database/postgres.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import { decodeBase32 } from "../../server/src/modules/auth/mfa/base32.ts";
import { MfaServiceError, type MfaFailureReason } from "../../server/src/modules/auth/mfa/mfa-errors.ts";
import { reencryptTotpFactors } from "../../server/src/modules/auth/mfa/mfa-key-rotation.ts";
import { purgeAbandonedEnrollments } from "../../server/src/modules/auth/mfa/mfa-retention.ts";
import { sqlMfaRepository, type MfaRepository } from "../../server/src/modules/auth/mfa/mfa-repository.ts";
import { createMfaService, type MfaService, type MfaServiceOptions } from "../../server/src/modules/auth/mfa/mfa-service.ts";
import { mfaSubjectOf, type MfaSubject } from "../../server/src/modules/auth/mfa/mfa-subject.ts";
import { totpAt } from "../../server/src/modules/auth/mfa/totp.ts";
import { sealTotpSecret } from "../../server/src/modules/auth/mfa/totp-secret-box.ts";
import { loadPrincipal, principalPolicyFor } from "../../server/src/modules/auth/principal/load-principal.ts";
import type { SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";
import { fakeMfaKeyRing } from "./support/mfa-keys.ts";
import { createTemporaryDatabase, requireTestTarget, resolveTestDatabaseUrl, type TemporaryDatabase } from "./support/test-database.ts";

/**
 * P1.5.2.3 — serviço de MFA no PostgreSQL REAL, só em bancos TEMPORÁRIOS `torres_mfsvtest_<aleatório>`
 * (nunca torres_dev), removidos ao final. Runner e credencial de sempre (TORRES_TEST_DATABASE_URL).
 *
 * O serviço roda com o PAPEL DE EXECUÇÃO: conexão com `options=-c role=torres_runtime` (current_user =
 * torres_runtime), o `Database` real (transações + guarda de SQL) e o repositório SQL. Qualquer
 * privilégio faltando vira 42501 aqui. A identidade vem de uma sessão real validada por `loadPrincipal`
 * (o mesmo caminho da API). O papel de teste é dono (aplica as migrations e prepara os cenários).
 *
 * Concorrência DETERMINÍSTICA: uma operação é pausada num ponto escolhido (porta no repositório), com as
 * travas já obtidas; a outra só é liberada depois de comprovadamente BLOQUEADA numa trava
 * (pg_stat_activity, wait_event_type = 'Lock').
 *
 * Pré-condições (P1.5.1): grupo torres_runtime existente, NOLOGIN, e o papel de teste com SET para ele.
 */

const resolution = resolveTestDatabaseUrl(process.env.TORRES_TEST_DATABASE_URL);
const RUNTIME_GROUP = "torres_runtime";
const RUNTIME_ROLE_OPTION = `options=${encodeURIComponent(`-c role=${RUNTIME_GROUP}`)}`;
const silent = { info: () => undefined, warn: () => undefined, error: () => undefined };
const STEP_MS = 30_000;
const IP = "203.0.113.50";
const KEYS = (): MfaConfig => ({ encryptionKeys: fakeMfaKeyRing(1, [1, 11]), recoveryHmacKeys: fakeMfaKeyRing(1, [1, 21]) });
const ATTEMPT_KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-mfa-p1523-integracao-0001")));
const HIGH_LIMITS = { accountMax: 1_000, ipMax: 100_000, windowMs: 60_000 };

interface Harness {
  temp: TemporaryDatabase;
  owner: pg.Client;
  runtimeDb: Database;
  ownerDb: Database;
}

interface Identity {
  accountId: string;
  subject: MfaSubject;
  currentSessionId: string;
  otherSessionId: string;
}

async function openHarness(): Promise<Harness> {
  const temp = await createTemporaryDatabase(requireTestTarget(resolution), "mfsv");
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
  const ownerConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: temp.url, DATABASE_TLS: "disable" }).database!;
  await runMigrations({ config: ownerConfig, direction: "up", logger: silent });
  const runtimeConfig = loadConfig({ NODE_ENV: "test", DATABASE_URL: `${temp.url}?${RUNTIME_ROLE_OPTION}`, DATABASE_TLS: "disable" }).database!;
  return {
    temp,
    owner,
    runtimeDb: createPostgresDatabase(runtimeConfig, { logger: silent }),
    ownerDb: createPostgresDatabase(ownerConfig, { logger: silent }),
  };
}

async function closeHarness(harness: Harness | undefined): Promise<void> {
  if (!harness) return;
  try {
    await harness.runtimeDb.close();
    await harness.ownerDb.close();
    await harness.owner.end();
  } finally {
    await harness.temp.drop();
  }
}

let sequence = 0;
const tag = Date.now();

/** Tipo de conta: INSPECTOR, SUPER_ADMIN, mista (INSPECTOR numa empresa e SUPER_ADMIN em outra) ou administrador da plataforma. */
type IdentityKind = "INSPECTOR" | "SUPER_ADMIN" | "MIXED" | "PLATFORM_ADMIN";

async function newTenant(harness: Harness, accountId: string, role: "INSPECTOR" | "SUPER_ADMIN"): Promise<string> {
  const tenantId = randomUUID();
  await harness.owner.query("INSERT INTO tenancy.tenants (id, status, display_name) VALUES ($1, 'active', $2)", [tenantId, `Empresa MFSV ${tenantId.slice(0, 8)}`]);
  await harness.owner.query("INSERT INTO iam.memberships (account_id, tenant_id, role, status) VALUES ($1, $2, $3, 'active')", [
    accountId,
    tenantId,
    role,
  ]);
  return tenantId;
}

/** Conta (do tipo pedido) + duas sessões; identidade validada por loadPrincipal com o papel de execução. */
async function newIdentity(harness: Harness, kind: IdentityKind = "INSPECTOR"): Promise<Identity> {
  sequence++;
  const accountId = randomUUID();
  await harness.owner.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [accountId, `mfsv-${tag}-${sequence}@exemplo.test`]);
  let activeTenantId: string | null = null;
  if (kind === "PLATFORM_ADMIN") {
    await harness.owner.query("INSERT INTO iam.platform_admins (account_id, status) VALUES ($1, 'active')", [accountId]);
  } else {
    activeTenantId = await newTenant(harness, accountId, kind === "SUPER_ADMIN" ? "SUPER_ADMIN" : "INSPECTOR");
    if (kind === "MIXED") await newTenant(harness, accountId, "SUPER_ADMIN");
  }
  const principalType = kind === "PLATFORM_ADMIN" ? "PLATFORM_ADMIN" : "TENANT_MEMBER";
  const session = async () =>
    (
      await harness.owner.query<{ id: string; family_id: string; idle_expires_at: Date; absolute_expires_at: Date }>(
        `INSERT INTO iam.sessions (account_id, token_hash, principal_type, active_tenant_id, idle_expires_at, absolute_expires_at)
         VALUES ($1, $2, $3, $4, now() + interval '30 minutes', now() + interval '12 hours')
         RETURNING id, family_id, idle_expires_at, absolute_expires_at`,
        [accountId, randomBytes(32), principalType, activeTenantId],
      )
    ).rows[0]!;
  const current = await session();
  const other = await session();
  const sessionPrincipal: SessionPrincipal = {
    sessionId: current.id,
    accountId,
    familyId: current.family_id,
    product: "vistoria",
    principalType,
    activeTenantId,
    tenantMembershipVerified: false,
    mfaVerifiedAt: null,
    idleExpiresAt: current.idle_expires_at,
    absoluteExpiresAt: current.absolute_expires_at,
  };
  const resolved = await loadPrincipal(harness.runtimeDb, sessionPrincipal, principalPolicyFor("test"));
  if (!resolved.ok) throw new Error(`loadPrincipal recusou a identidade de teste (${resolved.reason}).`);
  const subject = mfaSubjectOf({ auth: { product: "vistoria", session: sessionPrincipal, principal: resolved.principal } } as unknown as FastifyRequest);
  return { accountId, subject, currentSessionId: current.id, otherSessionId: other.id };
}

function serviceFor(harness: Harness, overrides: Partial<MfaServiceOptions> = {}): MfaService {
  return createMfaService({ db: harness.runtimeDb, keys: KEYS(), attemptKeys: ATTEMPT_KEYS, limits: HIGH_LIMITS, ...overrides });
}

/**
 * Simula a RECUPERAÇÃO ADMINISTRATIVA (P1.5.2.7, ainda não implementada) pelo papel dono, numa transação:
 * desativa o fator ativo e revoga os códigos utilizáveis. O serviço não tem esse caminho.
 */
async function administrativeDisable(client: pg.Client, accountId: string): Promise<void> {
  await client.query("UPDATE iam.mfa_totp_factors SET status = 'disabled' WHERE account_id = $1 AND status = 'active'", [accountId]);
  await client.query(
    "UPDATE iam.mfa_recovery_codes SET revoked_at = now() WHERE account_id = $1 AND used_at IS NULL AND revoked_at IS NULL",
    [accountId],
  );
}

/** Relógio do banco (o mesmo que o serviço usa para o TOTP). */
async function dbNow(harness: Harness): Promise<number> {
  return Number((await harness.owner.query<{ ms: number }>("SELECT (EXTRACT(EPOCH FROM clock_timestamp()) * 1000)::float8 AS ms")).rows[0]!.ms);
}

/** Código TOTP para o instante do banco deslocado em `steps` passos. */
async function codeAt(harness: Harness, secret: Buffer, steps = 0): Promise<string> {
  return totpAt(secret, (await dbNow(harness)) + steps * STEP_MS);
}

async function enroll(harness: Harness, service: MfaService, identity: Identity) {
  const started = await service.startEnrollment(identity.subject, { ip: IP });
  const secret = decodeBase32(started.manualEntryKey.reveal());
  const confirmed = await service.confirmEnrollment(identity.subject, { ip: IP, code: await codeAt(harness, secret) });
  return { secret, codes: [...confirmed.recoveryCodes.reveal()], confirmed };
}

async function failure(promise: Promise<unknown>, reason: MfaFailureReason): Promise<MfaServiceError> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(MfaServiceError);
  expect((error as MfaServiceError).reason).toBe(reason);
  return error as MfaServiceError;
}

/** Porta: a chamada do repositório espera até `open()`; `reached` resolve quando ela chega. */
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

/** Espera até `count` sessões deste banco aguardarem uma TRAVA (prova de que a corrida aconteceu). */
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

const settle = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );

describe.skipIf(resolution.status === "absent")("serviço de MFA no PostgreSQL (integração, papel de execução)", () => {
  let harness: Harness;
  let service: MfaService;

  beforeAll(async () => {
    harness = await openHarness();
    service = serviceFor(harness);
  });

  afterAll(async () => {
    await closeHarness(harness);
  });

  const factorsOf = async (accountId: string) =>
    (
      await harness.owner.query<{
        id: string;
        status: string;
        key_version: number;
        secret_ciphertext: Buffer;
        secret_nonce: Buffer;
        last_used_step: string | null;
      }>("SELECT id, status, key_version, secret_ciphertext, secret_nonce, last_used_step FROM iam.mfa_totp_factors WHERE account_id = $1 ORDER BY created_at, id", [
        accountId,
      ])
    ).rows;

  const codesOf = async (accountId: string) =>
    (
      await harness.owner.query<{ code_hash: Buffer; used: boolean; revoked: boolean }>(
        "SELECT code_hash, used_at IS NOT NULL AS used, revoked_at IS NOT NULL AS revoked FROM iam.mfa_recovery_codes WHERE account_id = $1",
        [accountId],
      )
    ).rows;

  const eventsOf = async (accountId: string) =>
    (
      await harness.owner.query<{ event: string; session_id: string | null }>(
        "SELECT event, session_id FROM iam.auth_events WHERE account_id = $1 AND event LIKE 'mfa\\_%' ORDER BY created_at, id",
        [accountId],
      )
    ).rows;

  const sessionOf = async (sessionId: string) =>
    (await harness.owner.query<{ revoked_reason: string | null }>("SELECT revoked_reason FROM iam.sessions WHERE id = $1", [sessionId])).rows[0]!;

  it("privilégios efetivos do papel de execução: INSERT (id) concedido; segredo sem UPDATE; sem DELETE", async () => {
    const check = async (sql: string, values: unknown[]) => (await harness.owner.query<{ ok: boolean }>(`SELECT ${sql} AS ok`, values)).rows[0]!.ok;
    expect(await check("has_column_privilege($1, 'iam.mfa_totp_factors', 'id', 'INSERT')", [RUNTIME_GROUP])).toBe(true);
    for (const column of ["id", "account_id", "secret_ciphertext", "secret_nonce", "key_version", "created_at", "pending_expires_at"]) {
      expect(await check("has_column_privilege($1, 'iam.mfa_totp_factors', $2, 'UPDATE')", [RUNTIME_GROUP, column]), column).toBe(false);
    }
    for (const table of ["iam.mfa_totp_factors", "iam.mfa_recovery_codes", "iam.mfa_challenges", "iam.mfa_bootstrap_authorizations"]) {
      expect(await check("has_table_privilege($1, $2, 'DELETE')", [RUNTIME_GROUP, table]), table).toBe(false);
    }
  });

  it("menor privilégio (revoke-runtime-mfa-stamped-columns): torres_runtime e torres_app não gravam as colunas carimbadas pelo banco", async () => {
    const revoked: Array<[string, string]> = [
      ["iam.mfa_totp_factors", "confirmed_at"],
      ["iam.mfa_totp_factors", "last_used_at"],
      ["iam.mfa_totp_factors", "disabled_at"],
      ["iam.mfa_recovery_codes", "revoked_at"],
    ];
    const kept: Array<[string, string]> = [
      ["iam.mfa_totp_factors", "status"],
      ["iam.mfa_totp_factors", "last_used_step"],
      ["iam.mfa_recovery_codes", "used_at"],
    ];
    const app = (await harness.owner.query("SELECT 1 FROM pg_roles WHERE rolname = 'torres_app'")).rows.length > 0;
    const roles = app ? [RUNTIME_GROUP, "torres_app"] : [RUNTIME_GROUP];
    const can = async (role: string, table: string, column: string) =>
      (await harness.owner.query<{ ok: boolean }>("SELECT has_column_privilege($1, $2, $3, 'UPDATE') AS ok", [role, table, column])).rows[0]!.ok;
    for (const role of roles) {
      for (const [table, column] of revoked) expect(await can(role, table, column), `${role} ${table}.${column}`).toBe(false);
      for (const [table, column] of kept) expect(await can(role, table, column), `${role} ${table}.${column}`).toBe(true);
    }
    if (app) {
      // torres_app só herda (nenhuma concessão direta nas tabelas do MFA).
      const direct = await harness.owner.query<{ n: number }>(
        `SELECT count(*)::int AS n FROM pg_class c LEFT JOIN pg_attribute t ON t.attrelid = c.oid
           CROSS JOIN LATERAL aclexplode(coalesce(t.attacl, c.relacl)) a
          WHERE c.oid IN ('iam.mfa_totp_factors'::regclass, 'iam.mfa_recovery_codes'::regclass) AND a.grantee = 'torres_app'::regrole`,
      );
      expect(direct.rows[0]!.n).toBe(0);
    }

    // Tentativa direta com a conexão de execução (o mesmo que torres_app herda): recusada antes de qualquer linha.
    const identity = await newIdentity(harness);
    const { codes } = await enroll(harness, service, identity);
    const [factor] = await factorsOf(identity.accountId);
    const attempts = [
      ["UPDATE iam.mfa_totp_factors SET confirmed_at = now() WHERE id = $1", factor!.id],
      ["UPDATE iam.mfa_totp_factors SET last_used_at = now() WHERE id = $1", factor!.id],
      ["UPDATE iam.mfa_totp_factors SET status = 'disabled', disabled_at = now() WHERE id = $1", factor!.id],
      ["UPDATE iam.mfa_recovery_codes SET revoked_at = now() WHERE account_id = $1", identity.accountId],
    ] as const;
    for (const [sql, id] of attempts) {
      const error = await harness.runtimeDb.query(sql, [id]).then(
        () => null,
        (caught: unknown) => caught,
      );
      expect((error as DatabaseQueryError)?.code, sql).toBe("PG_42501");
    }
    // Nada mudou; os fluxos legítimos (que só sinalizam status/passo/uso) continuam funcionando.
    expect((await factorsOf(identity.accountId)).map((row) => row.status)).toEqual(["active"]);
    expect((await codesOf(identity.accountId)).every((code) => !code.used && !code.revoked)).toBe(true);
    await service.useRecoveryCode(identity.subject, { ip: IP, code: codes[0]! });
  });

  it("fluxo completo com o papel de execução: cadastro → confirmação → recuperação → TOTP → desativação própria recusada", async () => {
    const identity = await newIdentity(harness);
    expect(await service.getStatus(identity.subject)).toMatchObject({ available: true, state: "none" });

    const started = await service.startEnrollment(identity.subject, { ip: IP });
    const secret = decodeBase32(started.manualEntryKey.reveal());
    const [pending] = await factorsOf(identity.accountId);
    expect(pending).toMatchObject({ status: "pending", key_version: 1 });
    expect(pending!.secret_ciphertext.includes(secret)).toBe(false);
    expect(pending!.secret_nonce).toHaveLength(12);
    expect(await service.getStatus(identity.subject)).toMatchObject({ state: "pending", pendingExpired: false });

    const confirmed = await service.confirmEnrollment(identity.subject, { ip: IP, code: await codeAt(harness, secret) });
    const codes = [...confirmed.recoveryCodes.reveal()];
    expect(codes).toHaveLength(10);
    expect(confirmed.otherSessionsRevoked).toBe(1);
    expect(await sessionOf(identity.otherSessionId)).toEqual({ revoked_reason: "mfa_changed" });
    expect(await sessionOf(identity.currentSessionId)).toEqual({ revoked_reason: null });
    const stored = await codesOf(identity.accountId);
    expect(stored).toHaveLength(10);
    for (const row of stored) {
      expect(row.code_hash).toHaveLength(32);
      for (const code of codes) expect(row.code_hash.includes(Buffer.from(code))).toBe(false);
    }

    expect(await service.useRecoveryCode(identity.subject, { ip: IP, code: codes[0]! })).toEqual({ method: "recovery_code", recoveryCodesRemaining: 9 });
    expect(await service.verifyTotp(identity.subject, { ip: IP, code: await codeAt(harness, secret, 1) })).toEqual({
      method: "totp",
      recoveryCodesRemaining: null,
    });
    expect(await service.getStatus(identity.subject)).toMatchObject({ state: "active", recoveryCodesRemaining: 9 });

    // Uma vez ativo, o MFA não sai pela própria conta, nem com código válido.
    await failure(service.disable(identity.subject, { ip: IP, proof: { type: "recovery_code", code: codes[1]! } }), "deactivation_not_allowed");
    expect((await factorsOf(identity.accountId)).map((factor) => factor.status)).toEqual(["active"]);
    const final = await codesOf(identity.accountId);
    expect(final.filter((code) => code.used)).toHaveLength(1);
    expect(final.filter((code) => code.revoked)).toHaveLength(0);
    expect(await service.getStatus(identity.subject)).toMatchObject({ state: "active", recoveryCodesRemaining: 9 });

    const events = await eventsOf(identity.accountId);
    expect(events.map((event) => event.event)).toEqual(["mfa_enrollment_started", "mfa_enrolled", "mfa_recovery_used", "mfa_verified"]);
    expect(events.every((event) => event.session_id === identity.currentSessionId)).toBe(true);
  });

  it("desativação própria recusada para INSPECTOR, SUPER_ADMIN, conta mista e administrador da plataforma, com TOTP e código VÁLIDOS; nada muda", async () => {
    for (const kind of ["INSPECTOR", "SUPER_ADMIN", "MIXED", "PLATFORM_ADMIN"] as const) {
      const identity = await newIdentity(harness, kind);
      const { secret, codes } = await enroll(harness, service, identity);
      const [before] = await factorsOf(identity.accountId);
      const totp = await codeAt(harness, secret, 1);
      await failure(service.disable(identity.subject, { ip: IP, proof: { type: "totp", code: totp } }), "deactivation_not_allowed");
      await failure(service.disable(identity.subject, { ip: IP, proof: { type: "recovery_code", code: codes[0]! } }), "deactivation_not_allowed");
      const [after] = await factorsOf(identity.accountId);
      expect(after, kind).toEqual(before);
      expect((await codesOf(identity.accountId)).every((code) => !code.used && !code.revoked), kind).toBe(true);
      expect((await eventsOf(identity.accountId)).map((event) => event.event), kind).toEqual(["mfa_enrollment_started", "mfa_enrolled"]);
      // Nem o passo foi gravado nem o código consumido: os dois continuam valendo.
      await service.verifyTotp(identity.subject, { ip: IP, code: totp });
      await service.useRecoveryCode(identity.subject, { ip: IP, code: codes[0]! });
    }
  });

  it("TOTP: correto passa; reutilizado, expirado e errado são recusados (mfa_failed fora da transação)", async () => {
    const identity = await newIdentity(harness);
    const { secret } = await enroll(harness, service, identity);
    const code = await codeAt(harness, secret, 1);
    await service.verifyTotp(identity.subject, { ip: IP, code });
    await failure(service.verifyTotp(identity.subject, { ip: IP, code }), "code_already_used");
    await failure(service.verifyTotp(identity.subject, { ip: IP, code: await codeAt(harness, secret, -5) }), "invalid_code");
    await failure(service.verifyTotp(identity.subject, { ip: IP, code: "12345" }), "invalid_code");
    const failed = (await eventsOf(identity.accountId)).filter((event) => event.event === "mfa_failed");
    expect(failed).toHaveLength(3);
  });

  it("concorrência: o MESMO código TOTP em duas requisições → uma passa; a outra espera a trava do fator e é recusada", async () => {
    const identity = await newIdentity(harness);
    const { secret } = await enroll(harness, service, identity);
    const code = await codeAt(harness, secret, 1);
    const gate = createGate();
    const first = serviceFor(harness, { repository: gatedRepository("recordEvent", gate) });
    const firstCall = settle(first.verifyTotp(identity.subject, { ip: IP, code }));
    await gate.reached; // passo já gravado, fator travado
    const secondCall = settle(service.verifyTotp(identity.subject, { ip: IP, code }));
    await waitForLockWaiters(harness, 1);
    gate.open();
    expect(await firstCall).toMatchObject({ ok: true });
    const second = await secondCall;
    expect(second.ok).toBe(false);
    expect((second as { error: MfaServiceError }).error.reason).toBe("code_already_used");
  });

  it("concorrência: o MESMO código de recuperação em duas requisições → consumo único", async () => {
    const identity = await newIdentity(harness);
    const { codes } = await enroll(harness, service, identity);
    const gate = createGate();
    const first = serviceFor(harness, { repository: gatedRepository("countUsableRecoveryCodes", gate) });
    const firstCall = settle(first.useRecoveryCode(identity.subject, { ip: IP, code: codes[0]! }));
    await gate.reached; // código já consumido, fator travado
    const secondCall = settle(service.useRecoveryCode(identity.subject, { ip: IP, code: codes[0]! }));
    await waitForLockWaiters(harness, 1);
    gate.open();
    expect(await firstCall).toMatchObject({ ok: true, value: { recoveryCodesRemaining: 9 } });
    const second = await secondCall;
    expect((second as { error: MfaServiceError }).error.reason).toBe("code_already_used");
    expect((await codesOf(identity.accountId)).filter((code) => code.used)).toHaveLength(1);
  });

  it("corrida livre: 6 tentativas simultâneas com o mesmo código de recuperação → exatamente uma passa", async () => {
    const identity = await newIdentity(harness);
    const { codes } = await enroll(harness, service, identity);
    const results = await Promise.all(Array.from({ length: 6 }, () => settle(service.useRecoveryCode(identity.subject, { ip: IP, code: codes[4]! }))));
    expect(results.filter((result) => result.ok)).toHaveLength(1);
    for (const result of results.filter((item) => !item.ok)) {
      expect((result as { error: MfaServiceError }).error.reason).toBe("code_already_used");
    }
    expect((await codesOf(identity.accountId)).filter((code) => code.used)).toHaveLength(1);
  });

  it("concorrência: desativação (recuperação administrativa, simulada) durante o uso de um código → o uso espera e é recusado; o código fica revogado, não usado", async () => {
    const identity = await newIdentity(harness);
    const { codes } = await enroll(harness, service, identity);
    const admin = new pg.Client(harness.temp.clientConfig);
    await admin.connect();
    let used: Awaited<ReturnType<typeof settle>>;
    try {
      await admin.query("BEGIN");
      await administrativeDisable(admin, identity.accountId); // fator desativado e travado, códigos revogados, sem COMMIT
      const useCall = settle(service.useRecoveryCode(identity.subject, { ip: IP, code: codes[0]! }));
      await waitForLockWaiters(harness, 1);
      await admin.query("COMMIT");
      used = await useCall;
    } finally {
      await admin.end();
    }
    expect((used as { error: MfaServiceError }).error.reason).toBe("factor_disabled");
    const stored = await codesOf(identity.accountId);
    expect(stored.filter((code) => code.used)).toHaveLength(0);
    expect(stored.filter((code) => code.revoked)).toHaveLength(10);
  });

  it("concorrência: dois inícios de cadastro da mesma conta serializam pela trava da conta (sem erro de unicidade)", async () => {
    const identity = await newIdentity(harness);
    const gate = createGate();
    const first = serviceFor(harness, { repository: gatedRepository("recordEvent", gate) });
    const firstCall = settle(first.startEnrollment(identity.subject, { ip: IP }));
    await gate.reached;
    const secondCall = settle(service.startEnrollment(identity.subject, { ip: IP }));
    await waitForLockWaiters(harness, 1);
    gate.open();
    expect(await firstCall).toMatchObject({ ok: true });
    const second = await secondCall;
    expect(second.ok).toBe(true);
    expect((await factorsOf(identity.accountId)).map((factor) => factor.status)).toEqual(["disabled", "pending"]);
    // Só o segredo do segundo cadastro confirma.
    const secret = decodeBase32((second as { value: { manualEntryKey: Secret<string> } }).value.manualEntryKey.reveal());
    await service.confirmEnrollment(identity.subject, { ip: IP, code: await codeAt(harness, secret) });
  });

  it("conta sem MFA e conta inativa", async () => {
    const identity = await newIdentity(harness);
    await failure(service.verifyTotp(identity.subject, { ip: IP, code: "123456" }), "not_enrolled");
    await failure(service.useRecoveryCode(identity.subject, { ip: IP, code: "0000-0000-0000" }), "not_enrolled");
    await failure(service.disable(identity.subject, { ip: IP, proof: { type: "totp", code: "123456" } }), "not_enrolled");
    await harness.owner.query("UPDATE iam.accounts SET status = 'disabled' WHERE id = $1", [identity.accountId]);
    await failure(service.startEnrollment(identity.subject, { ip: IP }), "account_inactive");
    expect(await factorsOf(identity.accountId)).toEqual([]);
  });

  it("cadastro pendente expirado: não confirma; um novo cadastro encerra o expirado", async () => {
    const identity = await newIdentity(harness);
    const factorId = randomUUID();
    const secret = randomBytes(20);
    const sealed = sealTotpSecret(secret, { accountId: identity.accountId, factorId }, KEYS().encryptionKeys);
    await harness.owner.query(
      `INSERT INTO iam.mfa_totp_factors (id, account_id, secret_ciphertext, secret_nonce, key_version, created_at, pending_expires_at)
       VALUES ($1, $2, $3, $4, $5, now() - interval '20 minutes', now() - interval '5 minutes')`,
      [factorId, identity.accountId, sealed.ciphertext, sealed.nonce, sealed.keyVersion],
    );
    expect(await service.getStatus(identity.subject)).toMatchObject({ state: "pending", pendingExpired: true });
    await failure(service.confirmEnrollment(identity.subject, { ip: IP, code: await codeAt(harness, secret) }), "enrollment_expired");
    await failure(service.verifyTotp(identity.subject, { ip: IP, code: await codeAt(harness, secret) }), "enrollment_expired");
    const restarted = await service.startEnrollment(identity.subject, { ip: IP });
    expect((await factorsOf(identity.accountId)).map((factor) => factor.status)).toEqual(["disabled", "pending"]);
    await service.confirmEnrollment(identity.subject, { ip: IP, code: await codeAt(harness, decodeBase32(restarted.manualEntryKey.reveal())) });
  });

  it("isolamento entre contas: códigos e TOTP de uma conta não valem em outra", async () => {
    const a = await newIdentity(harness);
    const b = await newIdentity(harness);
    const enrolledA = await enroll(harness, service, a);
    const enrolledB = await enroll(harness, service, b);
    await failure(service.useRecoveryCode(b.subject, { ip: IP, code: enrolledA.codes[0]! }), "invalid_code");
    const codeA = await codeAt(harness, enrolledA.secret, 1);
    if (codeA !== (await codeAt(harness, enrolledB.secret, 1))) {
      await failure(service.verifyTotp(b.subject, { ip: IP, code: codeA }), "invalid_code");
    }
    await service.useRecoveryCode(a.subject, { ip: IP, code: enrolledA.codes[0]! });
    expect((await codesOf(b.accountId)).every((code) => !code.used && !code.revoked)).toBe(true);
    expect((await service.getStatus(b.subject)).recoveryCodesRemaining).toBe(10);
  });

  it("rollback: falha no meio da confirmação desfaz ativação, códigos, auditoria e revogação; a tentativa continua contada", async () => {
    const identity = await newIdentity(harness);
    const started = await service.startEnrollment(identity.subject, { ip: IP });
    const failing = serviceFor(harness, {
      repository: {
        ...sqlMfaRepository,
        insertRecoveryCodes: async () => {
          throw new Error("falha simulada no meio da transação");
        },
      },
    });
    const secret = decodeBase32(started.manualEntryKey.reveal());
    await expect(failing.confirmEnrollment(identity.subject, { ip: IP, code: await codeAt(harness, secret) })).rejects.toThrow(/falha simulada/);
    expect((await factorsOf(identity.accountId)).map((factor) => [factor.status, factor.last_used_step])).toEqual([["pending", null]]);
    expect(await codesOf(identity.accountId)).toEqual([]);
    expect((await eventsOf(identity.accountId)).map((event) => event.event)).toEqual(["mfa_enrollment_started"]);
    expect(await sessionOf(identity.otherSessionId)).toEqual({ revoked_reason: null });
    const attempts = await harness.owner.query<{ attempt_count: number }>(
      "SELECT attempt_count FROM iam.auth_attempts WHERE scope = 'mfa_account' AND key_hash = $1",
      [ATTEMPT_KEYS.mfaAccount(identity.accountId)],
    );
    expect(attempts.rows).toEqual([]); // prova válida não conta (P1.5.2.4), mesmo com o resto desfeito
    // Sem a falha, a mesma confirmação conclui.
    await service.confirmEnrollment(identity.subject, { ip: IP, code: await codeAt(harness, secret) });
  });

  it("limite de FALHAS por conta (P1.5.2.4): sucessos não contam; 5 falhas bloqueiam; replay e recovery inválido contam; bloqueado nada é verificado", async () => {
    const identity = await newIdentity(harness);
    // Janela de 1 h: tudo na mesma janela.
    const limited = serviceFor(harness, { limits: { accountMax: 5, ipMax: 100_000, windowMs: 3_600_000 } });
    const { secret, codes } = await enroll(harness, limited, identity);
    const failures = async () =>
      (
        await harness.owner.query<{ n: number }>(
          "SELECT COALESCE(sum(attempt_count), 0)::int AS n FROM iam.auth_attempts WHERE scope = 'mfa_account' AND key_hash = $1",
          [ATTEMPT_KEYS.mfaAccount(identity.accountId)],
        )
      ).rows[0]!.n;
    // Sucessos: confirmação, TOTP e recuperação válidos não contam.
    const code = await codeAt(harness, secret, 1);
    await limited.verifyTotp(identity.subject, { ip: IP, code });
    await limited.useRecoveryCode(identity.subject, { ip: IP, code: codes[0]! });
    expect(await failures()).toBe(0);
    // Falhas: replay, recuperação já usada, recuperação inválida, TOTP inválido (x2).
    await failure(limited.verifyTotp(identity.subject, { ip: IP, code }), "code_already_used");
    await failure(limited.useRecoveryCode(identity.subject, { ip: IP, code: codes[0]! }), "code_already_used");
    await failure(limited.useRecoveryCode(identity.subject, { ip: IP, code: "ZZZZ-ZZZZ-ZZZZ" }), "invalid_code");
    await failure(limited.verifyTotp(identity.subject, { ip: IP, code: "000000" }), "invalid_code");
    await failure(limited.verifyTotp(identity.subject, { ip: IP, code: "000000" }), "invalid_code");
    expect(await failures()).toBe(5);
    const error = await failure(limited.verifyTotp(identity.subject, { ip: IP, code: await codeAt(harness, secret, 2) }), "rate_limited");
    expect(error.rateLimitScope).toBe("mfa_account");
    expect(error.retryAfterMs).toBeGreaterThan(14 * 60_000);
    expect(await failures()).toBe(5);
    expect((await eventsOf(identity.accountId)).filter((event) => event.event === "mfa_lockout")).toHaveLength(1);
    expect((await eventsOf(identity.accountId)).filter((event) => event.event === "mfa_failed")).toHaveLength(5);
  });

  it("concorrência: 6 verificações erradas SIMULTÂNEAS da mesma conta → exatamente 5 conferidas e contadas, 1 recusada pelo limite", async () => {
    const identity = await newIdentity(harness);
    const limited = serviceFor(harness, { limits: { accountMax: 5, ipMax: 100_000, windowMs: 3_600_000 } });
    await enroll(harness, limited, identity);
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () =>
        limited.verifyTotp(identity.subject, { ip: IP, code: "000000" }).then(
          () => "ok",
          (error: unknown) => (error as MfaServiceError).reason,
        ),
      ),
    );
    expect(outcomes.filter((reason) => reason === "invalid_code")).toHaveLength(5);
    expect(outcomes.filter((reason) => reason === "rate_limited")).toHaveLength(1);
    const count = await harness.owner.query<{ n: number }>(
      "SELECT COALESCE(sum(attempt_count), 0)::int AS n FROM iam.auth_attempts WHERE scope = 'mfa_account' AND key_hash = $1",
      [ATTEMPT_KEYS.mfaAccount(identity.accountId)],
    );
    expect(count.rows[0]!.n).toBe(5);
    expect((await eventsOf(identity.accountId)).filter((event) => event.event === "mfa_lockout")).toHaveLength(1);
  });

  it("falhas criptográficas: segredo adulterado ou versão de chave ausente → integrity_failure, sem dados no log", async () => {
    const identity = await newIdentity(harness);
    const { secret } = await enroll(harness, service, identity);
    const [factor] = await factorsOf(identity.accountId);
    // Adulteração pelo único caminho que o gatilho aceita (forma de recifragem): versão 2, nonce e ciphertext novos.
    await harness.owner.query("UPDATE iam.mfa_totp_factors SET secret_ciphertext = $2, secret_nonce = $3, key_version = 2 WHERE id = $1", [
      factor!.id,
      randomBytes(36),
      randomBytes(12),
    ]);
    const logs: Array<Record<string, unknown>> = [];
    const logger = { warn: (object: Record<string, unknown>) => logs.push(object) };
    const code = await codeAt(harness, secret, 1);
    await failure(serviceFor(harness, { logger }).verifyTotp(identity.subject, { ip: IP, code }), "integrity_failure");
    const bothVersions = { encryptionKeys: fakeMfaKeyRing(2, [1, 11], [2, 12]), recoveryHmacKeys: KEYS().recoveryHmacKeys };
    await failure(serviceFor(harness, { logger, keys: bothVersions }).verifyTotp(identity.subject, { ip: IP, code }), "integrity_failure");
    expect(logs.map((log) => log.reason)).toEqual(["unknown_key_version", "authentication_failed"]);
    expect(JSON.stringify(logs)).not.toContain(code);
    expect((await factorsOf(identity.accountId))[0]!.last_used_step).toBe(factor!.last_used_step);
  });
});

describe.skipIf(resolution.status === "absent")("rotação da chave do MFA no PostgreSQL (integração, recifragem administrativa)", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await openHarness();
  });

  afterAll(async () => {
    await closeHarness(harness);
  });

  it("recifra fatores pendente, ativo e desativado; relata o que não decifra; a API não consegue recifrar (42501)", async () => {
    const service = serviceFor(harness);
    const active = await newIdentity(harness);
    const enrolledActive = await enroll(harness, service, active);
    const disabled = await newIdentity(harness);
    await enroll(harness, service, disabled);
    await administrativeDisable(harness.owner, disabled.accountId); // recuperação administrativa (P1.5.2.7), simulada
    const pending = await newIdentity(harness);
    const pendingStarted = await service.startEnrollment(pending.subject, { ip: IP });
    const broken = await newIdentity(harness);
    await enroll(harness, service, broken);
    const brokenId = (await harness.owner.query<{ id: string }>("SELECT id FROM iam.mfa_totp_factors WHERE account_id = $1", [broken.accountId])).rows[0]!.id;
    const brokenCiphertext = randomBytes(36);
    await harness.owner.query("UPDATE iam.mfa_totp_factors SET secret_ciphertext = $2, secret_nonce = $3, key_version = 3 WHERE id = $1", [
      brokenId,
      brokenCiphertext,
      randomBytes(12),
    ]);
    const ring = fakeMfaKeyRing(2, [1, 11], [2, 12]);

    // Com a conexão da API (papel de execução): recusado pelo banco, nada muda.
    const denied = await reencryptTotpFactors({ db: harness.runtimeDb, ring }).then(
      () => null,
      (error: unknown) => error,
    );
    expect(denied).toBeInstanceOf(DatabaseQueryError);
    expect((denied as DatabaseQueryError).code).toBe("PG_42501");
    const before = await harness.owner.query<{ id: string; key_version: number; secret_nonce: Buffer }>(
      "SELECT id, key_version, secret_nonce FROM iam.mfa_totp_factors ORDER BY id",
    );
    expect(before.rows.filter((row) => row.key_version === 1)).toHaveLength(3);

    // Com a conexão do papel de migrations: recifra.
    const report = await reencryptTotpFactors({ db: harness.ownerDb, ring, batchSize: 2 });
    expect(report.reencrypted).toBe(3);
    expect(report.failed).toEqual([brokenId]);
    expect(report.factorsByKeyVersion).toEqual([
      { keyVersion: 2, factors: 3 },
      { keyVersion: 3, factors: 1 },
    ]);
    // 10 do ativo + 10 do fator quebrado (ainda ativo); os do desativado foram usados/revogados.
    expect(report.usableRecoveryCodesByKeyVersion).toEqual([{ keyVersion: 1, codes: 20 }]);
    const after = await harness.owner.query<{ id: string; key_version: number; secret_nonce: Buffer; secret_ciphertext: Buffer }>(
      "SELECT id, key_version, secret_nonce, secret_ciphertext FROM iam.mfa_totp_factors ORDER BY id",
    );
    for (const row of after.rows) {
      const old = before.rows.find((item) => item.id === row.id)!;
      if (row.id === brokenId) {
        expect(row.key_version).toBe(3);
        expect(row.secret_ciphertext.equals(brokenCiphertext)).toBe(true);
        continue;
      }
      expect(row.key_version).toBe(2);
      expect(row.secret_nonce.equals(old.secret_nonce)).toBe(false);
    }

    // Versão antiga retirada: o ativo verifica, o pendente confirma, os códigos continuam valendo.
    const onlyNew = serviceFor(harness, { keys: { encryptionKeys: fakeMfaKeyRing(2, [2, 12]), recoveryHmacKeys: KEYS().recoveryHmacKeys } });
    await onlyNew.verifyTotp(active.subject, { ip: IP, code: await codeAt(harness, enrolledActive.secret, 1) });
    await onlyNew.useRecoveryCode(active.subject, { ip: IP, code: enrolledActive.codes[0]! });
    await onlyNew.confirmEnrollment(pending.subject, {
      ip: IP,
      code: await codeAt(harness, decodeBase32(pendingStarted.manualEntryKey.reveal())),
    });
    // Segunda execução: só o fator quebrado continua de fora.
    const again = await reencryptTotpFactors({ db: harness.ownerDb, ring });
    expect(again).toMatchObject({ reencrypted: 0, failed: [brokenId] });
  });
});

describe.skipIf(resolution.status === "absent")("retenção dos cadastros abandonados no PostgreSQL (M7)", () => {
  let harness: Harness;

  beforeAll(async () => {
    harness = await openHarness();
  });

  afterAll(async () => {
    await closeHarness(harness);
  });

  const factorRows = async (accountId: string) =>
    (
      await harness.owner.query<{ id: string; status: string; confirmed: boolean }>(
        "SELECT id, status, confirmed_at IS NOT NULL AS confirmed FROM iam.mfa_totp_factors WHERE account_id = $1 ORDER BY created_at, id",
        [accountId],
      )
    ).rows;

  const codeCount = async (accountId: string) =>
    (await harness.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.mfa_recovery_codes WHERE account_id = $1", [accountId])).rows[0]!.n;

  const sqlState = async (text: string, values: unknown[]) =>
    harness.owner.query(text, values).then(
      () => "ok",
      (error: unknown) => (error as { code?: string }).code ?? "sem-codigo",
    );

  /**
   * Recua no tempo todos os fatores de uma conta (só no banco temporário): um fator ativo ou confirmado
   * "antigo" não pode ser criado de outro jeito. O dono desliga o gatilho de guarda só durante o UPDATE.
   */
  async function backdate(accountId: string, days: number): Promise<void> {
    await harness.owner.query("ALTER TABLE iam.mfa_totp_factors DISABLE TRIGGER mfa_totp_factors_guard");
    try {
      await harness.owner.query(
        `UPDATE iam.mfa_totp_factors
            SET created_at = created_at - make_interval(days => $2), pending_expires_at = pending_expires_at - make_interval(days => $2),
                confirmed_at = confirmed_at - make_interval(days => $2), last_used_at = last_used_at - make_interval(days => $2),
                disabled_at = disabled_at - make_interval(days => $2)
          WHERE account_id = $1`,
        [accountId, days],
      );
    } finally {
      await harness.owner.query("ALTER TABLE iam.mfa_totp_factors ENABLE TRIGGER mfa_totp_factors_guard");
    }
  }

  it("gatilho: DELETE direto só de cadastro abandonado; ativo, pendente e confirmado recusados até para o dono; a API não tem DELETE; a cascata da conta continua", async () => {
    const service = serviceFor(harness);
    const identity = await newIdentity(harness);
    await service.startEnrollment(identity.subject, { ip: IP }); // será abandonado pelo próximo início
    await enroll(harness, service, identity);
    const [abandoned, active] = await factorRows(identity.accountId);
    expect([abandoned!.status, abandoned!.confirmed, active!.status]).toEqual(["disabled", false, "active"]);
    const pending = await newIdentity(harness);
    await service.startEnrollment(pending.subject, { ip: IP });
    const [pendingRow] = await factorRows(pending.accountId);
    const history = await newIdentity(harness);
    await enroll(harness, service, history);
    await administrativeDisable(harness.owner, history.accountId);
    const [historyRow] = await factorRows(history.accountId);
    expect([historyRow!.status, historyRow!.confirmed]).toEqual(["disabled", true]);

    const remove = (id: string) => sqlState("DELETE FROM iam.mfa_totp_factors WHERE id = $1", [id]);
    expect(await remove(active!.id)).toBe("23514");
    expect(await remove(pendingRow!.id)).toBe("23514");
    expect(await remove(historyRow!.id)).toBe("23514");
    const denied = await harness.runtimeDb.query("DELETE FROM iam.mfa_totp_factors WHERE id = $1", [abandoned!.id]).then(
      () => null,
      (error: unknown) => error,
    );
    expect((denied as DatabaseQueryError).code).toBe("PG_42501");
    expect(await remove(abandoned!.id)).toBe("ok");
    expect((await factorRows(identity.accountId)).map((row) => row.status)).toEqual(["active"]);

    // Cascata: excluir a conta leva fator ativo e códigos (conta sem vínculos, como exige a FK de vínculos).
    const lone = randomUUID();
    const factorId = randomUUID();
    await harness.owner.query("INSERT INTO iam.accounts (id, email) VALUES ($1, $2)", [lone, `mfsv-${tag}-cascata@exemplo.test`]);
    const sealed = sealTotpSecret(randomBytes(20), { accountId: lone, factorId }, KEYS().encryptionKeys);
    await harness.owner.query("INSERT INTO iam.mfa_totp_factors (id, account_id, secret_ciphertext, secret_nonce, key_version) VALUES ($1, $2, $3, $4, $5)", [
      factorId,
      lone,
      sealed.ciphertext,
      sealed.nonce,
      sealed.keyVersion,
    ]);
    await harness.owner.query("UPDATE iam.mfa_totp_factors SET status = 'active', last_used_step = 1 WHERE id = $1", [factorId]);
    await harness.owner.query("INSERT INTO iam.mfa_recovery_codes (account_id, factor_id, code_hash, key_version) VALUES ($1, $2, $3, 1)", [lone, factorId, randomBytes(32)]);
    expect(await remove(factorId)).toBe("23514");
    await harness.owner.query("DELETE FROM iam.accounts WHERE id = $1", [lone]);
    expect(await factorRows(lone)).toEqual([]);
    expect(await codeCount(lone)).toBe(0);
  });

  it("limpeza administrativa: só abandonados mais antigos que a retenção (e pendentes antigos, encerrados antes); ativos, confirmados e recentes ficam", async () => {
    const service = serviceFor(harness);
    // A: um abandonado e um ativo (com códigos), 40 dias atrás.
    const a = await newIdentity(harness);
    await service.startEnrollment(a.subject, { ip: IP });
    const enrolledA = await enroll(harness, service, a);
    // B: confirmado e depois desativado pela recuperação administrativa (histórico), 40 dias atrás.
    const b = await newIdentity(harness);
    await enroll(harness, service, b);
    await administrativeDisable(harness.owner, b.accountId);
    // C: pendente nunca confirmado, 40 dias atrás.
    const c = await newIdentity(harness);
    await service.startEnrollment(c.subject, { ip: IP });
    for (const identity of [a, b, c]) await backdate(identity.accountId, 40);
    // D: abandonado e pendente RECENTES.
    const d = await newIdentity(harness);
    await service.startEnrollment(d.subject, { ip: IP });
    await service.startEnrollment(d.subject, { ip: IP });
    const eventsBefore = (await harness.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.auth_events WHERE event LIKE 'mfa\\_%'")).rows[0]!.n;

    // Com a conexão da API: recusado pelo banco (sem DELETE), e o lote inteiro é desfeito.
    const denied = await purgeAbandonedEnrollments({ db: harness.runtimeDb }).then(
      () => null,
      (error: unknown) => error,
    );
    expect((denied as DatabaseQueryError).code).toBe("PG_42501");
    expect((await factorRows(c.accountId)).map((row) => row.status)).toEqual(["pending"]);

    const report = await purgeAbandonedEnrollments({ db: harness.ownerDb, retentionDays: 30, batchSize: 1 });
    expect(report).toEqual({ retentionDays: 30, retiredPending: 1, deleted: 2 });
    expect(await factorRows(a.accountId)).toEqual([expect.objectContaining({ status: "active", confirmed: true })]);
    expect(await factorRows(b.accountId)).toEqual([expect.objectContaining({ status: "disabled", confirmed: true })]);
    expect(await factorRows(c.accountId)).toEqual([]);
    expect((await factorRows(d.accountId)).map((row) => row.status)).toEqual(["disabled", "pending"]);
    // Códigos e auditoria intactos; o fator ativo continua funcionando.
    expect(await codeCount(a.accountId)).toBe(10);
    expect(await codeCount(b.accountId)).toBe(10);
    expect((await harness.owner.query<{ n: number }>("SELECT count(*)::int AS n FROM iam.auth_events WHERE event LIKE 'mfa\\_%'")).rows[0]!.n).toBe(
      eventsBefore,
    );
    await service.useRecoveryCode(a.subject, { ip: IP, code: enrolledA.codes[0]! });
    // Nada mais a fazer; retenção abaixo do mínimo é recusada.
    expect(await purgeAbandonedEnrollments({ db: harness.ownerDb })).toEqual({ retentionDays: 30, retiredPending: 0, deleted: 0 });
    await expect(purgeAbandonedEnrollments({ db: harness.ownerDb, retentionDays: 6 })).rejects.toThrow(RangeError);
  });

  it("limite de recomeços no banco: 11 inícios passam (10 abandonados); o 12º é recusado sem mudar nada", async () => {
    const service = serviceFor(harness);
    const identity = await newIdentity(harness);
    let last = await service.startEnrollment(identity.subject, { ip: IP });
    for (let restart = 0; restart < 10; restart++) last = await service.startEnrollment(identity.subject, { ip: IP });
    const before = await factorRows(identity.accountId);
    expect(before.filter((row) => row.status === "disabled")).toHaveLength(10);
    const limited = await failure(service.startEnrollment(identity.subject, { ip: IP }), "rate_limited");
    expect(limited.rateLimitScope).toBe("mfa_enrollment");
    expect(limited.retryAfterMs).toBeGreaterThan(23 * 60 * 60_000);
    expect(await factorRows(identity.accountId)).toEqual(before);
    // O pendente atual não foi encerrado: confirma normalmente.
    await service.confirmEnrollment(identity.subject, { ip: IP, code: await codeAt(harness, decodeBase32(last.manualEntryKey.reveal())) });
  });
});
