import { describe, expect, it, vi } from "vitest";
import type { QueryResult } from "../../server/src/infra/database/postgres.ts";
import {
  LOAD_PRINCIPAL_SQL,
  createPrincipalLoader,
  decidePrincipal,
  principalPolicyFor,
  type PrincipalDb,
  type PrincipalFactsRow,
} from "../../server/src/modules/auth/principal/load-principal.ts";
import type { SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";

/**
 * P1.4.1 (decisão D2) — PLATFORM_ADMIN sem MFA verificado não é identidade em
 * NODE_ENV=production, no carregamento do principal (não só no login). A
 * política vem só do ambiente; nenhuma variável a desliga.
 */

const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";
const SESSION = "00000000-0000-4000-8000-0000000000c1";
const TENANT = "00000000-0000-4000-8000-0000000000b1";

const adminSession = (overrides: Partial<SessionPrincipal> = {}): SessionPrincipal => ({
  sessionId: SESSION,
  accountId: ACCOUNT,
  familyId: "00000000-0000-4000-8000-0000000000f1",
  product: "vistoria",
  principalType: "PLATFORM_ADMIN",
  activeTenantId: null,
  tenantMembershipVerified: false,
  mfaVerifiedAt: null,
  idleExpiresAt: new Date(Date.now() + 60_000),
  absoluteExpiresAt: new Date(Date.now() + 3_600_000),
  ...overrides,
});

const adminFacts = (overrides: Partial<PrincipalFactsRow> = {}): PrincipalFactsRow => ({
  principal_type: "PLATFORM_ADMIN",
  active_tenant_id: null,
  mfa_verified_at: null,
  session_active: true,
  account_status: "active",
  platform_admin_status: "active",
  has_active_membership: false,
  membership_id: null,
  membership_role: null,
  membership_status: null,
  tenant_id: null,
  tenant_status: null,
  ...overrides,
});

const memberFacts = (overrides: Partial<PrincipalFactsRow> = {}): PrincipalFactsRow => ({
  ...adminFacts(),
  principal_type: "TENANT_MEMBER",
  active_tenant_id: TENANT,
  platform_admin_status: null,
  has_active_membership: true,
  membership_id: "00000000-0000-4000-8000-0000000000d1",
  membership_role: "SUPER_ADMIN",
  membership_status: "active",
  tenant_id: TENANT,
  tenant_status: "active",
  ...overrides,
});

const PRODUCTION = principalPolicyFor("production");

describe("política por ambiente", () => {
  it("só production exige MFA de PLATFORM_ADMIN e de SUPER_ADMIN (P1.4.3.0.1); a política é congelada", () => {
    expect(principalPolicyFor("production")).toEqual({ platformAdminRequiresMfa: true, superAdminRequiresMfa: true });
    expect(principalPolicyFor("development")).toEqual({ platformAdminRequiresMfa: false, superAdminRequiresMfa: false });
    expect(principalPolicyFor("test")).toEqual({ platformAdminRequiresMfa: false, superAdminRequiresMfa: false });
    expect(Object.isFrozen(PRODUCTION)).toBe(true);
  });

  it("o mfa_verified_at é relido da sessão na MESMA instrução do principal", () => {
    expect(LOAD_PRINCIPAL_SQL).toMatch(/s\.mfa_verified_at/);
  });
});

describe("decidePrincipal com MFA (production)", () => {
  it("PLATFORM_ADMIN ativo sem MFA → mfa_required", () => {
    expect(decidePrincipal(adminSession(), adminFacts(), PRODUCTION)).toEqual({ ok: false, reason: "mfa_required" });
  });

  it("PLATFORM_ADMIN ativo com MFA verificado (no banco) → identidade concedida", () => {
    const verified = new Date();
    expect(decidePrincipal(adminSession({ mfaVerifiedAt: verified }), adminFacts({ mfa_verified_at: verified }), PRODUCTION)).toEqual({
      ok: true,
      principal: { type: "PLATFORM_ADMIN", accountId: ACCOUNT, sessionId: SESSION },
    });
  });

  it("vale o valor do BANCO, não o da sessão entregue pelo serviço", () => {
    // Sessão em memória diz "verificado", banco diz que não: recusa.
    expect(decidePrincipal(adminSession({ mfaVerifiedAt: new Date() }), adminFacts({ mfa_verified_at: null }), PRODUCTION)).toEqual({
      ok: false,
      reason: "mfa_required",
    });
  });

  it("fatos sem a coluna (formato antigo) contam como NÃO verificado", () => {
    const { mfa_verified_at: _omit, ...legacy } = adminFacts();
    expect(decidePrincipal(adminSession(), legacy as PrincipalFactsRow, PRODUCTION)).toEqual({ ok: false, reason: "mfa_required" });
  });

  it("sem política informada: a mais restritiva (falha fechada)", () => {
    expect(decidePrincipal(adminSession(), adminFacts())).toEqual({ ok: false, reason: "mfa_required" });
  });

  it("fora de production: comportamento anterior (administrador sem MFA aceito)", () => {
    expect(decidePrincipal(adminSession(), adminFacts(), principalPolicyFor("development"))).toMatchObject({ ok: true });
  });

  // P1.4.3.0.1 (B2): antes este caso usava SUPER_ADMIN; agora só o INSPECTOR é "usuário comum".
  it("INSPECTOR não é afetado pela regra (usuários comuns entram só com senha)", () => {
    expect(
      decidePrincipal({ ...adminSession(), principalType: "TENANT_MEMBER", activeTenantId: TENANT }, memberFacts({ membership_role: "INSPECTOR" }), PRODUCTION),
    ).toMatchObject({ ok: true, principal: { type: "TENANT_MEMBER", role: "INSPECTOR" } });
  });

  it("as recusas anteriores continuam valendo antes do MFA (conflito, registro revogado)", () => {
    expect(decidePrincipal(adminSession(), adminFacts({ has_active_membership: true }), PRODUCTION)).toEqual({
      ok: false,
      reason: "identity_conflict",
    });
    expect(decidePrincipal(adminSession(), adminFacts({ platform_admin_status: "revoked" }), PRODUCTION)).toEqual({
      ok: false,
      reason: "not_platform_admin",
    });
  });
});

describe("createPrincipalLoader aplica a política do ambiente", () => {
  const dbReturning = (row: PrincipalFactsRow): PrincipalDb => ({
    query: vi.fn(async () => ({ rows: [row], rowCount: 1 }) as unknown as QueryResult<never>),
  }) as unknown as PrincipalDb;

  it("production: sessão de administrador sem MFA (inclusive inserida fora do login) → mfa_required", async () => {
    const loader = createPrincipalLoader({ db: dbReturning(adminFacts()), environment: "production" });
    expect(await loader.loadPrincipal(adminSession())).toEqual({ ok: false, reason: "mfa_required" });
  });

  it("production com MFA no banco → concedido; test sem MFA → concedido", async () => {
    const verified = new Date();
    const prod = createPrincipalLoader({ db: dbReturning(adminFacts({ mfa_verified_at: verified })), environment: "production" });
    expect(await prod.loadPrincipal(adminSession({ mfaVerifiedAt: verified }))).toMatchObject({ ok: true });
    const test = createPrincipalLoader({ db: dbReturning(adminFacts()), environment: "test" });
    expect(await test.loadPrincipal(adminSession())).toMatchObject({ ok: true });
  });
});
