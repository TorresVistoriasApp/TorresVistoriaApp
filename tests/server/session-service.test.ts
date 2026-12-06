import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../../server/src/config/env.ts";
import {
  FIND_SESSION_BY_HASH_SQL,
  TOUCH_SESSION_SQL,
  revokeSessionFamily,
} from "../../server/src/modules/auth/session/session-repository.ts";
import { createSessionService, type IssuedSession } from "../../server/src/modules/auth/session/session-service.ts";
import { hashSessionToken } from "../../server/src/modules/auth/session/session-token.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.3.3B / P1.3.3B.2 — serviço de sessão sobre o banco FALSO em memória (relógio
 * controlado). As mesmas regras contra PostgreSQL real estão em
 * sessions.integration.test.ts (só roda com banco local).
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const config = loadConfig({ NODE_ENV: "test" }).session;

function setup() {
  const fake = createFakeSessionDb();
  const service = createSessionService({ db: fake.db, config, environment: "test" });
  return { fake, service };
}

async function login(service: ReturnType<typeof setup>["service"], accountId: string, product: "vistoria" | "consulta" = "vistoria") {
  const issued = await service.createSession({
    product,
    accountId,
    principalType: product === "vistoria" ? "TENANT_MEMBER" : "CUSTOMER",
  });
  expect(issued).not.toBeNull();
  return issued as IssuedSession;
}

describe("criação", () => {
  it("grava só o hash do token; família nova; sem empresa e sem MFA; prazos 30 min / 12 h", async () => {
    const { fake, service } = setup();
    const account = fake.addAccount();
    const issued = await login(service, account.id);
    const token = issued.token.reveal();

    expect(fake.sessions).toHaveLength(1);
    const row = fake.sessions[0]!;
    expect(row.token_hash.equals(hashSessionToken(token))).toBe(true);
    expect(JSON.stringify(row)).not.toContain(token);
    expect(issued.principal).toMatchObject({
      accountId: account.id,
      product: "vistoria",
      principalType: "TENANT_MEMBER",
      activeTenantId: null,
      tenantMembershipVerified: false,
      mfaVerifiedAt: null,
      familyId: row.family_id,
    });
    expect(row.idle_expires_at.getTime() - row.created_at.getTime()).toBe(30 * MIN);
    expect(row.absolute_expires_at.getTime() - row.created_at.getTime()).toBe(12 * HOUR);
  });

  it("conta inexistente ou não ativa → null, nada gravado", async () => {
    const { fake, service } = setup();
    const disabled = fake.addAccount("disabled");
    await expect(service.createSession({ product: "vistoria", accountId: disabled.id, principalType: "TENANT_MEMBER" })).resolves.toBeNull();
    await expect(
      service.createSession({ product: "vistoria", accountId: "00000000-0000-4000-8000-000000000000", principalType: "TENANT_MEMBER" }),
    ).resolves.toBeNull();
    expect(fake.sessions).toHaveLength(0);
  });

  it("principal_type incompatível com o produto é recusado", async () => {
    const { fake, service } = setup();
    const account = fake.addAccount();
    await expect(service.createSession({ product: "consulta", accountId: account.id, principalType: "TENANT_MEMBER" })).rejects.toThrow(RangeError);
    await expect(service.createSession({ product: "vistoria", accountId: account.id, principalType: "CUSTOMER" })).rejects.toThrow(RangeError);
  });
});

