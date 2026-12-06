import { describe, expect, it, vi } from "vitest";
import { DatabaseQueryError, DatabaseUnavailableError, type QueryResult } from "../../server/src/infra/database/postgres.ts";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import {
  LOAD_PRINCIPAL_SQL,
  createPrincipalLoader,
  decidePrincipal,
  loadPrincipal,
  principalPolicyFor,
  type PrincipalDb,
  type PrincipalFactsRow,
} from "../../server/src/modules/auth/principal/load-principal.ts";
import type { SessionPrincipal } from "../../server/src/modules/auth/session/session-service.ts";

/**
 * P1.3.4D — `loadPrincipal` sem banco: a decisão sobre os fatos (pura) e a
 * leitura por um `query` falso. O comportamento real fica em
 * load-principal.integration.test.ts.
 */

const ACCOUNT = "00000000-0000-4000-8000-0000000000a1";
const SESSION = "00000000-0000-4000-8000-0000000000c1";
const TENANT = "00000000-0000-4000-8000-0000000000b1";
const OTHER_TENANT = "00000000-0000-4000-8000-0000000000b2";
const MEMBERSHIP = "00000000-0000-4000-8000-0000000000d1";

function session(overrides: Partial<SessionPrincipal> = {}): SessionPrincipal {
  return {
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
  };
}

/** Fatos de um membro ativo de empresa ativa (base dos casos). */
function memberFacts(overrides: Partial<PrincipalFactsRow> = {}): PrincipalFactsRow {
  return {
    principal_type: "TENANT_MEMBER",
    active_tenant_id: TENANT,
    session_active: true,
    account_status: "active",
    platform_admin_status: null,
    has_active_membership: true,
    membership_id: MEMBERSHIP,
    membership_role: "INSPECTOR",
    membership_status: "active",
    tenant_id: TENANT,
    tenant_status: "active",
    ...overrides,
  };
}

/** Fatos de um administrador ativo da plataforma, sem vínculos. */
function adminFacts(overrides: Partial<PrincipalFactsRow> = {}): PrincipalFactsRow {
  return memberFacts({
    principal_type: "PLATFORM_ADMIN",
    active_tenant_id: null,
    platform_admin_status: "active",
    has_active_membership: false,
    membership_id: null,
    membership_role: null,
    membership_status: null,
    tenant_id: null,
    tenant_status: null,
    ...overrides,
  });
}

const adminSession = () => session({ principalType: "PLATFORM_ADMIN", activeTenantId: null });

const rejected = (reason: string) => ({ ok: false, reason });

describe("conta", () => {
  it("sessão/conta inexistente (nenhuma linha) → session_not_found", () => {
    expect(decidePrincipal(session(), undefined)).toEqual(rejected("session_not_found"));
  });

  it.each(["locked", "disabled", "desconhecido"])("conta %s → account_inactive", (status) => {
    expect(decidePrincipal(session(), memberFacts({ account_status: status }))).toEqual(rejected("account_inactive"));
    expect(decidePrincipal(adminSession(), adminFacts({ account_status: status }))).toEqual(rejected("account_inactive"));
  });

  it("sessão revogada entre a validação e a leitura → session_revoked", () => {
    expect(decidePrincipal(session(), memberFacts({ session_active: false }))).toEqual(rejected("session_revoked"));
  });
});

describe("PLATFORM_ADMIN", () => {
  it("ativo → só accountId e sessionId (nenhum acesso a empresa derivado)", () => {
    // Fora de production (P1.4.1: em production exige MFA; ver load-principal-mfa.test.ts).
    const result = decidePrincipal(adminSession(), adminFacts(), principalPolicyFor("test"));
    expect(result).toEqual({ ok: true, principal: { type: "PLATFORM_ADMIN", accountId: ACCOUNT, sessionId: SESSION } });
    expect(Object.keys((result as { principal: object }).principal).sort()).toEqual(["accountId", "sessionId", "type"]);
  });

  it.each([["revoked"], [null]])("registro %s → not_platform_admin", (status) => {
    expect(decidePrincipal(adminSession(), adminFacts({ platform_admin_status: status }))).toEqual(
      rejected("not_platform_admin"),
    );
  });

  it("administrador NÃO vira membro de empresa: sessão TENANT_MEMBER de um admin sem vínculo → principal_type_mismatch", () => {
    expect(
      decidePrincipal(
        session(),
        adminFacts({ principal_type: "TENANT_MEMBER", active_tenant_id: TENANT }),
      ),
    ).toEqual(rejected("principal_type_mismatch"));
  });
});

