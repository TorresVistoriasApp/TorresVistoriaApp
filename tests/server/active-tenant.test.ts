import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { requireSession } from "../../server/src/modules/auth/auth-plugin.ts";
import * as activeTenant from "../../server/src/modules/auth/session/active-tenant-repository.ts";
import * as sessionRepository from "../../server/src/modules/auth/session/session-repository.ts";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service.ts";
import { hashSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.3.6.1 — seleção e troca da empresa ativa (repositório + serviço, sem
 * rotas). SQL verificado estaticamente; comportamento do serviço sobre o
 * banco falso (que reproduz as mesmas regras). A semântica real — atomicidade,
 * lock da linha, CHECKs e FK — está em active-tenant.integration.test.ts.
 */

const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: "http://localhost:3000", AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const config = loadConfig(ENV);
const flat = (sql: string) => sql.replace(/\s+/g, " ").trim();

function setup() {
  const fake = createFakeSessionDb();
  const service = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  /** Conta TENANT_MEMBER com vínculos ativos em duas empresas operacionais, e sessão sem empresa. */
  async function member(options: { role?: "SUPER_ADMIN" | "INSPECTOR" } = {}) {
    const account = fake.addAccount();
    const tenantA = fake.addTenant("active");
    const tenantB = fake.addTenant("trial");
    fake.addMembership(account.id, tenantA, options.role ?? "INSPECTOR");
    fake.addMembership(account.id, tenantB, "SUPER_ADMIN");
    const issued = (await service.createSession({ product: "vistoria", accountId: account.id, principalType: "TENANT_MEMBER" }))!;
    return { account, tenantA, tenantB, issued };
  }
  const row = (id: string) => fake.sessions.find((s) => s.id === id)!;
  /** Fotografia das sessões e da auditoria (para provar que nada mudou). */
  const snapshot = () => JSON.stringify({ sessions: fake.sessions, events: fake.authEvents });
  return { fake, service, member, row, snapshot };
}

// ---------------------------------------------------------------------------
// SQL
// ---------------------------------------------------------------------------

describe("SQL da troca de empresa", () => {
  const SWITCH = flat(activeTenant.SWITCH_ACTIVE_TENANT_SQL);
  const LIST = flat(activeTenant.LIST_SELECTABLE_TENANTS_SQL);

  it("uma única instrução: revoga, cria a sucessora e audita (CTEs), parametrizada", () => {
    expect(SWITCH).toMatch(/^WITH previous AS \( UPDATE iam\.sessions AS s SET revoked_at = now\(\), revoked_reason = 'tenant_changed'/);
    expect(SWITCH).toMatch(/successor AS \( INSERT INTO iam\.sessions AS s/);
    expect(SWITCH).toMatch(/audit AS \( INSERT INTO iam\.auth_events/);
    expect(SWITCH.match(/;/g)).toBeNull();
    expect(SWITCH).not.toMatch(/\$\{/);
    expect(SWITCH).not.toMatch(/'\s*\+|\|\|/);
    for (const param of ["$1", "$2::uuid", "$3", "$4"]) expect(SWITCH).toContain(param);
  });

  it("elegibilidade na própria instrução: sessão, conta, tipo, prazos, vínculo, empresa e conflito", () => {
    for (const condition of [
      "s.id = $1",
      "a.status = 'active'",
      "s.principal_type = 'TENANT_MEMBER'",
      "s.revoked_at IS NULL",
      "s.idle_expires_at > now()",
      "s.absolute_expires_at > now()",
      "m.account_id = s.account_id AND m.tenant_id = $2::uuid AND m.status = 'active' AND t.status IN ('trial', 'active')",
      "AND NOT EXISTS ( SELECT 1 FROM iam.platform_admins p WHERE p.account_id = s.account_id AND p.status = 'active' )",
    ]) {
      expect(SWITCH).toContain(condition);
    }
  });

  it("sucessora: novo hash, mesma família/MFA/absoluta, inatividade limitada pela absoluta, nova empresa", () => {
    expect(SWITCH).toContain(
      "SELECT account_id, family_id, $3, principal_type, $2::uuid, mfa_verified_at, LEAST(now() + ($4::double precision * interval '1 millisecond'), absolute_expires_at), absolute_expires_at",
    );
    expect(SWITCH).toContain("FROM previous");
  });

  it("auditoria: só identificadores (sessões e empresas), nunca token ou hash", () => {
    const audit = SWITCH.slice(SWITCH.indexOf("audit AS"));
    expect(audit).toContain(
      "INSERT INTO iam.auth_events (account_id, event, session_id, previous_session_id, tenant_id, previous_tenant_id)",
    );
    expect(audit).toContain("'tenant_switched'");
    expect(audit).not.toMatch(/token|hash|email|password/i);
  });

  it("listagem: só vínculos ativos, empresas operacionais, conta ativa e sem conflito; só tenant_id, papel e nome", () => {
    // P1.4.3.0.1: a listagem parte da sessão (id E conta) para aplicar a regra de MFA (B2).
    // P1.4.3.1: + t.display_name (nome de exibição da empresa).
    expect(LIST).toMatch(/^SELECT m\.tenant_id, m\.role, t\.display_name FROM iam\.sessions s /);
    for (const condition of ["s.id = $1", "s.account_id = $2", "m.status = 'active'", "t.status IN ('trial', 'active')", "a.status = 'active'", "p.status = 'active'"]) {
      expect(LIST).toContain(condition);
    }
    expect(LIST).not.toMatch(/\b(UPDATE|INSERT|DELETE)\b/);
  });

  it("o repositório de sessão continua sem auditar (invariante P1.3.3B.2): a troca vive em módulo próprio", () => {
    const sessionSql = Object.entries(sessionRepository).filter(([name, value]) => name.endsWith("_SQL") && typeof value === "string");
    for (const [name, sql] of sessionSql) expect(sql as string, name).not.toMatch(/auth_events|tenant_changed/);
  });
});

// ---------------------------------------------------------------------------
// Listagem
// ---------------------------------------------------------------------------

describe("listSelectableTenants", () => {
  it("só vínculos ativos em empresas trial/active; só tenantId, papel e nome", async () => {
    const { fake, service, member } = setup();
    const { account, tenantA, tenantB, issued } = await member();
    const suspendedTenant = fake.addTenant("suspended");
    const canceledTenant = fake.addTenant("canceled");
    fake.addMembership(account.id, suspendedTenant, "SUPER_ADMIN");
    fake.addMembership(account.id, canceledTenant);
    fake.addMembership(account.id, fake.addTenant("active"), "INSPECTOR", "suspended");
    fake.addMembership(account.id, fake.addTenant("active"), "INSPECTOR", "revoked");
    // Empresa de outra conta não aparece.
    fake.addMembership(fake.addAccount().id, fake.addTenant("active"));

    expect(await service.listSelectableTenants(issued.principal)).toEqual([
      { tenantId: tenantA, role: "INSPECTOR", displayName: null },
      { tenantId: tenantB, role: "SUPER_ADMIN", displayName: null },
    ]);
  });

  it("conta com administração ativa da plataforma (conflito) não lista nada", async () => {
    const { fake, service, member } = setup();
    const { account, issued } = await member();
    fake.platformAdmins.set(account.id, "active");
    expect(await service.listSelectableTenants(issued.principal)).toEqual([]);
  });

  it("sessão que não é TENANT_MEMBER: lista vazia sem consultar o banco", async () => {
    const { fake, service } = setup();
    const admin = (await service.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType: "PLATFORM_ADMIN" }))!;
    const before = fake.statements.length;
    expect(await service.listSelectableTenants(admin.principal)).toEqual([]);
    expect(fake.statements.length).toBe(before);
  });
});

// ---------------------------------------------------------------------------
// Troca
// ---------------------------------------------------------------------------

describe("switchActiveTenant", () => {
  it("troca válida: novo token, empresa nova, família/MFA/absoluta preservadas, anterior revogada, auditoria gravada", async () => {
    const { fake, service, member, row } = setup();
    const { account, tenantA, issued } = await member();
    const mfa = new Date("2026-12-02T11:00:00.000Z");
    row(issued.principal.sessionId).mfa_verified_at = mfa;
    fake.advance(60_000);

    const switched = (await service.switchActiveTenant(issued.principal, tenantA))!;
    expect(switched).not.toBeNull();
    expect(switched.token.reveal()).not.toBe(issued.token.reveal());
    expect(switched.principal).toMatchObject({
      accountId: account.id,
      familyId: issued.principal.familyId,
      principalType: "TENANT_MEMBER",
      activeTenantId: tenantA,
      mfaVerifiedAt: mfa,
      absoluteExpiresAt: issued.principal.absoluteExpiresAt,
      tenantMembershipVerified: false,
    });
    expect(switched.principal.sessionId).not.toBe(issued.principal.sessionId);
    expect(switched.principal.idleExpiresAt.getTime()).toBeLessThanOrEqual(switched.principal.absoluteExpiresAt.getTime());

    const previous = row(issued.principal.sessionId);
    expect(previous).toMatchObject({ revoked_reason: "tenant_changed", active_tenant_id: null });
    expect(previous.revoked_at).not.toBeNull();
    // Só o hash do token novo foi gravado.
    expect(row(switched.principal.sessionId).token_hash.equals(hashSessionToken(switched.token.reveal()))).toBe(true);

    expect(fake.authEvents).toEqual([
      expect.objectContaining({
        account_id: account.id,
        event: "tenant_switched",
        session_id: switched.principal.sessionId,
        previous_session_id: issued.principal.sessionId,
        tenant_id: tenantA,
        previous_tenant_id: null,
      }),
    ]);
    expect(JSON.stringify(fake.authEvents)).not.toContain(switched.token.reveal());
  });

  it("trocar de novo registra a empresa anterior e mantém a família", async () => {
    const { fake, service, member } = setup();
    const { tenantA, tenantB, issued } = await member();
    const first = (await service.switchActiveTenant(issued.principal, tenantA))!;
    const second = (await service.switchActiveTenant(first.principal, tenantB))!;
    expect(second.principal).toMatchObject({ activeTenantId: tenantB, familyId: issued.principal.familyId });
    expect(fake.authEvents.at(-1)).toMatchObject({ tenant_id: tenantB, previous_tenant_id: tenantA, previous_session_id: first.principal.sessionId });
  });

  it("aceita UUID em maiúsculas (normalizado)", async () => {
    const { service, member } = setup();
    const { tenantA, issued } = await member();
    expect((await service.switchActiveTenant(issued.principal, tenantA.toUpperCase()))?.principal.activeTenantId).toBe(tenantA);
  });

  type Case = [string, (ctx: Awaited<ReturnType<ReturnType<typeof setup>["member"]>> & ReturnType<typeof setup>) => string | Promise<string>];
  it.each<Case>([
    ["vínculo suspenso", ({ fake, account }) => { const t = fake.addTenant(); fake.addMembership(account.id, t, "INSPECTOR", "suspended"); return t; }],
    ["vínculo revogado", ({ fake, account }) => { const t = fake.addTenant(); fake.addMembership(account.id, t, "INSPECTOR", "revoked"); return t; }],
    ["vínculo de outra conta", ({ fake }) => { const t = fake.addTenant(); fake.addMembership(fake.addAccount().id, t, "SUPER_ADMIN"); return t; }],
    ["empresa sem vínculo", ({ fake }) => fake.addTenant()],
    ["empresa inexistente", () => "00000000-0000-4000-8000-00000000dead"],
    ["empresa suspensa", ({ fake, account }) => { const t = fake.addTenant("suspended"); fake.addMembership(account.id, t); return t; }],
    ["empresa cancelada", ({ fake, account }) => { const t = fake.addTenant("canceled"); fake.addMembership(account.id, t); return t; }],
    ["conflito com administração ativa da plataforma", ({ fake, account, tenantA }) => { fake.platformAdmins.set(account.id, "active"); return tenantA; }],
    ["conta bloqueada", ({ fake, account, tenantA }) => { fake.accounts.get(account.id)!.status = "locked"; return tenantA; }],
    ["sessão revogada", ({ row, issued, tenantA }) => { Object.assign(row(issued.principal.sessionId), { revoked_at: new Date(), revoked_reason: "logout" }); return tenantA; }],
    ["sessão expirada por inatividade", ({ fake, tenantA }) => { fake.advance(config.session.products.vistoria.idleTimeoutMs + 1); return tenantA; }],
  ])("%s → null; nada muda (sem revogação, sucessora ou auditoria)", async (_label, arrange) => {
    const ctx = setup();
    const member = await ctx.member();
    const tenantId = await arrange({ ...ctx, ...member });
    const before = ctx.snapshot();
    expect(await ctx.service.switchActiveTenant(member.issued.principal, tenantId)).toBeNull();
    expect(ctx.snapshot()).toBe(before);
    expect(ctx.fake.authEvents).toEqual([]);
  });

  it("administração da plataforma REVOGADA não é conflito", async () => {
    const { fake, service, member } = setup();
    const { account, tenantA, issued } = await member();
    fake.platformAdmins.set(account.id, "revoked");
    expect(await service.switchActiveTenant(issued.principal, tenantA)).not.toBeNull();
  });

  it.each(["", "não-é-uuid", "00000000-0000-4000-8000-00000000000", "00000000-0000-4000-8000-0000000000000", "' OR 1=1 --", 123 as unknown as string])(
    "identificador fora do formato (%j) → null sem consultar o banco",
    async (tenantId) => {
      const { fake, service, member } = setup();
      const { issued } = await member();
      const before = fake.statements.length;
      expect(await service.switchActiveTenant(issued.principal, tenantId)).toBeNull();
      expect(fake.statements.length).toBe(before);
    },
  );

  it.each(["PLATFORM_ADMIN", "PENDING_INSPECTOR"] as const)("sessão do tipo %s → null sem consultar o banco", async (principalType) => {
    const { fake, service } = setup();
    const account = fake.addAccount();
    const tenant = fake.addTenant();
    fake.addMembership(account.id, tenant);
    const issued = (await service.createSession({ product: "vistoria", accountId: account.id, principalType }))!;
    const before = fake.statements.length;
    expect(await service.switchActiveTenant(issued.principal, tenant)).toBeNull();
    expect(fake.statements.length).toBe(before);
  });

  it("sessão TENANT_MEMBER com tipo trocado no banco depois da validação → recusada pela própria instrução", async () => {
    const { service, member, row, fake } = setup();
    const { tenantA, issued } = await member();
    row(issued.principal.sessionId).principal_type = "PENDING_INSPECTOR";
    expect(await service.switchActiveTenant(issued.principal, tenantA)).toBeNull();
    expect(fake.authEvents).toEqual([]);
  });

  it("concorrência com a mesma sessão: no máximo uma sucessora e uma auditoria", async () => {
    const { fake, service, member } = setup();
    const { tenantA, tenantB, issued } = await member();
    const results = await Promise.all([
      service.switchActiveTenant(issued.principal, tenantA),
      service.switchActiveTenant(issued.principal, tenantB),
      service.rotateSession(issued.principal),
    ]);
    expect(results.filter((result) => result !== null)).toHaveLength(1);
    expect(fake.sessions.filter((s) => s.family_id === issued.principal.familyId && s.revoked_at === null)).toHaveLength(1);
    expect(fake.authEvents.length).toBeLessThanOrEqual(1);
  });

  it("falha na auditoria impede a troca: erro propagado, nada muda", async () => {
    const { fake, service, member, snapshot } = setup();
    const { tenantA, issued } = await member();
    const before = snapshot();
    fake.failAudit(new Error("auditoria indisponível"));
    await expect(service.switchActiveTenant(issued.principal, tenantA)).rejects.toThrow("auditoria indisponível");
    expect(snapshot()).toBe(before);
    fake.failAudit(null);
    // A mesma sessão continua válida e pode trocar depois.
    expect((await service.resolveSession("vistoria", issued.token.reveal())).ok).toBe(true);
    expect(await service.switchActiveTenant(issued.principal, tenantA)).not.toBeNull();
  });

  it("repositório: linha sem auditoria correspondente é tratada como erro (defesa)", async () => {
    const db = {
      query: async () => ({ rows: [{ audit_count: 0 }], rowCount: 1 }),
    } as unknown as sessionRepository.SessionDb;
    await expect(
      activeTenant.switchActiveTenant(db, { sessionId: "s", tenantId: "t", newTokenHash: Buffer.alloc(32), idleTimeoutMs: 1, superAdminRequiresMfa: true }),
    ).rejects.toThrow(/sem auditoria/);
  });
});

// ---------------------------------------------------------------------------
// Token antigo depois da troca
// ---------------------------------------------------------------------------

describe("token substituído pela troca (tenant_changed)", () => {
  it("resolveSession: token antigo recusado como substituído ('rotated'); o novo vale com a empresa nova", async () => {
    const { service, member } = setup();
    const { tenantA, issued } = await member();
    const switched = (await service.switchActiveTenant(issued.principal, tenantA))!;
    expect(await service.resolveSession("vistoria", issued.token.reveal())).toEqual({ ok: false, reason: "rotated" });
    const current = await service.resolveSession("vistoria", switched.token.reveal());
    expect(current).toMatchObject({ ok: true, principal: { activeTenantId: tenantA, sessionId: switched.principal.sessionId } });
  });

  it("outras revogações continuam 'revoked'", async () => {
    const { service, member } = setup();
    const { issued } = await member();
    await service.revokeSession(issued.principal.sessionId, "logout");
    expect(await service.resolveSession("vistoria", issued.token.reveal())).toEqual({ ok: false, reason: "revoked" });
  });

  describe("pela aplicação: requisição concorrente com o token antigo não apaga o cookie novo", () => {
    const apps: FastifyInstance[] = [];
    afterEach(async () => {
      await Promise.all(apps.splice(0).map((app) => app.close()));
    });

    async function appWith(service: ReturnType<typeof setup>["service"]) {
      const app = await buildApp({ config, sessions: service, principals: null });
      apps.push(app);
      app.get("/api/v1/vistoria/teste/sessao", { config: { auth: { requireSession: { reason: "teste: troca de empresa" } } } }, async (request) => ({
        activeTenantId: requireSession(request).activeTenantId,
      }));
      const get = (issued: IssuedSession) =>
        app.inject({ method: "GET", url: "/api/v1/vistoria/teste/sessao", headers: { cookie: `torres_vistoria_sid=${issued.token.reveal()}` } });
      return get;
    }

    it("token antigo → 401 SEM Set-Cookie; token novo → 200 com a empresa nova", async () => {
      const { service, member } = setup();
      const { tenantA, issued } = await member();
      const get = await appWith(service);
      const switched = (await service.switchActiveTenant(issued.principal, tenantA))!;

      const stale = await get(issued);
      expect(stale.statusCode).toBe(401);
      expect(stale.headers["set-cookie"]).toBeUndefined();
      const fresh = await get(switched);
      expect(fresh.statusCode).toBe(200);
      expect(fresh.json()).toEqual({ activeTenantId: tenantA });
    });

    it("comparação: sessão revogada por logout → 401 apagando o cookie (comportamento inalterado)", async () => {
      const { service, member } = setup();
      const { issued } = await member();
      const get = await appWith(service);
      await service.revokeSession(issued.principal.sessionId, "logout");
      const response = await get(issued);
      expect(response.statusCode).toBe(401);
      expect(String(response.headers["set-cookie"])).toMatch(/^torres_vistoria_sid=;/);
    });
  });
});
