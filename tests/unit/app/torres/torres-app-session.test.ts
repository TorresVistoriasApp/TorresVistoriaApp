import { describe, expect, it, vi } from "vitest";
import { toAppContexts, type TorresAppActions } from "@/app/torres/torres-app-contexts";
import { torresLoginSchema } from "@/app/torres/torres-login-schema";
import { loginSchema } from "@/core/auth/schemas/auth";
import type { TorresSessionView } from "@/core/auth/torres";
import { PrincipalType, UserRole } from "@/core/rbac/roles";
import type { TorresIdentity } from "@/infra/torres-api";

/** P1.5.3.2 — contextos do aplicativo preenchidos pela sessão Torres. */

const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
const ACCOUNT = "33333333-3333-4333-8333-333333333333";
const session: TorresSessionView = {
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: TENANT,
  role: UserRole.INSPECTOR,
  tenantSelectionRequired: false,
  mfaVerified: false,
  idleExpiresAt: "2026-12-16T20:00:00.000Z",
  absoluteExpiresAt: "2026-12-17T08:00:00.000Z",
};
const identity: TorresIdentity = {
  session: { id: "44444444-4444-4444-8444-444444444444" },
  account: { id: ACCOUNT, email: "conta@exemplo.test", name: null },
  tenant: { id: TENANT, displayName: "Empresa Alfa", role: UserRole.INSPECTOR },
};
const actions: TorresAppActions = { signIn: vi.fn(async () => {}), signOut: vi.fn(async () => {}), refreshProfile: vi.fn(async () => {}) };

describe("toAppContexts", () => {
  it("membro de empresa: conta, papel e empresa da sessão; o que a API não informa fica nulo", () => {
    const contexts = toAppContexts({ session, identity }, actions);
    expect(contexts.session).toEqual({
      session: { user: { id: ACCOUNT, email: "conta@exemplo.test" } },
      user: { id: ACCOUNT, email: "conta@exemplo.test" },
      loading: false,
    });
    expect(contexts.principal).toMatchObject({ principalType: PrincipalType.TENANT_MEMBER, isTenantMember: true, isPlatformAdmin: false });
    expect(contexts.user).toMatchObject({
      userId: ACCOUNT,
      tenantId: TENANT,
      role: UserRole.INSPECTOR,
      email: "conta@exemplo.test",
      fullName: null,
      avatarUrl: null,
      profile: null,
      isInspector: true,
      isSuperAdmin: false,
    });
    expect(contexts.tenant).toMatchObject({ tenantId: TENANT, company: { id: TENANT, trade_name: "Empresa Alfa" }, settings: null, plan: null });
    expect(Object.keys(contexts.tenant.company!)).toEqual(["id", "trade_name"]);
  });

  it("empresa sem nome: rótulo explícito", () => {
    const unnamed = { ...identity, tenant: { ...identity.tenant!, displayName: null } };
    expect(toAppContexts({ session, identity: unnamed }, actions).tenant.company?.trade_name).toBe("Empresa sem nome");
  });

  it("nome de outra empresa nunca é usado com a empresa da sessão", () => {
    const foreign = { ...identity, tenant: { ...identity.tenant!, id: OTHER } };
    expect(toAppContexts({ session, identity: foreign }, actions).tenant.company).toBeNull();
  });

  it("sem empresa escolhida: sem empresa nem papel", () => {
    const pending = { ...session, activeTenantId: null, role: null, tenantSelectionRequired: true };
    const contexts = toAppContexts({ session: pending, identity: { ...identity, tenant: null } }, actions);
    expect(contexts.user).toMatchObject({ tenantId: null, role: null, isSuperAdmin: false, isInspector: false });
    expect(contexts.tenant.company).toBeNull();
  });

  it("administrador da plataforma: sem empresa e sem papel de empresa", () => {
    const platform: TorresSessionView = { ...session, principalType: "PLATFORM_ADMIN", activeTenantId: null, role: null };
    const contexts = toAppContexts({ session: platform, identity: { ...identity, tenant: null } }, actions);
    expect(contexts.auth.isPlatformAdmin).toBe(true);
    expect(contexts.principal).toMatchObject({ principalType: PrincipalType.PLATFORM_ADMIN, isTenantMember: false });
    expect(contexts.user.role).toBeNull();
  });

  it("sem sessão: nenhum dado", () => {
    const contexts = toAppContexts(null, actions);
    expect(contexts.session).toEqual({ session: null, user: null, loading: false });
    expect(contexts.principal).toMatchObject({ resolution: { status: "anonymous" }, principalType: null, isTenantMember: false });
    expect(contexts.auth.isPlatformAdmin).toBe(false);
    expect(contexts.user).toMatchObject({ userId: null, tenantId: null, role: null, email: null });
    expect(contexts.tenant).toMatchObject({ tenantId: null, company: null });
  });

  it("MFA: nenhuma ação conclui ou dispensa a verificação", async () => {
    const { auth } = toAppContexts({ session, identity }, actions);
    await expect(auth.completeMfa("000000")).rejects.toThrow(/não está disponível/);
    // O segundo fator do login acontece antes da sessão (torres-mfa.test.ts).
    await expect(auth.completeMfaEnrollment()).rejects.toThrow(/não está disponível/);
    await expect(auth.resetPassword("a@exemplo.test")).rejects.toThrow(/não está disponível/);
  });
});

describe("torresLoginSchema", () => {
  const values = { email: "a@exemplo.test", acceptTerms: true };
  it("aceita qualquer senha não vazia (o backend decide); e-mail e termos como no aplicativo", () => {
    expect(torresLoginSchema.safeParse({ ...values, password: "frase simples" }).success).toBe(true);
    expect(torresLoginSchema.safeParse({ ...values, password: "" }).success).toBe(false);
    expect(torresLoginSchema.safeParse({ ...values, password: "x", acceptTerms: false }).success).toBe(false);
    expect(loginSchema.safeParse({ ...values, password: "frase simples" }).success).toBe(false); // fluxo Supabase inalterado
  });
});
