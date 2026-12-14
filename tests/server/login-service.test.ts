import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import { createAttemptKeys } from "../../server/src/modules/auth/login/attempt-keys.ts";
import {
  COUNT_LOGIN_ATTEMPTS_SQL,
  CREATE_LOGIN_SESSION_SQL,
  FIND_LOGIN_ACCOUNT_SQL,
  LOGOUT_SESSION_SQL,
  RECORD_LOGIN_FAILED_SQL,
  type LoginDb,
} from "../../server/src/modules/auth/login/login-repository.ts";
import {
  createLoginService,
  decideLoginIdentity,
  normalizeLoginEmail,
  type LoginInput,
  type LoginMfaChallenges,
} from "../../server/src/modules/auth/login/login-service.ts";
import { createPasswordHasher } from "../../server/src/modules/auth/password/password-hasher.ts";
import type { RuntimeEnv } from "../../server/src/config/env.ts";
import { generateSessionToken, hashSessionToken } from "../../server/src/modules/auth/session/session-token.ts";

/**
 * P1.4.1 — serviço de login/logout sem banco real: o banco é roteirizado
 * pelas constantes SQL do repositório (a semântica SQL é provada em
 * login.integration.test.ts). O hasher é o Argon2id REAL (política mínima),
 * espionado para contar verificações.
 */

const KEYS = createAttemptKeys(new Secret(Buffer.from("chave-ficticia-de-teste-hmac-login-p141")));
const CONFIG = loadConfig({ NODE_ENV: "test" });
const HASHING = { argon2id: { memoryKib: 19_456, passes: 2, parallelism: 1 }, maxConcurrency: 2, maxQueued: 32 };

interface FakeAccount {
  id: string;
  email: string;
  password_hash: string | null;
  password_algo: string | null;
  account_status: string;
  locked: boolean;
  platform_admin_status: string | null;
  has_active_membership: boolean;
  eligible_tenants: { tenantId: string; role: string }[];
  mfa_active?: boolean;
}

function scriptedDb() {
  const accounts: FakeAccount[] = [];
  const counters = new Map<string, number>();
  const failedEvents: { accountId: string | null; ipHash: Buffer }[] = [];
  const createdSessions: unknown[][] = [];
  const logouts: unknown[][] = [];
  const order: string[] = [];
  const state = { refuseCreate: false, logoutRevokes: true, rehashUpdates: 0 };

  const query = vi.fn(async (text: string, values: unknown[] = []) => {
    if (text === COUNT_LOGIN_ATTEMPTS_SQL) {
      order.push("count");
      const [emailKey, ipKey] = values as [Buffer, Buffer];
      const rows = [
        ["login_email", emailKey],
        ["login_ip", ipKey],
      ].map(([scope, key]) => {
        const id = `${String(scope)}:${(key as Buffer).toString("hex")}`;
        counters.set(id, (counters.get(id) ?? 0) + 1);
        return { scope, attempt_count: counters.get(id), retry_after_ms: "61000" };
      });
      return { rows, rowCount: 2 };
    }
    if (text === FIND_LOGIN_ACCOUNT_SQL) {
      order.push("find");
      // Mesma política do SQL: o parâmetro booleano marca o SUPER_ADMIN como não utilizável.
      if (typeof values[1] !== "boolean") throw new Error("FIND_LOGIN_ACCOUNT_SQL sem o parâmetro de MFA");
      const requireMfa = values[1];
      const found = accounts
        .filter((a) => a.email === values[0])
        .map((a) => ({ ...a, eligible_tenants: a.eligible_tenants.map((t) => ({ ...t, usable: t.role !== "SUPER_ADMIN" || !requireMfa })) }));
      return { rows: found, rowCount: found.length };
    }
    if (text === CREATE_LOGIN_SESSION_SQL) {
      order.push("create");
      createdSessions.push(values);
      if (state.refuseCreate) return { rows: [], rowCount: 0 };
      const now = Date.now();
      return {
        rows: [
          {
            id: randomUUID(),
            account_id: values[0],
            family_id: randomUUID(),
            principal_type: values[2],
            active_tenant_id: values[3],
            mfa_verified_at: null,
            created_at: new Date(now),
            last_seen_at: new Date(now),
            idle_expires_at: new Date(now + 1_800_000),
            absolute_expires_at: new Date(now + 43_200_000),
            revoked_at: null,
            revoked_reason: null,
            previous_revoked: values[6] ? 1 : 0,
            audit_count: 1,
          },
        ],
        rowCount: 1,
      };
    }
    if (text === RECORD_LOGIN_FAILED_SQL) {
      order.push("failed");
      failedEvents.push({ accountId: values[0] as string | null, ipHash: values[1] as Buffer });
      return { rows: [], rowCount: 1 };
    }
    if (text === LOGOUT_SESSION_SQL) {
      logouts.push(values);
      const n = state.logoutRevokes ? 1 : 0;
      return { rows: [{ revoked: n, audit_count: n }], rowCount: 1 };
    }
    if (/UPDATE iam\.accounts\s+SET password_hash/.test(text)) {
      state.rehashUpdates += 1;
      return { rows: [], rowCount: 1 };
    }
    throw new Error(`SQL inesperado: ${text.slice(0, 60)}`);
  });

  return { db: { query } as unknown as LoginDb, query, accounts, counters, failedEvents, createdSessions, logouts, order, state };
}

