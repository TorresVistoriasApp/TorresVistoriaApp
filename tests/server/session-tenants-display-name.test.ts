import type { FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig, type RuntimeEnv } from "../../server/src/config/env.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import {
  LIST_SELECTABLE_TENANTS_SQL,
  listSelectableTenants,
} from "../../server/src/modules/auth/session/active-tenant-repository.ts";
import { LIST_TENANTS_URL } from "../../server/src/modules/auth/session/active-tenant.routes.ts";
import type { SessionDb } from "../../server/src/modules/auth/session/session-repository.ts";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";
import { PRODUCTION_REQUIRED } from "./support/production-env.ts";

/**
 * P1.4.3.1 — `displayName` (de `tenancy.tenants.display_name`) na listagem de
 * empresas da sessão: `GET /api/v1/vistoria/session/tenants`.
 *
 * Aplicação real (`buildApp` + `inject`) com o serviço de sessão REAL sobre o
 * banco falso (mesmas regras do SQL, inclusive a de MFA de SUPER_ADMIN). O SQL
 * real contra PostgreSQL está em session-tenants-display-name.integration.test.ts.
 */

const PROFILES = {
  test: {
    env: { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: "http://localhost:3000", AUTH_CONSULTA_ORIGINS: "http://localhost:3001" },
    cookie: "torres_vistoria_sid",
  },
  production: {
    env: {
      NODE_ENV: "production",
      ...PRODUCTION_REQUIRED,
      DATABASE_TLS: "verify",
      DATABASE_URL: "postgresql://usuario_ficticio:senha_ficticia@localhost:5432/torres_teste",
      AUTH_VISTORIA_ORIGINS: "https://vistoria.exemplo.test",
      AUTH_CONSULTA_ORIGINS: "https://www.exemplo.test",
      AUTH_RATE_LIMIT_HMAC_KEY: "Y2hhdmUtZmljdGljaWEtZGUtdGVzdGUtaG1hYy1sb2dpbi1wMTQx",
    },
    cookie: "__Host-torres_vistoria_sid",
  },
} as const;

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function setup(environment: Extract<RuntimeEnv, "test" | "production"> = "test") {
  const profile = PROFILES[environment];
  const config = loadConfig(profile.env);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment });
  const app = await buildApp({ config, database: null, sessions, principals: null, logDestination: { write: () => undefined } });
  apps.push(app);

  /** Conta com sessão TENANT_MEMBER sem empresa ativa (a listagem só exige sessão). */
  async function sessionFor(accountId: string): Promise<IssuedSession> {
    return (await sessions.createSession({ product: "vistoria", accountId, principalType: "TENANT_MEMBER" }))!;
  }
  const list = (issued?: IssuedSession | string) =>
    app.inject({
      method: "GET",
      url: LIST_TENANTS_URL,
      headers: issued ? { cookie: `${profile.cookie}=${typeof issued === "string" ? issued : issued.token.reveal()}` } : {},
    });
  return { fake, list, sessionFor };
}