describe("TENANT_MEMBER: vínculo", () => {
  it("ativo em empresa ativa → tenantId, membershipId e papel DO BANCO", () => {
    // Fora de production (P1.4.3.0.1: em production SUPER_ADMIN exige MFA; ver load-principal-mfa.test.ts).
    expect(decidePrincipal(session(), memberFacts({ membership_role: "SUPER_ADMIN" }), principalPolicyFor("test"))).toEqual({
      ok: true,
      principal: {
        type: "TENANT_MEMBER",
        accountId: ACCOUNT,
        sessionId: SESSION,
        tenantId: TENANT,
        membershipId: MEMBERSHIP,
        role: "SUPER_ADMIN",
      },
    });
  });

  it.each(["suspended", "revoked", "desconhecido"])("vínculo %s → membership_inactive", (status) => {
    expect(decidePrincipal(session(), memberFacts({ membership_status: status, has_active_membership: false }))).toEqual(
      rejected("membership_inactive"),
    );
  });

  it("sem vínculo com a empresa da sessão → membership_not_found", () => {
    expect(
      decidePrincipal(
        session(),
        memberFacts({ membership_id: null, membership_role: null, membership_status: null, tenant_id: null, tenant_status: null }),
      ),
    ).toEqual(rejected("membership_not_found"));
  });

  it("papel fora de SUPER_ADMIN/INSPECTOR → unknown_role", () => {
    expect(decidePrincipal(session(), memberFacts({ membership_role: "PLATFORM_ADMIN" }))).toEqual(rejected("unknown_role"));
    expect(decidePrincipal(session(), memberFacts({ membership_role: null }))).toEqual(rejected("unknown_role"));
  });

  it("o papel vem só dos fatos do banco: a sessão não tem como influenciá-lo", () => {
    const asInspector = decidePrincipal(session(), memberFacts({ membership_role: "INSPECTOR" }));
    expect(asInspector).toMatchObject({ ok: true, principal: { role: "INSPECTOR" } });
    // Mesmo com qualquer outro dado na sessão, o papel continua o do banco.
    const tampered = { ...session(), role: "SUPER_ADMIN" } as SessionPrincipal;
    expect(decidePrincipal(tampered, memberFacts({ membership_role: "INSPECTOR" }))).toMatchObject({
      principal: { role: "INSPECTOR" },
    });
  });
});

describe("TENANT_MEMBER: empresa", () => {
  it.each(["trial", "active"])("empresa %s → aceita", (status) => {
    expect(decidePrincipal(session(), memberFacts({ tenant_status: status }))).toMatchObject({ ok: true });
  });

  it.each(["suspended", "canceled", "desconhecido", ""])("empresa %j → tenant_inactive", (status) => {
    expect(decidePrincipal(session(), memberFacts({ tenant_status: status }))).toEqual(rejected("tenant_inactive"));
  });

  it("empresa inexistente → tenant_not_found", () => {
    expect(decidePrincipal(session(), memberFacts({ tenant_id: null, tenant_status: null }))).toEqual(
      rejected("tenant_not_found"),
    );
  });
});

describe("TENANT_MEMBER: active_tenant_id", () => {
  it("ausente → tenant_not_selected", () => {
    expect(
      decidePrincipal(
        session({ activeTenantId: null }),
        memberFacts({ active_tenant_id: null, membership_id: null, membership_status: null, tenant_id: null, tenant_status: null }),
      ),
    ).toEqual(rejected("tenant_not_selected"));
  });

  it("sessão entregue com uma empresa e banco com outra → session_mismatch", () => {
    expect(decidePrincipal(session({ activeTenantId: OTHER_TENANT }), memberFacts())).toEqual(rejected("session_mismatch"));
  });

  it("vínculo de outra empresa que não a da sessão → session_mismatch", () => {
    expect(decidePrincipal(session(), memberFacts({ tenant_id: OTHER_TENANT }))).toEqual(rejected("session_mismatch"));
  });
});