async function setup(
  options: { environment?: RuntimeEnv; limits?: { emailMax: number; ipMax: number }; hashing?: typeof HASHING; mfa?: LoginMfaChallenges | null } = {},
) {
  const fake = scriptedDb();
  const hasher = createPasswordHasher({ config: options.hashing ?? HASHING });
  const service = createLoginService({
    db: fake.db,
    hasher,
    keys: KEYS,
    sessionConfig: CONFIG.session,
    limits: { emailMax: 10, ipMax: 50, windowMs: 900_000, ...options.limits },
    environment: options.environment ?? "test",
    ...(options.mfa !== undefined ? { mfa: options.mfa } : {}),
  });
  // Espiões DEPOIS da criação (o hash fictício de pré-aquecimento não conta).
  await new Promise((resolve) => setTimeout(resolve, 0));
  const verify = vi.spyOn(hasher, "verify");

  async function account(overrides: Partial<FakeAccount> & { password?: string } = {}) {
    const { password = "senha-correta-123", ...rest } = overrides;
    const acc: FakeAccount = {
      id: randomUUID(),
      email: `conta-${randomUUID().slice(0, 8)}@exemplo.test`,
      password_hash: await hasher.hash(password),
      password_algo: "argon2id",
      account_status: "active",
      locked: false,
      platform_admin_status: null,
      has_active_membership: true,
      eligible_tenants: [{ tenantId: randomUUID(), role: "INSPECTOR" }],
      ...rest,
    };
    fake.accounts.push(acc);
    return acc;
  }
  const login = (input: Partial<LoginInput> & { email: string }) =>
    service.login({ product: "vistoria", password: "senha-correta-123", ip: "192.0.2.10", previousToken: null, ...input });

  return { fake, hasher, service, verify, account, login };
}

// ---------------------------------------------------------------------------

describe("normalizeLoginEmail (mesma política do banco)", () => {
  it.each([
    ["  Ana@Exemplo.TEST ", "ana@exemplo.test"],
    ["a@b", "a@b"],
  ])("%j → %j", (input, expected) => expect(normalizeLoginEmail(input)).toBe(expected));

  it.each([["@exemplo.test"], ["sem-arroba"], ["ab"], [`${"a".repeat(316)}@x.io`], [42], [null]])("%j → null", (input) => {
    expect(normalizeLoginEmail(input)).toBeNull();
  });
});