describe("GET /session/tenants — displayName", () => {
  it("vários vínculos: nome preenchido e nome nulo no mesmo resultado; só tenantId, role e displayName", async () => {
    const { fake, list, sessionFor } = await setup();
    const account = fake.addAccount();
    const named = fake.addTenant("active", "Vistorias São João & Cia.");
    const unnamed = fake.addTenant("trial");
    fake.addMembership(account.id, named, "INSPECTOR");
    fake.addMembership(account.id, unnamed, "SUPER_ADMIN");

    const response = await list(await sessionFor(account.id));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      tenants: [
        { tenantId: named, role: "INSPECTOR", displayName: "Vistorias São João & Cia." },
        { tenantId: unnamed, role: "SUPER_ADMIN", displayName: null },
      ],
    });
    // `displayName` sempre presente (null explícito), e nada além dos três campos.
    for (const tenant of response.json().tenants) expect(Object.keys(tenant).sort()).toEqual(["displayName", "role", "tenantId"]);
  });

  it("empresa de OUTRA conta nunca aparece (nem o nome)", async () => {
    const { fake, list, sessionFor } = await setup();
    const mine = fake.addAccount();
    const other = fake.addAccount();
    const myTenant = fake.addTenant("active", "Minha Empresa");
    fake.addMembership(mine.id, myTenant);
    fake.addMembership(other.id, fake.addTenant("active", "Empresa Alheia Secreta"));

    const response = await list(await sessionFor(mine.id));
    expect(response.json()).toEqual({ tenants: [{ tenantId: myTenant, role: "INSPECTOR", displayName: "Minha Empresa" }] });
    expect(response.body).not.toContain("Empresa Alheia Secreta");
  });

  it("vínculos e empresas não autorizados (suspensos, revogados, empresa suspensa/cancelada) não aparecem", async () => {
    const { fake, list, sessionFor } = await setup();
    const account = fake.addAccount();
    const ok = fake.addTenant("active", "Ativa");
    fake.addMembership(account.id, ok);
    fake.addMembership(account.id, fake.addTenant("suspended", "Empresa Suspensa"));
    fake.addMembership(account.id, fake.addTenant("canceled", "Empresa Cancelada"));
    fake.addMembership(account.id, fake.addTenant("active", "Vinculo Suspenso"), "INSPECTOR", "suspended");
    fake.addMembership(account.id, fake.addTenant("active", "Vinculo Revogado"), "INSPECTOR", "revoked");

    const response = await list(await sessionFor(account.id));
    expect(response.json()).toEqual({ tenants: [{ tenantId: ok, role: "INSPECTOR", displayName: "Ativa" }] });
    for (const hidden of ["Empresa Suspensa", "Empresa Cancelada", "Vinculo Suspenso", "Vinculo Revogado"]) {
      expect(response.body).not.toContain(hidden);
    }
  });

  it("sem sessão válida → 401, sem nomes (sem cookie, cookie forjado, sessão revogada)", async () => {
    const { fake, list, sessionFor } = await setup();
    const account = fake.addAccount();
    fake.addMembership(account.id, fake.addTenant("active", "Nome Protegido"));
    const issued = await sessionFor(account.id);
    fake.sessions.find((s) => s.id === issued.principal.sessionId)!.revoked_at = new Date();
    for (const response of [await list(), await list("A".repeat(43)), await list(issued)]) {
      expect(response.statusCode).toBe(401);
      expect(response.body).not.toContain("Nome Protegido");
    }
  });

  it("production: empresa SUPER_ADMIN sem MFA continua oculta (P1.4.3.0.1), inclusive o nome", async () => {
    const { fake, list, sessionFor } = await setup("production");
    const account = fake.addAccount();
    const inspector = fake.addTenant("active", "Empresa Inspetor");
    fake.addMembership(account.id, inspector, "INSPECTOR");
    fake.addMembership(account.id, fake.addTenant("active", "Empresa Admin Bloqueada"), "SUPER_ADMIN");
    const issued = await sessionFor(account.id);

    const blocked = await list(issued);
    expect(blocked.json()).toEqual({ tenants: [{ tenantId: inspector, role: "INSPECTOR", displayName: "Empresa Inspetor" }] });
    expect(blocked.body).not.toContain("Empresa Admin Bloqueada");

    // Com MFA verificado gravado na sessão (só o banco grava), a empresa e o nome aparecem.
    fake.sessions.find((s) => s.id === issued.principal.sessionId)!.mfa_verified_at = new Date();
    expect((await list(issued)).json().tenants.map((t: { displayName: string | null }) => t.displayName)).toEqual([
      "Empresa Inspetor",
      "Empresa Admin Bloqueada",
    ]);
  });
});

describe("repositório e SQL", () => {
  it("SQL seleciona só tenant_id, role e display_name; continua aceito pelo guarda do pool", () => {
    expect(LIST_SELECTABLE_TENANTS_SQL.replace(/\s+/g, " ")).toMatch(/^SELECT m\.tenant_id, m\.role, t\.display_name FROM iam\.sessions s /);
    expect(inspectStatement(LIST_SELECTABLE_TENANTS_SQL, "pool")).toBeNull();
  });

  it("display_name que não é texto vira null explícito (nunca outro tipo na resposta)", async () => {
    const db = {
      query: vi.fn(async () => ({
        rows: [
          { tenant_id: "00000000-0000-4000-8000-000000000001", role: "INSPECTOR", display_name: "Nome" },
          { tenant_id: "00000000-0000-4000-8000-000000000002", role: "INSPECTOR", display_name: null },
          { tenant_id: "00000000-0000-4000-8000-000000000003", role: "INSPECTOR", display_name: 42 },
          { tenant_id: "00000000-0000-4000-8000-000000000004", role: "INSPECTOR" },
        ],
        rowCount: 4,
      })),
    } as unknown as SessionDb;
    const rows = await listSelectableTenants(db, { sessionId: "s", accountId: "a", superAdminRequiresMfa: false });
    expect(rows.map((row) => row.displayName)).toEqual(["Nome", null, null, null]);
  });
});