describe("validação", () => {
  it("token válido → principal", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({
      ok: true,
      principal: issued.principal,
    });
  });

  it("token malformado é recusado sem consultar o banco", async () => {
    const { fake, service } = setup();
    for (const token of ["", "abc", "x".repeat(43), `${"A".repeat(42)}=`]) {
      await expect(service.resolveSession("vistoria", token)).resolves.toEqual({ ok: false, reason: "malformed" });
    }
    expect(fake.statements).toHaveLength(0);
  });

  it("token bem formado desconhecido → not_found", async () => {
    const { service } = setup();
    const unknown = Buffer.alloc(32, 1).toString("base64url");
    await expect(service.resolveSession("vistoria", unknown)).resolves.toEqual({ ok: false, reason: "not_found" });
  });

  it("expiração por inatividade (30 min sem atividade)", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    fake.advance(30 * MIN - 1);
    expect((await service.resolveSession("vistoria", issued.token.reveal())).ok).toBe(true);

    const other = await login(service, fake.addAccount().id);
    fake.advance(30 * MIN);
    await expect(service.resolveSession("vistoria", other.token.reveal())).resolves.toEqual({ ok: false, reason: "expired" });
  });

  it("expiração absoluta (12 h), mesmo com atividade contínua", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    for (let elapsed = 0; elapsed < 12 * HOUR - 10 * MIN; elapsed += 10 * MIN) {
      fake.advance(10 * MIN);
      expect((await service.resolveSession("vistoria", issued.token.reveal())).ok, `${elapsed}`).toBe(true);
    }
    // A renovação nunca passa da expiração absoluta.
    expect(fake.sessions[0]!.idle_expires_at.getTime()).toBeLessThanOrEqual(fake.sessions[0]!.absolute_expires_at.getTime());
    fake.advance(10 * MIN);
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({ ok: false, reason: "expired" });
  });

  it("conta desativada derruba a sessão; locked_until não derruba", async () => {
    const { fake, service } = setup();
    const locked = fake.addAccount("active", new Date(Date.now() + HOUR));
    const lockedSession = await login(service, locked.id);
    expect((await service.resolveSession("vistoria", lockedSession.token.reveal())).ok).toBe(true);

    const account = fake.addAccount();
    const issued = await login(service, account.id);
    account.status = "disabled";
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({
      ok: false,
      reason: "account_inactive",
    });
    account.status = "locked";
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({
      ok: false,
      reason: "account_inactive",
    });
  });

  it("sessão de um produto não autentica o outro (principal_type)", async () => {
    const { fake, service } = setup();
    const vistoria = await login(service, fake.addAccount().id, "vistoria");
    const consulta = await login(service, fake.addAccount().id, "consulta");
    await expect(service.resolveSession("consulta", vistoria.token.reveal())).resolves.toEqual({ ok: false, reason: "wrong_product" });
    await expect(service.resolveSession("vistoria", consulta.token.reveal())).resolves.toEqual({ ok: false, reason: "wrong_product" });
    expect((await service.resolveSession("consulta", consulta.token.reveal())).ok).toBe(true);
  });

  it("cada token resolve somente a conta dona", async () => {
    const { fake, service } = setup();
    const a = fake.addAccount();
    const b = fake.addAccount();
    const sessionA = await login(service, a.id);
    const sessionB = await login(service, b.id);
    const resolvedA = await service.resolveSession("vistoria", sessionA.token.reveal());
    const resolvedB = await service.resolveSession("vistoria", sessionB.token.reveal());
    expect(resolvedA.ok && resolvedA.principal.accountId).toBe(a.id);
    expect(resolvedB.ok && resolvedB.principal.accountId).toBe(b.id);
  });
});

describe("renovação deslizante", () => {
  it("só grava atividade após o intervalo de 5 minutos", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    const touches = () => fake.statements.filter((sql) => sql === TOUCH_SESSION_SQL).length;

    for (let i = 0; i < 4; i++) {
      fake.advance(MIN);
      await service.resolveSession("vistoria", issued.token.reveal());
    }
    expect(touches()).toBe(0);
    expect(fake.statements.filter((sql) => sql === FIND_SESSION_BY_HASH_SQL)).toHaveLength(4);

    fake.advance(MIN); // 5 min desde a criação
    const resolved = await service.resolveSession("vistoria", issued.token.reveal());
    expect(touches()).toBe(1);
    const row = fake.sessions[0]!;
    expect(row.last_seen_at.getTime() - row.created_at.getTime()).toBe(5 * MIN);
    expect(row.idle_expires_at.getTime() - row.created_at.getTime()).toBe(35 * MIN);
    expect(resolved.ok && resolved.principal.idleExpiresAt).toEqual(row.idle_expires_at);

    fake.advance(MIN);
    await service.resolveSession("vistoria", issued.token.reveal());
    expect(touches()).toBe(1);
  });

  it("renovação perto do fim não ultrapassa a expiração absoluta", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    const row = fake.sessions[0]!;
    // Mantém a sessão viva até 11h50.
    for (let t = 0; t < 71; t++) {
      fake.advance(10 * MIN);
      await service.resolveSession("vistoria", issued.token.reveal());
    }
    expect(row.idle_expires_at.getTime()).toBe(row.absolute_expires_at.getTime());
  });
});