describe("decideLoginIdentity", () => {
  const T1 = { tenantId: "00000000-0000-4000-8000-0000000000b1", role: "INSPECTOR", usable: true };
  const T2 = { tenantId: "00000000-0000-4000-8000-0000000000b2", role: "SUPER_ADMIN", usable: true };
  const base = { platformAdminStatus: null, hasActiveMembership: true, eligibleTenants: [T1] };
  const off = { platformAdminRequiresMfa: false, superAdminRequiresMfa: false };
  const on = { platformAdminRequiresMfa: true, superAdminRequiresMfa: true };

  it("um vínculo elegível → TENANT_MEMBER com a empresa ativa e o papel", () => {
    expect(decideLoginIdentity(base, off)).toEqual({
      ok: true,
      identity: { principalType: "TENANT_MEMBER", activeTenantId: T1.tenantId, role: "INSPECTOR", tenantSelectionRequired: false },
    });
  });

  it("dois ou mais → TENANT_MEMBER sem empresa, seleção exigida", () => {
    expect(decideLoginIdentity({ ...base, eligibleTenants: [T1, T2] }, off)).toEqual({
      ok: true,
      identity: { principalType: "TENANT_MEMBER", activeTenantId: null, role: null, tenantSelectionRequired: true },
    });
  });

  it("nenhum elegível (vínculo suspenso ou empresa inativa) → no_eligible_membership", () => {
    expect(decideLoginIdentity({ ...base, eligibleTenants: [] }, off)).toEqual({ ok: false, reason: "no_eligible_membership" });
    expect(decideLoginIdentity({ ...base, hasActiveMembership: false, eligibleTenants: [] }, off)).toEqual({
      ok: false,
      reason: "no_eligible_membership",
    });
  });

  it("papel desconhecido nunca é aceito", () => {
    expect(decideLoginIdentity({ ...base, eligibleTenants: [{ ...T1, role: "MANAGER" }] }, off)).toEqual({
      ok: false,
      reason: "no_eligible_membership",
    });
  });

  it("administrador ativo sem vínculo: PLATFORM_ADMIN fora de production; recusado em production", () => {
    const admin = { platformAdminStatus: "active", hasActiveMembership: false, eligibleTenants: [] };
    expect(decideLoginIdentity(admin, off)).toMatchObject({ ok: true, identity: { principalType: "PLATFORM_ADMIN", activeTenantId: null } });
    expect(decideLoginIdentity(admin, on)).toEqual({ ok: false, reason: "platform_admin_mfa_required" });
  });

  it("administrador E vínculo ativo → identity_conflict (sem precedência), em qualquer ambiente", () => {
    const both = { platformAdminStatus: "active", hasActiveMembership: true, eligibleTenants: [T1] };
    expect(decideLoginIdentity(both, off)).toEqual({ ok: false, reason: "identity_conflict" });
    expect(decideLoginIdentity(both, on)).toEqual({ ok: false, reason: "identity_conflict" });
  });

  it("registro de administrador revogado não conta como administrador", () => {
    expect(decideLoginIdentity({ ...base, platformAdminStatus: "revoked" }, on)).toMatchObject({ ok: true, identity: { principalType: "TENANT_MEMBER" } });
  });
});