describe("conflitos e divergências de tipo", () => {
  it("admin ativo E vínculo ativo: falha fechada para QUALQUER tipo declarado (sem precedência)", () => {
    const conflict = { platform_admin_status: "active", has_active_membership: true };
    expect(decidePrincipal(session(), memberFacts(conflict))).toEqual(rejected("identity_conflict"));
    expect(decidePrincipal(adminSession(), adminFacts(conflict))).toEqual(rejected("identity_conflict"));
  });

  it("admin revogado + vínculo ativo não é conflito: segue como membro", () => {
    expect(decidePrincipal(session(), memberFacts({ platform_admin_status: "revoked" }))).toMatchObject({ ok: true });
  });

  it("sessão PLATFORM_ADMIN de quem é só membro → principal_type_mismatch", () => {
    expect(decidePrincipal(adminSession(), adminFacts({ platform_admin_status: null, has_active_membership: true }))).toEqual(
      rejected("principal_type_mismatch"),
    );
  });

  it("principal_type relido diferente do entregue pelo serviço de sessão → session_mismatch", () => {
    expect(decidePrincipal(adminSession(), memberFacts({ active_tenant_id: null }))).toEqual(rejected("session_mismatch"));
  });

  it.each(["CUSTOMER", "PENDING_INSPECTOR", "OUTRO"])("%s → unsupported_principal_type", (type) => {
    const declared = session({ principalType: type as SessionPrincipal["principalType"], activeTenantId: null });
    expect(decidePrincipal(declared, adminFacts({ principal_type: type }))).toEqual(rejected("unsupported_principal_type"));
  });

  it("tipo válido em produto errado → wrong_product", () => {
    expect(decidePrincipal(session({ product: "consulta" }), memberFacts())).toEqual(rejected("wrong_product"));
  });
});

describe("loadPrincipal (leitura)", () => {
  function fakeDb(...answers: Array<PrincipalFactsRow[] | Error>) {
    const query = vi.fn(async (_text: string, _values?: unknown[]): Promise<QueryResult> => {
      const next = answers.shift();
      if (next instanceof Error) throw next;
      return { rows: next ?? [], rowCount: next?.length ?? 0 };
    });
    return { db: { query } as unknown as PrincipalDb, query };
  }

  it("uma única consulta, parametrizada por sessão e conta, aceita pelo sql-guard nos dois escopos", async () => {
    const { db, query } = fakeDb([memberFacts()]);
    await loadPrincipal(db, session());
    expect(query).toHaveBeenCalledExactlyOnceWith(LOAD_PRINCIPAL_SQL, [SESSION, ACCOUNT]);
    expect(inspectStatement(LOAD_PRINCIPAL_SQL, "pool")).toBeNull();
    expect(inspectStatement(LOAD_PRINCIPAL_SQL, "transaction")).toBeNull();
    // Nada da requisição entra na consulta além dos ids da sessão validada.
    expect(LOAD_PRINCIPAL_SQL).not.toMatch(/\$3/);
  });

  it("revalida a cada resolução: vínculo revogado ou empresa suspensa valem na PRÓXIMA chamada", async () => {
    const { db, query } = fakeDb(
      [memberFacts()],
      [memberFacts({ membership_status: "revoked", has_active_membership: false })],
      [memberFacts({ tenant_status: "suspended" })],
      [memberFacts({ membership_role: "SUPER_ADMIN" })],
    );
    const loader = createPrincipalLoader({ db, environment: "test" });
    expect(await loader.loadPrincipal(session())).toMatchObject({ ok: true, principal: { role: "INSPECTOR" } });
    expect(await loader.loadPrincipal(session())).toEqual(rejected("membership_inactive"));
    expect(await loader.loadPrincipal(session())).toEqual(rejected("tenant_inactive"));
    expect(await loader.loadPrincipal(session())).toMatchObject({ ok: true, principal: { role: "SUPER_ADMIN" } });
    expect(query).toHaveBeenCalledTimes(4);
  });

  it.each([
    ["indisponível", new DatabaseUnavailableError("timeout")],
    ["erro de consulta", new DatabaseQueryError("42P01")],
  ])("falha do banco (%s) é propagada: nenhuma identidade concedida", async (_name, error) => {
    const { db } = fakeDb(error);
    await expect(loadPrincipal(db, session())).rejects.toBe(error);
  });

  it("mais de uma linha (impossível pelas chaves) falha em vez de escolher", async () => {
    const { db } = fakeDb([memberFacts(), memberFacts()]);
    await expect(loadPrincipal(db, session())).rejects.toThrow(/mais de uma linha/);
  });
});