describe("revogação", () => {
  it("individual: só a sessão revogada deixa de valer", async () => {
    const { fake, service } = setup();
    const account = fake.addAccount();
    const one = await login(service, account.id);
    const two = await login(service, account.id);
    await expect(service.revokeSession(one.principal.sessionId, "logout")).resolves.toBe(true);
    await expect(service.revokeSession(one.principal.sessionId, "logout")).resolves.toBe(false);
    await expect(service.resolveSession("vistoria", one.token.reveal())).resolves.toEqual({ ok: false, reason: "revoked" });
    expect((await service.resolveSession("vistoria", two.token.reveal())).ok).toBe(true);
  });

  it("global da conta: todas as sessões da conta, nenhuma de outra conta", async () => {
    const { fake, service } = setup();
    const a = fake.addAccount();
    const b = fake.addAccount();
    const a1 = await login(service, a.id);
    const a2 = await login(service, a.id);
    const b1 = await login(service, b.id);
    await expect(service.revokeAllSessions(a.id, "logout_all")).resolves.toBe(2);
    for (const issued of [a1, a2]) {
      await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({ ok: false, reason: "revoked" });
    }
    expect((await service.resolveSession("vistoria", b1.token.reveal())).ok).toBe(true);
  });

  it("global preservando a sessão atual (ex.: troca de senha)", async () => {
    const { fake, service } = setup();
    const account = fake.addAccount();
    const current = await login(service, account.id);
    const other = await login(service, account.id);
    await expect(
      service.revokeAllSessions(account.id, "password_changed", { exceptSessionId: current.principal.sessionId }),
    ).resolves.toBe(1);
    expect((await service.resolveSession("vistoria", current.token.reveal())).ok).toBe(true);
    expect((await service.resolveSession("vistoria", other.token.reveal())).ok).toBe(false);
  });
});