describe("login: credenciais e resposta genérica", () => {
  it("senha correta, um vínculo → sessão TENANT_MEMBER com a empresa ativa; nenhuma falha auditada", async () => {
    const { account, login, fake, verify } = await setup();
    const acc = await account();
    const result = await login({ email: acc.email });
    expect(result).toMatchObject({
      ok: true,
      identity: { principalType: "TENANT_MEMBER", activeTenantId: acc.eligible_tenants[0]!.tenantId, role: "INSPECTOR" },
      previousRevoked: false,
    });
    expect(verify).toHaveBeenCalledTimes(1);
    expect(fake.failedEvents).toHaveLength(0);
    const [accountId, tokenHash, principalType, tenantId, idle, absolute, previous, ipHash] = fake.createdSessions[0]!;
    expect({ accountId, principalType, tenantId, idle, absolute, previous }).toEqual({
      accountId: acc.id,
      principalType: "TENANT_MEMBER",
      tenantId: acc.eligible_tenants[0]!.tenantId,
      idle: CONFIG.session.products.vistoria.idleTimeoutMs,
      absolute: CONFIG.session.products.vistoria.absoluteTimeoutMs,
      previous: null,
    });
    // Só hashes chegam ao banco: o token em claro nunca.
    expect(Buffer.isBuffer(tokenHash) && tokenHash.length === 32).toBe(true);
    expect(ipHash).toEqual(KEYS.auditIp("192.0.2.10"));
    if (result.ok) expect(hashSessionToken(result.issued.token.reveal())).toEqual(tokenHash);
  });

  it("ordem: limites → conta → verificação → criação (nada de sessão antes da senha)", async () => {
    const { account, login, fake } = await setup();
    const acc = await account();
    await login({ email: acc.email });
    expect(fake.order).toEqual(["count", "find", "create"]);
  });

  it("e-mail com caixa/espaços diferente encontra a mesma conta", async () => {
    const { account, login } = await setup();
    const acc = await account();
    expect(await login({ email: `  ${acc.email.toUpperCase()} ` })).toMatchObject({ ok: true });
  });

  type Case = [string, (s: Awaited<ReturnType<typeof setup>>) => Promise<{ email: string; password?: string; accountId: string | null }>, string];
  const cases: Case[] = [
    ["conta inexistente", async () => ({ email: "ninguem@exemplo.test", accountId: null }), "account_not_found"],
    ["senha errada", async ({ account }) => { const a = await account(); return { email: a.email, password: "senha-errada-999", accountId: a.id }; }, "password_mismatch"],
    ["conta sem senha (convite pendente)", async ({ account }) => { const a = await account({ password_hash: null, password_algo: null }); return { email: a.email, accountId: a.id }; }, "no_password"],
    ["hash bcrypt legado (sem verificador nesta etapa)", async ({ account }) => { const a = await account({ password_hash: `$2b$10$${"a".repeat(53)}`, password_algo: "bcrypt" }); return { email: a.email, accountId: a.id }; }, "unusable_password_hash"],
    ["hash corrompido", async ({ account }) => { const a = await account({ password_hash: "lixo-que-nao-e-phc-nenhum", password_algo: "argon2id" }); return { email: a.email, accountId: a.id }; }, "unusable_password_hash"],
    ["conta desativada (senha certa)", async ({ account }) => { const a = await account({ account_status: "disabled" }); return { email: a.email, accountId: a.id }; }, "account_inactive"],
    ["conta locked (senha certa)", async ({ account }) => { const a = await account({ account_status: "locked" }); return { email: a.email, accountId: a.id }; }, "account_inactive"],
    ["locked_until no futuro (senha certa)", async ({ account }) => { const a = await account({ locked: true }); return { email: a.email, accountId: a.id }; }, "account_locked"],
    ["sem vínculo elegível (senha certa)", async ({ account }) => { const a = await account({ eligible_tenants: [] }); return { email: a.email, accountId: a.id }; }, "no_eligible_membership"],
    ["administrador e vínculo (senha certa)", async ({ account }) => { const a = await account({ platform_admin_status: "active" }); return { email: a.email, accountId: a.id }; }, "identity_conflict"],
    ["senha acima de 1024 bytes", async ({ account }) => { const a = await account(); return { email: a.email, password: "é".repeat(600), accountId: a.id }; }, "invalid_password"],
  ];

  it.each(cases)("%s → invalid_credentials (motivo só no resultado), 1 verificação Argon2id, login_failed auditado", async (_label, arrange, reason) => {
    const s = await setup();
    const { email, password, accountId } = await arrange(s);
    s.verify.mockClear();
    const result = await s.login({ email, ...(password ? { password } : {}) });
    expect(result).toEqual({ ok: false, kind: "invalid_credentials", reason });
    // Exatamente UMA verificação, sempre contra um PHC Argon2id (real ou fictício).
    expect(s.verify).toHaveBeenCalledTimes(1);
    const stored = s.verify.mock.calls[0]![1];
    expect(stored.algorithm).toBe("argon2id");
    expect(stored.hash).toMatch(/^\$argon2id\$/);
    // Nenhuma sessão criada; auditoria com a conta quando ela existe, nunca com o e-mail.
    expect(s.fake.createdSessions).toHaveLength(0);
    expect(s.fake.failedEvents).toEqual([{ accountId, ipHash: KEYS.auditIp("192.0.2.10") }]);
  });

  it("conta inexistente usa o hash FICTÍCIO (nunca o de outra conta), o mesmo em todas as tentativas", async () => {
    const s = await setup();
    const real = await s.account();
    s.verify.mockClear();
    await s.login({ email: "x1@exemplo.test" });
    await s.login({ email: "x2@exemplo.test" });
    const [first, second] = s.verify.mock.calls.map((call) => call[1].hash);
    expect(first).toBe(second);
    expect(first).not.toBe(real.password_hash);
  });

  it("sessão não criada (estado mudou entre leitura e escrita) → invalid_credentials auditado", async () => {
    const s = await setup();
    const acc = await s.account();
    s.fake.state.refuseCreate = true;
    expect(await s.login({ email: acc.email })).toEqual({ ok: false, kind: "invalid_credentials", reason: "session_not_created" });
    expect(s.fake.failedEvents).toHaveLength(1);
  });
});

