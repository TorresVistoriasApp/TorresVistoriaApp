import { describe, expect, it, vi } from "vitest";
import { loadConfig, type RuntimeEnv } from "../../server/src/config/env.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import {
  CREATE_LOGIN_SESSION_SQL,
  FIND_LOGIN_ACCOUNT_SQL,
  createLoginSession,
  findLoginAccount,
  type LoginDb,
} from "../../server/src/modules/auth/login/login-repository.ts";
import { decideLoginIdentity } from "../../server/src/modules/auth/login/login-service.ts";
import {
  decidePrincipal,
  isVerifiedMfaTimestamp,
  principalPolicyFor,
  roleRequiresMfa,
  type PrincipalFactsRow,
} from "../../server/src/modules/auth/principal/load-principal.ts";
import {
  LIST_SELECTABLE_TENANTS_SQL,
  SWITCH_ACTIVE_TENANT_SQL,
  listSelectableTenants,
  switchActiveTenant,
} from "../../server/src/modules/auth/session/active-tenant-repository.ts";
import type { SessionDb } from "../../server/src/modules/auth/session/session-repository.ts";
import { createSessionService, type SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";

/**
 * P1.4.3.0.1 (decisão B2) — em NODE_ENV=production, vínculo SUPER_ADMIN só é
 * utilizável por sessão com `mfa_verified_at` (relido do banco). Unidade:
 * decisão do principal, decisão do login, textos SQL e repasse da política.
 */

const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";
const SESSION = "00000000-0000-4000-8000-0000000000c1";
const TENANT = "00000000-0000-4000-8000-0000000000b1";
const PRODUCTION = principalPolicyFor("production");
const TEST = principalPolicyFor("test");
const flat = (sql: string) => sql.replace(/\s+/g, " ");

const session = (overrides: Partial<SessionPrincipal> = {}): SessionPrincipal => ({
  sessionId: SESSION,
  accountId: ACCOUNT,
  familyId: "00000000-0000-4000-8000-0000000000f1",
  product: "vistoria",
  principalType: "TENANT_MEMBER",
  activeTenantId: TENANT,
  tenantMembershipVerified: false,
  mfaVerifiedAt: null,
  idleExpiresAt: new Date(Date.now() + 60_000),
  absoluteExpiresAt: new Date(Date.now() + 3_600_000),
  ...overrides,
});

const facts = (overrides: Partial<PrincipalFactsRow> = {}): PrincipalFactsRow => ({
  principal_type: "TENANT_MEMBER",
  active_tenant_id: TENANT,
  mfa_verified_at: null,
  session_active: true,
  account_status: "active",
  platform_admin_status: null,
  has_active_membership: true,
  membership_id: "00000000-0000-4000-8000-0000000000d1",
  membership_role: "SUPER_ADMIN",
  membership_status: "active",
  tenant_id: TENANT,
  tenant_status: "active",
  ...overrides,
});

describe("política e auxiliares", () => {
  it("só production exige MFA de SUPER_ADMIN; INSPECTOR nunca", () => {
    expect(PRODUCTION.superAdminRequiresMfa).toBe(true);
    expect(principalPolicyFor("development").superAdminRequiresMfa).toBe(false);
    expect(TEST.superAdminRequiresMfa).toBe(false);
    expect(roleRequiresMfa("SUPER_ADMIN", PRODUCTION)).toBe(true);
    expect(roleRequiresMfa("INSPECTOR", PRODUCTION)).toBe(false);
    expect(roleRequiresMfa("SUPER_ADMIN", TEST)).toBe(false);
  });

  it("MFA verificado = Date válida; Invalid Date, texto, número e nulo não contam", () => {
    expect(isVerifiedMfaTimestamp(new Date())).toBe(true);
    for (const value of [new Date("x"), "2026-12-06T00:00:00Z", Date.now(), null, undefined, {}]) {
      expect(isVerifiedMfaTimestamp(value), String(value)).toBe(false);
    }
  });
});

describe("decidePrincipal — SUPER_ADMIN (B2)", () => {
  it("production + SUPER_ADMIN sem MFA → mfa_required", () => {
    expect(decidePrincipal(session(), facts(), PRODUCTION)).toEqual({ ok: false, reason: "mfa_required" });
  });

  it("production + SUPER_ADMIN com MFA válido no banco → concedido", () => {
    const verified = new Date();
    expect(decidePrincipal(session({ mfaVerifiedAt: verified }), facts({ mfa_verified_at: verified }), PRODUCTION)).toMatchObject({
      ok: true,
      principal: { type: "TENANT_MEMBER", role: "SUPER_ADMIN", tenantId: TENANT },
    });
  });

  it("production + SUPER_ADMIN com data inválida no banco → mfa_required", () => {
    expect(decidePrincipal(session(), facts({ mfa_verified_at: new Date("inválida") }), PRODUCTION)).toEqual({ ok: false, reason: "mfa_required" });
  });

  it("vale o MFA dos FATOS do banco, nunca o do objeto de sessão em memória", () => {
    expect(decidePrincipal(session({ mfaVerifiedAt: new Date() }), facts({ mfa_verified_at: null }), PRODUCTION)).toEqual({
      ok: false,
      reason: "mfa_required",
    });
  });

  it("production + INSPECTOR sem MFA → concedido (sem mudança)", () => {
    expect(decidePrincipal(session(), facts({ membership_role: "INSPECTOR" }), PRODUCTION)).toMatchObject({
      ok: true,
      principal: { role: "INSPECTOR" },
    });
  });

  it.each(["development", "test"] as const)("%s + SUPER_ADMIN sem MFA → comportamento anterior (concedido)", (env: RuntimeEnv) => {
    expect(decidePrincipal(session(), facts(), principalPolicyFor(env))).toMatchObject({ ok: true, principal: { role: "SUPER_ADMIN" } });
  });

  it("sem política informada: restritiva (SUPER_ADMIN sem MFA recusado)", () => {
    expect(decidePrincipal(session(), facts())).toEqual({ ok: false, reason: "mfa_required" });
  });

  it("as recusas anteriores continuam valendo antes do MFA (vínculo, empresa, papel)", () => {
    expect(decidePrincipal(session(), facts({ membership_status: "suspended" }), PRODUCTION)).toEqual({ ok: false, reason: "membership_inactive" });
    expect(decidePrincipal(session(), facts({ tenant_status: "canceled" }), PRODUCTION)).toEqual({ ok: false, reason: "tenant_inactive" });
    expect(decidePrincipal(session(), facts({ membership_role: "MANAGER" }), PRODUCTION)).toEqual({ ok: false, reason: "unknown_role" });
  });
});

describe("decideLoginIdentity — empresas utilizáveis (B2 + D1)", () => {
  const ins = (n: number, usable = true) => ({ tenantId: `00000000-0000-4000-8000-00000000010${n}`, role: "INSPECTOR", usable });
  const sa = (n: number, usable: boolean) => ({ tenantId: `00000000-0000-4000-8000-00000000020${n}`, role: "SUPER_ADMIN", usable });
  const member = (eligibleTenants: { tenantId: string; role: string; usable: boolean }[]) => ({
    platformAdminStatus: null,
    hasActiveMembership: eligibleTenants.length > 0,
    eligibleTenants,
  });

  it("production: só SUPER_ADMIN → recusado com super_admin_mfa_required (motivo só interno)", () => {
    expect(decideLoginIdentity(member([sa(1, false)]), PRODUCTION)).toEqual({ ok: false, reason: "super_admin_mfa_required" });
    expect(decideLoginIdentity(member([sa(1, false), sa(2, false)]), PRODUCTION)).toEqual({ ok: false, reason: "super_admin_mfa_required" });
  });

  it("production: SUPER_ADMIN + um INSPECTOR → seleciona o INSPECTOR automaticamente (D1)", () => {
    expect(decideLoginIdentity(member([sa(1, false), ins(1)]), PRODUCTION)).toEqual({
      ok: true,
      identity: { principalType: "TENANT_MEMBER", activeTenantId: ins(1).tenantId, role: "INSPECTOR", tenantSelectionRequired: false },
    });
  });

  it("production: dois INSPECTOR + um SUPER_ADMIN → seleção exigida (o SUPER_ADMIN não conta)", () => {
    expect(decideLoginIdentity(member([ins(1), sa(1, false), ins(2)]), PRODUCTION)).toEqual({
      ok: true,
      identity: { principalType: "TENANT_MEMBER", activeTenantId: null, role: null, tenantSelectionRequired: true },
    });
  });

  it("production: mesmo se o SQL marcasse o SUPER_ADMIN como utilizável, a política o exclui (dupla verificação)", () => {
    expect(decideLoginIdentity(member([sa(1, true)]), PRODUCTION)).toEqual({ ok: false, reason: "super_admin_mfa_required" });
    expect(decideLoginIdentity(member([sa(1, true), ins(1)]), PRODUCTION)).toMatchObject({ ok: true, identity: { activeTenantId: ins(1).tenantId } });
  });

  it("qualquer ambiente: empresa marcada pelo SQL como não utilizável nunca é usada", () => {
    expect(decideLoginIdentity(member([ins(1, false)]), TEST)).toEqual({ ok: false, reason: "super_admin_mfa_required" });
  });

  it("test: comportamento anterior (SUPER_ADMIN utilizável; seleção quando há dois)", () => {
    expect(decideLoginIdentity(member([sa(1, true)]), TEST)).toMatchObject({ ok: true, identity: { role: "SUPER_ADMIN", activeTenantId: sa(1, true).tenantId } });
    expect(decideLoginIdentity(member([sa(1, true), ins(1)]), TEST)).toMatchObject({ ok: true, identity: { tenantSelectionRequired: true } });
  });

  it("sem vínculo nenhum continua no_eligible_membership", () => {
    expect(decideLoginIdentity(member([]), PRODUCTION)).toEqual({ ok: false, reason: "no_eligible_membership" });
  });
});

describe("SQL: a regra está DENTRO das instruções", () => {
  it("listagem: sessão por id E conta; condição de MFA com parâmetro booleano", () => {
    const sql = flat(LIST_SELECTABLE_TENANTS_SQL);
    expect(sql).toContain("WHERE s.id = $1 AND s.account_id = $2");
    expect(sql).toContain("JOIN iam.memberships m ON m.account_id = s.account_id");
    expect(sql).toContain("(m.role <> 'SUPER_ADMIN' OR NOT $3::boolean OR s.mfa_verified_at IS NOT NULL)");
  });

  it("troca: condição de MFA sobre a PRÓPRIA sessão atualizada (s, linha de $1)", () => {
    const sql = flat(SWITCH_ACTIVE_TENANT_SQL);
    expect(sql).toContain("UPDATE iam.sessions AS s");
    expect(sql).toContain("WHERE s.id = $1");
    expect(sql).toContain("(m.role <> 'SUPER_ADMIN' OR NOT $5::boolean OR s.mfa_verified_at IS NOT NULL)");
  });

  it("login: utilizável marcado no SQL; reconferência atômica no CTE eligible", () => {
    expect(flat(FIND_LOGIN_ACCOUNT_SQL)).toContain("'usable', (m.role <> 'SUPER_ADMIN' OR NOT $2::boolean)");
    const create = flat(CREATE_LOGIN_SESSION_SQL);
    expect(create.match(/\(m\.role <> 'SUPER_ADMIN' OR NOT \$9::boolean\)/g)).toHaveLength(2);
    expect(create).toContain("AND NOT $10::boolean");
  });

  it.each([
    ["LIST_SELECTABLE_TENANTS_SQL", LIST_SELECTABLE_TENANTS_SQL],
    ["SWITCH_ACTIVE_TENANT_SQL", SWITCH_ACTIVE_TENANT_SQL],
    ["FIND_LOGIN_ACCOUNT_SQL", FIND_LOGIN_ACCOUNT_SQL],
    ["CREATE_LOGIN_SESSION_SQL", CREATE_LOGIN_SESSION_SQL],
  ])("%s continua aceito pelo guarda de SQL do pool", (_name, sql) => {
    expect(inspectStatement(sql, "pool")).toBeNull();
  });
});

describe("repositórios: sem política explícita, nada chega ao banco", () => {
  const db = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) };

  it("listSelectableTenants / switchActiveTenant / findLoginAccount / createLoginSession recusam sem o booleano", async () => {
    const missing = undefined as unknown as boolean;
    await expect(listSelectableTenants(db as unknown as SessionDb, { sessionId: SESSION, accountId: ACCOUNT, superAdminRequiresMfa: missing })).rejects.toThrow(
      TypeError,
    );
    await expect(
      switchActiveTenant(db as unknown as SessionDb, {
        sessionId: SESSION,
        tenantId: TENANT,
        newTokenHash: Buffer.alloc(32),
        idleTimeoutMs: 1,
        superAdminRequiresMfa: missing,
      }),
    ).rejects.toThrow(TypeError);
    await expect(findLoginAccount(db as unknown as LoginDb, "a@b.c", { superAdminRequiresMfa: missing })).rejects.toThrow(TypeError);
    await expect(
      createLoginSession(db as unknown as LoginDb, {
        accountId: ACCOUNT,
        tokenHash: Buffer.alloc(32),
        principalType: "TENANT_MEMBER",
        activeTenantId: TENANT,
        idleTimeoutMs: 1,
        absoluteTimeoutMs: 2,
        previousTokenHash: null,
        ipHash: Buffer.alloc(32),
        superAdminRequiresMfa: true,
        platformAdminRequiresMfa: missing,
      }),
    ).rejects.toThrow(TypeError);
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe("serviço de sessão repassa a política do ambiente", () => {
  const config = loadConfig({ NODE_ENV: "test" }).session;

  function capture() {
    const calls: { text: string; values: unknown[] }[] = [];
    const db = {
      query: vi.fn(async (text: string, values: unknown[] = []) => {
        calls.push({ text, values });
        return { rows: [], rowCount: 0 };
      }),
    } as unknown as SessionDb;
    return { db, calls };
  }

  it.each([
    ["production", true],
    ["development", false],
    ["test", false],
  ] as const)("%s → booleano %s na listagem e na troca", async (environment, expected) => {
    const { db, calls } = capture();
    const service = createSessionService({ db, config, environment });
    await service.listSelectableTenants(session());
    await service.switchActiveTenant(session(), TENANT);
    const list = calls.find((call) => call.text === LIST_SELECTABLE_TENANTS_SQL)!;
    const swap = calls.find((call) => call.text === SWITCH_ACTIVE_TENANT_SQL)!;
    expect(list.values).toEqual([SESSION, ACCOUNT, expected]);
    expect(swap.values[4]).toBe(expected);
  });

  it("sem ambiente (chamada sem tipagem) → erro na criação, nenhuma política implícita", () => {
    const { db } = capture();
    expect(() => createSessionService({ db, config } as unknown as Parameters<typeof createSessionService>[0])).toThrow(/environment/);
    expect(() =>
      createSessionService({ db, config, environment: "staging" } as unknown as Parameters<typeof createSessionService>[0]),
    ).toThrow(/environment/);
  });
});