describe("rotação e token rotacionado (P1.3.3B.2: só recusa, nada é revogado)", () => {
  it("rotação: novo token, mesma família, mesma expiração absoluta; antigo revogado como rotated", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    fake.advance(MIN);
    const rotated = await service.rotateSession(issued.principal);
    expect(rotated).not.toBeNull();
    expect(rotated!.token.reveal()).not.toBe(issued.token.reveal());
    expect(rotated!.principal.familyId).toBe(issued.principal.familyId);
    expect(rotated!.principal.sessionId).not.toBe(issued.principal.sessionId);
    expect(rotated!.principal.absoluteExpiresAt).toEqual(issued.principal.absoluteExpiresAt);
    expect(fake.sessions[0]!.revoked_reason).toBe("rotated");
    expect((await service.resolveSession("vistoria", rotated!.token.reveal())).ok).toBe(true);
  });

  it("token rotacionado → recusado como 'rotated'; sucessora segue válida; nada revogado nem gravado", async () => {
    const { fake, service } = setup();
    const account = fake.addAccount();
    const issued = await login(service, account.id);
    const successor = (await service.rotateSession(issued.principal))!;
    const before = JSON.stringify(fake.sessions);
    const statementsBefore = fake.statements.length;

    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({ ok: false, reason: "rotated" });

    // Só leitura: nenhuma revogação de família, nenhuma auditoria, nenhuma alteração.
    expect(fake.statements.slice(statementsBefore)).toEqual([FIND_SESSION_BY_HASH_SQL]);
    expect(JSON.stringify(fake.sessions)).toBe(before);
    await expect(service.resolveSession("vistoria", successor.token.reveal())).resolves.toMatchObject({ ok: true });
  });

  it("apresentações repetidas do token antigo (requisições paralelas) não escrevem no banco", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    const successor = (await service.rotateSession(issued.principal))!;
    const statementsBefore = fake.statements.length;

    const results = await Promise.all(
      Array.from({ length: 5 }, () => service.resolveSession("vistoria", issued.token.reveal())),
    );
    expect(results).toEqual(Array.from({ length: 5 }, () => ({ ok: false, reason: "rotated" })));
    expect(new Set(fake.statements.slice(statementsBefore))).toEqual(new Set([FIND_SESSION_BY_HASH_SQL]));
    expect(fake.sessions.filter((s) => s.revoked_at === null).map((s) => s.id)).toEqual([successor.principal.sessionId]);
  });

  it("token rotacionado não é aceito nem prolongado, nem depois do intervalo de renovação", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    await service.rotateSession(issued.principal);
    const old = fake.sessions.find((s) => s.id === issued.principal.sessionId)!;
    const snapshot = { ...old };

    fake.advance(10 * MIN); // além do intervalo de 5 min: uma sessão válida seria renovada
    await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({ ok: false, reason: "rotated" });
    expect(fake.statements).not.toContain(TOUCH_SESSION_SQL);
    expect(old).toEqual(snapshot);
  });

  it("produto verificado primeiro: token de Vistoria (atual ou rotacionado) no Consulta não afeta sessão alguma", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id, "vistoria");
    const successor = (await service.rotateSession(issued.principal))!;
    fake.advance(10 * MIN); // renovação devida para a sucessora
    const before = JSON.stringify(fake.sessions);
    const statementsBefore = fake.statements.length;

    for (const token of [issued.token.reveal(), successor.token.reveal()]) {
      await expect(service.resolveSession("consulta", token)).resolves.toEqual({ ok: false, reason: "wrong_product" });
    }
    expect(fake.statements.slice(statementsBefore)).toEqual([FIND_SESSION_BY_HASH_SQL, FIND_SESSION_BY_HASH_SQL]);
    expect(JSON.stringify(fake.sessions)).toBe(before);
    await expect(service.resolveSession("vistoria", successor.token.reveal())).resolves.toMatchObject({ ok: true });
  });

  it("revogação por outros motivos continua 'revoked' (logout, logout global, admin)", async () => {
    const { fake, service } = setup();
    const account = fake.addAccount();
    const viaLogout = await login(service, account.id);
    await service.revokeSession(viaLogout.principal.sessionId, "logout");
    const viaAdmin = await login(service, account.id);
    await service.revokeSession(viaAdmin.principal.sessionId, "admin");
    const viaLogoutAll = await login(service, account.id);
    await service.revokeAllSessions(account.id, "logout_all");
    for (const issued of [viaLogout, viaAdmin, viaLogoutAll]) {
      await expect(service.resolveSession("vistoria", issued.token.reveal())).resolves.toEqual({ ok: false, reason: "revoked" });
    }
  });

  it("revokeSessionFamily (repositório, uso manual) revoga só a família da conta dona", async () => {
    const { fake, service } = setup();
    const a = fake.addAccount();
    const b = fake.addAccount();
    const familyOne = await login(service, a.id);
    const familyOneNext = (await service.rotateSession(familyOne.principal))!;
    const familyTwo = await login(service, a.id);
    const otherAccount = await login(service, b.id);

    // Conta errada: nada acontece.
    await expect(revokeSessionFamily(fake.db, familyOne.principal.familyId, b.id, "admin")).resolves.toBe(0);
    await expect(revokeSessionFamily(fake.db, familyOne.principal.familyId, a.id, "admin")).resolves.toBe(1);
    expect((await service.resolveSession("vistoria", familyOneNext.token.reveal())).ok).toBe(false);
    expect((await service.resolveSession("vistoria", familyTwo.token.reveal())).ok).toBe(true);
    expect((await service.resolveSession("vistoria", otherAccount.token.reveal())).ok).toBe(true);
  });

  it("duas rotações da mesma sessão: só uma sucessora válida", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    const results = await Promise.all([service.rotateSession(issued.principal), service.rotateSession(issued.principal)]);
    expect(results.filter(Boolean)).toHaveLength(1);
    const active = fake.sessions.filter((s) => s.revoked_at === null);
    expect(active).toHaveLength(1);
  });

  it("rotação de sessão revogada, expirada ou de conta inativa → null", async () => {
    const { fake, service } = setup();
    const account = fake.addAccount();
    const revoked = await login(service, account.id);
    await service.revokeSession(revoked.principal.sessionId, "logout");
    await expect(service.rotateSession(revoked.principal)).resolves.toBeNull();

    const expiring = await login(service, account.id);
    fake.advance(31 * MIN);
    await expect(service.rotateSession(expiring.principal)).resolves.toBeNull();

    const fresh = await login(service, account.id);
    account.status = "disabled";
    await expect(service.rotateSession(fresh.principal)).resolves.toBeNull();
  });

  it("rotação preserva empresa ativa e MFA gravados (sem alterá-los)", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    const mfaAt = new Date("2026-12-02T12:00:00.000Z");
    Object.assign(fake.sessions[0]!, { active_tenant_id: "11111111-1111-4111-8111-111111111111", mfa_verified_at: mfaAt });
    const rotated = (await service.rotateSession(issued.principal))!;
    expect(rotated.principal).toMatchObject({
      activeTenantId: "11111111-1111-4111-8111-111111111111",
      tenantMembershipVerified: false,
      mfaVerifiedAt: mfaAt,
    });
  });
});

describe("hash e entrada do banco", () => {
  it("a busca usa o SHA-256 do token, nunca o token", async () => {
    const { fake, service } = setup();
    const issued = await login(service, fake.addAccount().id);
    const spy = vi.spyOn(fake.db, "query");
    await service.resolveSession("vistoria", issued.token.reveal());
    const [, values] = spy.mock.calls[0]!;
    expect((values![0] as Buffer).equals(hashSessionToken(issued.token.reveal()))).toBe(true);
    expect(JSON.stringify(spy.mock.calls)).not.toContain(issued.token.reveal());
  });
});