describe("login: PLATFORM_ADMIN e MFA (D2)", () => {
  const admin = { platform_admin_status: "active", has_active_membership: false, eligible_tenants: [] };

  it("production: senha correta de administrador → recusado (sem sessão), resposta genérica, auditado", async () => {
    const s = await setup({ environment: "production" });
    const acc = await s.account(admin);
    expect(await s.login({ email: acc.email })).toEqual({ ok: false, kind: "invalid_credentials", reason: "platform_admin_mfa_required" });
    expect(s.fake.createdSessions).toHaveLength(0);
    expect(s.fake.failedEvents).toEqual([{ accountId: acc.id, ipHash: KEYS.auditIp("192.0.2.10") }]);
    // A senha foi verificada antes da recusa (o tempo não revela que é administrador).
    expect(s.verify).toHaveBeenCalledTimes(1);
  });

  it("production: senha ERRADA de administrador → password_mismatch (a recusa por MFA nunca vaza sem a senha)", async () => {
    const s = await setup({ environment: "production" });
    const acc = await s.account(admin);
    expect(await s.login({ email: acc.email, password: "errada-123" })).toMatchObject({ reason: "password_mismatch" });
  });

  it("fora de production: sessão PLATFORM_ADMIN sem empresa e sem MFA", async () => {
    const s = await setup({ environment: "development" });
    const acc = await s.account(admin);
    expect(await s.login({ email: acc.email })).toMatchObject({ ok: true, identity: { principalType: "PLATFORM_ADMIN", activeTenantId: null } });
    expect(s.fake.createdSessions[0]![2]).toBe("PLATFORM_ADMIN");
    expect(s.fake.createdSessions[0]![3]).toBeNull();
  });
});

describe("login: vários vínculos e sessão anterior", () => {
  it("dois vínculos elegíveis → sessão sem empresa ativa e seleção exigida", async () => {
    const s = await setup();
    const acc = await s.account({ eligible_tenants: [{ tenantId: randomUUID(), role: "INSPECTOR" }, { tenantId: randomUUID(), role: "SUPER_ADMIN" }] });
    expect(await s.login({ email: acc.email })).toMatchObject({ ok: true, identity: { tenantSelectionRequired: true, activeTenantId: null } });
    expect(s.fake.createdSessions[0]![3]).toBeNull();
  });

  it("cookie anterior bem formado → só o HASH vai ao banco (a reconferência de conta é do SQL)", async () => {
    const s = await setup();
    const acc = await s.account();
    const previous = generateSessionToken().reveal();
    expect(await s.login({ email: acc.email, previousToken: previous })).toMatchObject({ ok: true, previousRevoked: true });
    expect(s.fake.createdSessions[0]![6]).toEqual(hashSessionToken(previous));
  });

  it("cookie anterior malformado → ignorado (nenhum hash enviado)", async () => {
    const s = await setup();
    const acc = await s.account();
    await s.login({ email: acc.email, previousToken: "nao-e-token" });
    expect(s.fake.createdSessions[0]![6]).toBeNull();
  });

  it("falha de credencial nunca toca na sessão anterior", async () => {
    const s = await setup();
    const acc = await s.account();
    await s.login({ email: acc.email, password: "errada-xyz", previousToken: generateSessionToken().reveal() });
    expect(s.fake.createdSessions).toHaveLength(0);
  });
});

describe("login: limites por e-mail e por IP", () => {
  it("excedido o limite por e-mail → rate_limited ANTES de buscar a conta e de verificar a senha; sem auditoria", async () => {
    const s = await setup({ limits: { emailMax: 2, ipMax: 100 } });
    const acc = await s.account();
    await s.login({ email: acc.email, password: "errada-1" });
    await s.login({ email: acc.email, password: "errada-2" });
    s.verify.mockClear();
    s.fake.order.length = 0;
    const failedBefore = s.fake.failedEvents.length;
    // Mesmo com a senha CORRETA: o limite vem antes.
    expect(await s.login({ email: acc.email })).toEqual({ ok: false, kind: "rate_limited", scope: "login_email", retryAfterMs: 61_000 });
    expect(s.verify).not.toHaveBeenCalled();
    expect(s.fake.order).toEqual(["count"]);
    expect(s.fake.failedEvents).toHaveLength(failedBefore);
  });

  it("limite por e-mail usa o e-mail NORMALIZADO e vale também para conta inexistente", async () => {
    const s = await setup({ limits: { emailMax: 1, ipMax: 100 } });
    await s.login({ email: "Fantasma@Exemplo.test" });
    expect(await s.login({ email: " fantasma@exemplo.TEST" })).toMatchObject({ kind: "rate_limited", scope: "login_email" });
  });

  it("limite por IP vale entre e-mails diferentes; outro IP não é afetado", async () => {
    const s = await setup({ limits: { emailMax: 100, ipMax: 2 } });
    await s.login({ email: "a@exemplo.test", ip: "198.51.100.7" });
    await s.login({ email: "b@exemplo.test", ip: "198.51.100.7" });
    expect(await s.login({ email: "c@exemplo.test", ip: "198.51.100.7" })).toMatchObject({ kind: "rate_limited", scope: "login_ip" });
    expect(await s.login({ email: "c@exemplo.test", ip: "198.51.100.8" })).toMatchObject({ kind: "invalid_credentials" });
  });

  it("contadores recebem só HMACs (e-mail e IP nunca em claro)", async () => {
    const s = await setup();
    await s.login({ email: "ana@exemplo.test", ip: "192.0.2.99" });
    const [emailKey, ipKey, windowMs] = s.fake.query.mock.calls.find((call) => call[0] === COUNT_LOGIN_ATTEMPTS_SQL)![1] as [Buffer, Buffer, number];
    expect(emailKey).toEqual(KEYS.loginEmail("ana@exemplo.test"));
    expect(ipKey).toEqual(KEYS.loginIp("192.0.2.99"));
    expect(windowMs).toBe(900_000);
    const everything = JSON.stringify(s.fake.query.mock.calls);
    expect(everything).not.toContain("192.0.2.99");
  });
});

describe("login: sobrecarga e rehash", () => {
  it("hasher sem vaga → unavailable (503), sem auditoria de falha", async () => {
    const s = await setup();
    const acc = await s.account();
    s.verify.mockResolvedValueOnce({ ok: false, needsRehash: false, reason: "overloaded" });
    expect(await s.login({ email: acc.email })).toEqual({ ok: false, kind: "unavailable", reason: "password_hash_overloaded" });
    expect(s.fake.failedEvents).toHaveLength(0);
    expect(s.fake.createdSessions).toHaveLength(0);
  });

  it("hash com parâmetros mais fracos que a política atual → rehash após o login", async () => {
    const weak = createPasswordHasher({ config: HASHING });
    const s = await setup({ hashing: { ...HASHING, argon2id: { ...HASHING.argon2id, passes: 3 } } });
    const acc = await s.account({ password_hash: await weak.hash("senha-correta-123") });
    expect(await s.login({ email: acc.email })).toMatchObject({ ok: true, rehash: "updated" });
    expect(s.fake.state.rehashUpdates).toBe(1);
  });
});

describe("logout (serviço)", () => {
  it("token bem formado → revoga pelo hash, só tipos do produto", async () => {
    const s = await setup();
    const token = generateSessionToken().reveal();
    expect(await s.service.logout("vistoria", token)).toBe(true);
    expect(s.fake.logouts[0]).toEqual([hashSessionToken(token), ["PLATFORM_ADMIN", "TENANT_MEMBER", "PENDING_INSPECTOR"]]);
  });

  it("token malformado → false sem consultar o banco; sessão já inexistente → false", async () => {
    const s = await setup();
    expect(await s.service.logout("vistoria", "x")).toBe(false);
    expect(s.fake.logouts).toHaveLength(0);
    s.fake.state.logoutRevokes = false;
    expect(await s.service.logout("vistoria", generateSessionToken().reveal())).toBe(false);
  });
});

describe("SQL do login", () => {
  it.each([
    ["COUNT_LOGIN_ATTEMPTS_SQL", COUNT_LOGIN_ATTEMPTS_SQL],
    ["FIND_LOGIN_ACCOUNT_SQL", FIND_LOGIN_ACCOUNT_SQL],
    ["CREATE_LOGIN_SESSION_SQL", CREATE_LOGIN_SESSION_SQL],
    ["RECORD_LOGIN_FAILED_SQL", RECORD_LOGIN_FAILED_SQL],
    ["LOGOUT_SESSION_SQL", LOGOUT_SESSION_SQL],
  ])("%s: uma instrução aceita pelo guarda do pool", (_name, sql) => {
    expect(inspectStatement(sql, "pool")).toBeNull();
  });

  it("revogação da sessão anterior exige a MESMA conta e só ocorre se a nova sessão foi criada", () => {
    expect(CREATE_LOGIN_SESSION_SQL).toMatch(/p\.account_id = \$1/);
    expect(CREATE_LOGIN_SESSION_SQL).toMatch(/EXISTS \(SELECT 1 FROM created\)/);
    expect(CREATE_LOGIN_SESSION_SQL).toMatch(/revoked_reason = 'rotated'/);
  });

  it("login_failed não grava motivo, e-mail nem empresa", () => {
    expect(RECORD_LOGIN_FAILED_SQL).toMatch(/\(account_id, event, ip_hash\)/);
  });
});

describe("login: SUPER_ADMIN sem MFA em production (B2, P1.4.3.0.1)", () => {
  const sa = () => ({ tenantId: randomUUID(), role: "SUPER_ADMIN" });
  const ins = () => ({ tenantId: randomUUID(), role: "INSPECTOR" });

  it("só SUPER_ADMIN, senha CORRETA → invalid_credentials (super_admin_mfa_required), sem sessão, login_failed, senha verificada antes", async () => {
    const s = await setup({ environment: "production" });
    const acc = await s.account({ eligible_tenants: [sa()] });
    expect(await s.login({ email: acc.email })).toEqual({ ok: false, kind: "invalid_credentials", reason: "super_admin_mfa_required" });
    expect(s.fake.createdSessions).toHaveLength(0);
    expect(s.fake.failedEvents).toEqual([{ accountId: acc.id, ipHash: KEYS.auditIp("192.0.2.10") }]);
    expect(s.verify).toHaveBeenCalledTimes(1);
  });

  it("só SUPER_ADMIN, senha ERRADA → password_mismatch (o bloqueio por papel nunca aparece sem a senha)", async () => {
    const s = await setup({ environment: "production" });
    const acc = await s.account({ eligible_tenants: [sa()] });
    expect(await s.login({ email: acc.email, password: "errada-123" })).toMatchObject({ reason: "password_mismatch" });
  });

  it("SUPER_ADMIN + um INSPECTOR → sessão com a empresa INSPECTOR; política repassada ao SQL", async () => {
    const s = await setup({ environment: "production" });
    const inspector = ins();
    const acc = await s.account({ eligible_tenants: [sa(), inspector] });
    expect(await s.login({ email: acc.email })).toMatchObject({
      ok: true,
      identity: { principalType: "TENANT_MEMBER", activeTenantId: inspector.tenantId, role: "INSPECTOR", tenantSelectionRequired: false },
    });
    const values = s.fake.createdSessions[0]!;
    expect(values[3]).toBe(inspector.tenantId);
    expect([values[8], values[9]]).toEqual([true, true]);
    const find = s.fake.query.mock.calls.find((call) => call[0] === FIND_LOGIN_ACCOUNT_SQL)!;
    expect((find[1] as unknown[])[1]).toBe(true);
  });

  it("dois INSPECTOR + um SUPER_ADMIN → seleção exigida, sem empresa ativa", async () => {
    const s = await setup({ environment: "production" });
    const acc = await s.account({ eligible_tenants: [ins(), sa(), ins()] });
    expect(await s.login({ email: acc.email })).toMatchObject({ ok: true, identity: { tenantSelectionRequired: true, activeTenantId: null } });
    expect(s.fake.createdSessions[0]![3]).toBeNull();
  });

  it("test: só SUPER_ADMIN continua entrando (comportamento anterior); booleanos falsos no SQL", async () => {
    const s = await setup({ environment: "test" });
    const only = sa();
    const acc = await s.account({ eligible_tenants: [only] });
    expect(await s.login({ email: acc.email })).toMatchObject({ ok: true, identity: { activeTenantId: only.tenantId, role: "SUPER_ADMIN" } });
    expect([s.fake.createdSessions[0]![8], s.fake.createdSessions[0]![9]]).toEqual([false, false]);
  });
});

describe("login: conta com MFA ativo (P1.5.2.4)", () => {
  const challengeToken = "M".repeat(43);
  const mfaStub = (available = true) => {
    const issueChallenge = vi.fn(async () => ({ token: new Secret(challengeToken), expiresAt: new Date(Date.now() + 300_000) }));
    return { service: { available, issueChallenge } satisfies LoginMfaChallenges, issueChallenge };
  };

  it("senha certa → mfa_required com desafio, SEM sessão nem login_succeeded; IP e user-agent repassados", async () => {
    const mfa = mfaStub();
    const s = await setup({ mfa: mfa.service });
    const acc = await s.account({ mfa_active: true });
    const result = await s.login({ email: acc.email, userAgent: "Navegador/1.0" });
    expect(result).toMatchObject({ ok: false, kind: "mfa_required", challenge: { token: expect.any(Secret) } });
    expect(mfa.issueChallenge).toHaveBeenCalledWith({ accountId: acc.id, ip: "192.0.2.10", userAgent: "Navegador/1.0" });
    expect(s.fake.createdSessions).toHaveLength(0);
    expect(s.fake.failedEvents).toHaveLength(0);
  });

  it("SUPER_ADMIN em production com MFA ativo → desafio (o MFA será conferido antes da sessão)", async () => {
    const mfa = mfaStub();
    const s = await setup({ mfa: mfa.service, environment: "production" });
    const acc = await s.account({ mfa_active: true, eligible_tenants: [{ tenantId: randomUUID(), role: "SUPER_ADMIN" }] });
    expect(await s.login({ email: acc.email })).toMatchObject({ kind: "mfa_required" });
    expect(s.fake.createdSessions).toHaveLength(0);
  });

  it("senha ERRADA com MFA ativo → invalid_credentials (password_mismatch), nenhum desafio emitido", async () => {
    const mfa = mfaStub();
    const s = await setup({ mfa: mfa.service });
    const acc = await s.account({ mfa_active: true });
    expect(await s.login({ email: acc.email, password: "senha-errada-000" })).toMatchObject({ kind: "invalid_credentials", reason: "password_mismatch" });
    expect(mfa.issueChallenge).not.toHaveBeenCalled();
    expect(s.fake.failedEvents).toHaveLength(1);
  });

  it("conta inativa ou sem vínculo com MFA ativo → falha genérica antes do desafio", async () => {
    const mfa = mfaStub();
    const s = await setup({ mfa: mfa.service });
    const inactive = await s.account({ mfa_active: true, account_status: "disabled" });
    expect(await s.login({ email: inactive.email })).toMatchObject({ kind: "invalid_credentials" });
    const orphan = await s.account({ mfa_active: true, has_active_membership: false, eligible_tenants: [] });
    expect(await s.login({ email: orphan.email })).toMatchObject({ kind: "invalid_credentials" });
    expect(mfa.issueChallenge).not.toHaveBeenCalled();
  });

  it("MFA ativo sem serviço ou sem chaves → unavailable (nunca entra só com a senha)", async () => {
    for (const mfa of [null, mfaStub(false).service]) {
      const s = await setup({ mfa });
      const acc = await s.account({ mfa_active: true });
      expect(await s.login({ email: acc.email })).toEqual({ ok: false, kind: "unavailable", reason: "mfa_unavailable" });
      expect(s.fake.createdSessions).toHaveLength(0);
    }
  });

  it("conta SEM MFA continua com o fluxo anterior (sessão direta), mesmo com o serviço de MFA ligado", async () => {
    const mfa = mfaStub();
    const s = await setup({ mfa: mfa.service });
    const acc = await s.account();
    expect(await s.login({ email: acc.email })).toMatchObject({ ok: true });
    expect(mfa.issueChallenge).not.toHaveBeenCalled();
  });
});
