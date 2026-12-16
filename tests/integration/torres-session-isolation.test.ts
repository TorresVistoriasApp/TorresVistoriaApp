// @vitest-environment node
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app";
import { loadConfig } from "../../server/src/config/env";
import type { LoginService } from "../../server/src/modules/auth/login/login-service";
import type { PrincipalLoader, TenantRole } from "../../server/src/modules/auth/principal/load-principal";
import { createSessionIdentityService } from "../../server/src/modules/auth/session/session-identity";
import { createSessionService } from "../../server/src/modules/auth/session/session-service";
import { createFakeSessionDb } from "../server/support/fake-session-db";
import { fakeIndexedDb, fakeLocalStorage } from "../helpers/fake-browser-storage";

/**
 * Isolamento entre abas no modo Torres, ponta a ponta: servidor REAL (`buildApp`, sobre
 * o banco falso), cliente HTTP, controlador, identidade e armazenamento REAIS. Cada aba
 * é uma carga própria dos módulos; as duas dividem o pote de cookies, o IndexedDB e o
 * localStorage, como no navegador. Nenhuma aba avisa a outra.
 */

const ORIGIN = "http://localhost:3000";
const COOKIE = "torres_vistoria_sid";
const DRAFTS = "torres-api:torres-vistoria-offline";

let idb: ReturnType<typeof fakeIndexedDb>;
let disk: Map<string, string>;
const apps: FastifyInstance[] = [];
const disposers: Array<() => void> = [];

beforeEach(() => {
  idb = fakeIndexedDb();
  disk = new Map();
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", fakeLocalStorage(disk));
  vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
});
afterEach(async () => {
  while (disposers.length) disposers.pop()!();
  await Promise.all(apps.splice(0).map((app) => app.close()));
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function server() {
  const config = loadConfig({ NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" });
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  const members = new Map<string, { id: string; tenantId: string }>();
  const login = {
    login: async ({ email }: { email: string }) => {
      const member = members.get(email)!;
      const created = (await sessions.createSession({ product: "vistoria", accountId: member.id, principalType: "TENANT_MEMBER" }))!;
      const issued = (await sessions.switchActiveTenant(created.principal, member.tenantId))!;
      const role = fake.memberships.find((m) => m.account_id === member.id && m.tenant_id === member.tenantId)!.role;
      return { ok: true, issued, identity: { principalType: "TENANT_MEMBER", activeTenantId: member.tenantId, role, tenantSelectionRequired: false }, previousRevoked: false, rehash: "not_needed" };
    },
    logout: async (product: "vistoria", token: string) => {
      const resolved = await sessions.resolveSession(product, token);
      return resolved.ok ? sessions.revokeSession(resolved.principal.sessionId, "logout") : false;
    },
  } as unknown as LoginService;
  const principals: PrincipalLoader = {
    loadPrincipal: async (session) => {
      const membership = fake.memberships.find((m) => m.account_id === session.accountId && m.tenant_id === session.activeTenantId);
      if (!membership) return { ok: false, reason: "tenant_not_selected" };
      return {
        ok: true,
        principal: { type: "TENANT_MEMBER", accountId: session.accountId, sessionId: session.sessionId, tenantId: membership.tenant_id, membershipId: "m", role: membership.role as TenantRole },
      };
    },
  };
  const db = {
    query: async (_text: string, [sessionId, accountId]: unknown[] = []) => {
      const row = fake.sessions.find((s) => s.id === sessionId && s.account_id === accountId && s.revoked_at === null);
      const email = [...members].find(([, member]) => member.id === accountId)?.[0];
      return { rows: row ? [{ account_id: accountId, email, tenant_id: row.active_tenant_id, tenant_display_name: null }] : [], rowCount: row ? 1 : 0 };
    },
  } as Parameters<typeof createSessionIdentityService>[0]["db"];
  const app = await buildApp({ config, database: null, sessions, principals, login, sessionIdentity: createSessionIdentityService({ db, principals }) });
  apps.push(app);

  /** O navegador: um pote de cookies para todas as abas. */
  const jar = new Map<string, string>();
  const requests: Array<{ path: string; status: number }> = [];
  let held: { path: string; until: Promise<void> } | null = null;
  let answered: { path: string; run: () => void } | null = null;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const response = await app.inject({
      method: init.method as "GET",
      url,
      headers: {
        ...(init.headers as Record<string, string>),
        ...(init.method === "GET" ? {} : { origin: ORIGIN }),
        ...(jar.size ? { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
      },
      ...(init.body ? { payload: init.body as string } : {}),
    });
    for (const cookie of [response.headers["set-cookie"] ?? []].flat()) {
      const [pair = "", ...attributes] = String(cookie).split("; ");
      const [name = "", value = ""] = pair.split("=");
      if (attributes.includes("Max-Age=0")) jar.delete(name);
      else jar.set(name, value);
    }
    requests.push({ path: url, status: response.statusCode });
    if (answered && url.includes(answered.path)) {
      answered.run();
      answered = null;
    }
    if (held && url.includes(held.path)) await held.until;
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
  });

  const tenants = { X: fake.addTenant("active"), Y: fake.addTenant("active") };
  const person = (email: string, roles: Partial<Record<keyof typeof tenants, TenantRole>>, first: keyof typeof tenants = "X") => {
    const { id } = fake.addAccount();
    for (const [tenant, role] of Object.entries(roles)) fake.addMembership(id, tenants[tenant as "X"], role);
    members.set(email, { id, tenantId: tenants[first] });
    return id;
  };
  const activeSessions = (accountId: string) => fake.sessions.filter((s) => s.account_id === accountId && s.revoked_at === null).length;
  /** O servidor processa, mas a resposta só chega quando o teste soltar. */
  const holdResponse = (path: string) => {
    let release!: () => void;
    held = { path, until: new Promise((resolve) => (release = resolve)) };
    return () => {
      held = null;
      release();
    };
  };
  /** Executa `run` uma vez, com o servidor já tendo processado e antes de a resposta chegar. */
  const onceAnswered = (path: string, run: () => void) => void (answered = { path, run });
  return { fake, sessions, jar, requests, tenants, person, activeSessions, holdResponse, onceAnswered };
}

async function openTab() {
  vi.resetModules();
  const [{ createTorresAuthRuntime }, { createTorresAuthBindings }, api, contexts, { offlineStoreFor }, constants, { torresErrorKind }, localData, signOut] = await Promise.all([
    import("@/app/torres/torres-auth-runtime"),
    import("@/app/torres/torres-auth-session"),
    import("@/infra/torres-api"),
    import("@/shared/lib/session-storage"),
    import("@/modules/torres-vistoria/draft/lib/offline-store"),
    import("@/modules/torres-vistoria/draft/lib/constants"),
    import("@/core/auth/torres"),
    import("@/app/torres/torres-local-data"),
    import("@/app/torres/torres-sign-out"),
  ]);
  const runtime = createTorresAuthRuntime();
  disposers.push(() => runtime.dispose());
  const authApi = api.createTorresAuthApi();
  const { actions } = createTorresAuthBindings(runtime, authApi);
  const business = api.createTorresVistoriaApi();
  const context = () => contexts.currentStorageContext();
  /** O que `TorresApp` faz a cada sessão publicada: confirmar a identidade. */
  const identify = async () => {
    const state = runtime.controller.getState();
    return state.status === "authenticated" ? actions.getIdentity(state.session) : null;
  };
  const kind = (promise: Promise<unknown>) => promise.then(() => "ok", (error: unknown) => (error instanceof Error && error.name === "StaleOperationError" ? error.name : torresErrorKind(error)));
  return {
    runtime, actions, context, identify, kind, contexts, localData,
    /** Trabalho encontrado, por empresa; lança se não deu para verificar. */
    work: async () => {
      const report = await localData.readTorresLocalWork();
      if (report.status === "unknown") throw new Error("desconhecido");
      return report.status === "found" ? report.work : [];
    },
    /**
     * A saída em duas metades, para a aba "congelar" entre elas: o servidor aceita e o
     * registro é confirmado; `cleanUp` é o que o controlador faz em seguida.
     */
    requestExit: () => localData.recordTorresExit(() => authApi.logout()),
    cleanUp: () => localData.clearTorresLocalData(),
    /** A página fecha depois de enviar o pedido: a resposta nunca chega a ela. */
    closeWhileLeaving: async () => {
      void localData.recordTorresExit(() => new Promise(() => undefined));
      await vi.waitFor(() => expect(registered()).toHaveLength(1));
      await vi.waitFor(() => expect(JSON.stringify(idb.dump(context().name("torres-vistoria-offline")))).toContain(registered()[0]!.id));
    },
    status: () => {
      const state = runtime.controller.getState();
      return state.status === "error" ? state.error : state.status;
    },
    /** "Sair" como na tela: pergunta se houver trabalho, e só então fala com o servidor. */
    signOut: async (answer: boolean | ((prompt: unknown) => boolean)) => {
      const prompts: Array<{ kind: string; text: string }> = [];
      const proceed = await signOut.confirmSignOut({
        readWork: localData.readTorresLocalWork,
        isCurrent: context().isCurrent,
        ask: async (prompt) => {
          prompts.push({ kind: prompt.kind, text: signOut.describeSignOutPrompt(prompt, () => null).description });
          return typeof answer === "function" ? answer(prompt) : answer;
        },
      });
      if (proceed) await actions.logout();
      return { proceed, prompts };
    },
    load: async () => {
      await runtime.controller.start();
      return identify();
    },
    login: async (email: string) => {
      await actions.login({ email, password: "x" });
      return identify();
    },
    /** Dado de negócio. Sem banco, o servidor real responde 503 depois de autorizar. */
    read: () => kind(business.listInspectionTypes()),
    save: (mark: string, target = context()) => kind(offlineStoreFor(target).saveInspectionUpdate({ inspectionId: mark, payload: {}, updatedAt: "1" })),
    pending: async () => (await offlineStoreFor(context()).listInspectionUpdates()).map((row) => row.inspectionId),
    pointerKey: () => constants.activeDraftStorageKey(context()),
  };
}
const EXIT_DB = "torres-api:torres-exit-register";
type RegisteredExit = { id: string; accountId: string; sessionId: string; confirmed: boolean; tenantIds: string[]; at: number };
const registered = () => (idb.dump(EXIT_DB)?.exits ?? []) as RegisteredExit[];
const AUTHORIZED = "unavailable";
/** Troca a consulta de bancos do navegador (`undefined`: a API não existe). */
const idbListing = (databases: (() => Promise<{ name: string; version: number }[]>) | undefined) => void Object.assign(idb, { databases });
const saved = (tenantId: string, accountId: string) =>
  (idb.dump(`${DRAFTS}:${tenantId}:${accountId}`)?.pending_inspection_updates ?? []).map((row) => (row as { inspectionId: string }).inspectionId);

describe("duas contas na mesma empresa", () => {
  it("B entra por outra aba: a tela de A não lê, não grava em B, e passa a mostrar B com o papel de B", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "SUPER_ADMIN" });
    const b = s.person("b@x.test", { X: "INSPECTOR" });
    const first = await openTab();
    await first.login("a@x.test");
    const fromA = first.context();
    expect(fromA).toMatchObject({ provider: "torres", accountId: a, tenantId: s.tenants.X });
    expect(await first.read()).toBe(AUTHORIZED);
    await first.save("de-a");

    const second = await openTab();
    await second.load();
    await second.login("b@x.test");
    await second.save("de-b");

    expect(await first.read()).toBe("session_changed");
    // O 409 fez a aba perguntar ao servidor, sem esperar foco nem aviso.
    await vi.waitFor(() => expect(first.runtime.controller.getState()).toMatchObject({ session: { role: "INSPECTOR" } }));
    expect((await first.identify())!.account.id).toBe(b);
    expect(first.context()).toMatchObject({ accountId: b, tenantId: s.tenants.X });
    expect(await first.save("atrasada", fromA)).toBe("StaleOperationError");
    expect(await first.pending()).toEqual(["de-b"]);
    expect(await first.read()).toBe(AUTHORIZED);
    expect(saved(s.tenants.X, b)).toEqual(["de-b"]);
  });

  it("\"Sair\" na tela antiga de A não encerra B, não apaga nada (a saída não aconteceu) e mostra B", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    const b = s.person("b@x.test", { X: "INSPECTOR" });
    const first = await openTab();
    await first.login("a@x.test");
    await first.save("de-a");
    const second = await openTab();
    await second.load();
    await second.login("b@x.test");
    await second.save("de-b");

    const state = await first.actions.logout();
    expect(state).toMatchObject({ status: "authenticated" });
    expect((await first.identify())!.account.id).toBe(b);
    expect(s.activeSessions(b)).toBe(1);
    expect(saved(s.tenants.X, a)).toEqual(["de-a"]);
    expect(await first.pending()).toEqual(["de-b"]);
    expect(saved(s.tenants.X, b)).toEqual(["de-b"]);
    expect(await second.read()).toBe(AUTHORIZED);
  });
});

describe("uma conta, duas empresas", () => {
  it("cada empresa tem seu espaço; trocar não traz os dados nem os ponteiros da outra", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    const inX = tab.context();
    const pointerX = tab.pointerKey();
    disk.set(pointerX, "rascunho-x");
    // Dados de outra conta na MESMA empresa de destino: também não podem aparecer.
    idb.plant(`${DRAFTS}:${s.tenants.Y}:outra-conta`, { pending_inspection_updates: [{ inspectionId: "alheia" }] });

    await tab.actions.switchTenant(s.tenants.Y);
    expect(tab.context().isCurrent()).toBe(false);
    await tab.identify();
    expect(tab.context()).toMatchObject({ accountId: a, tenantId: s.tenants.Y });
    expect(tab.context().sessionId).not.toBe(inX.sessionId);
    expect(tab.pointerKey()).not.toBe(pointerX);
    expect(disk.get(tab.pointerKey())).toBeUndefined();
    expect(await tab.pending()).toEqual([]);
    expect(await tab.save("atrasada", inX)).toBe("StaleOperationError");
    await tab.save("de-y");
    expect(saved(s.tenants.X, a)).toEqual([]);
    expect(disk.get(pointerX)).toBe("rascunho-x");
    expect(saved(s.tenants.Y, a)).toEqual(["de-y"]);
    expect(saved(s.tenants.Y, "outra-conta")).toEqual(["alheia"]);
  });

  it("outra aba trocou a empresa: a tela da empresa antiga não lê nem troca, e a escolha da outra aba fica", async () => {
    const s = await server();
    s.person("a@x.test", { X: "INSPECTOR", Y: "SUPER_ADMIN" });
    const first = await openTab();
    await first.login("a@x.test");
    const second = await openTab();
    await second.load();
    await second.actions.switchTenant(s.tenants.Y);

    expect(await first.kind(first.actions.switchTenant(s.tenants.X))).toBe("session_changed");
    expect(first.runtime.controller.getState()).toMatchObject({ session: { activeTenantId: s.tenants.Y, role: "SUPER_ADMIN" } });
    await first.identify();
    expect(first.context().tenantId).toBe(s.tenants.Y);
    expect(await second.kind(second.actions.revalidate())).toBe("ok");
    expect(second.runtime.controller.getState()).toMatchObject({ session: { activeTenantId: s.tenants.Y } });
  });
});

describe("mesma conta, outra sessão", () => {
  it("login novo em outra aba: as operações da sessão antiga param, mesmo com conta e empresa iguais", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    const first = await openTab();
    await first.login("a@x.test");
    const old = first.context();
    const second = await openTab();
    await second.login("a@x.test");
    expect(second.context()).toMatchObject({ accountId: a, tenantId: s.tenants.X });
    expect(second.context().sessionId).not.toBe(old.sessionId);

    expect(await first.read()).toBe("session_changed");
    await first.actions.revalidate();
    await first.identify();
    expect(first.context().sessionId).toBe(second.context().sessionId);
    expect(await first.save("atrasada", old)).toBe("StaleOperationError");
    expect(await first.save("nova")).toBe("ok");
  });

  it("as duas abas na MESMA sessão: depois do logout em uma, a outra, sem aviso, não grava nem lê", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    const first = await openTab();
    await first.login("a@x.test");
    const second = await openTab();
    await second.load();
    expect(second.context().sessionId).toBe(first.context().sessionId);
    await second.save("antes");

    await first.actions.logout();
    expect(second.context().isCurrent()).toBe(true);
    expect(await second.save("depois")).toBe("StaleOperationError");
    expect(saved(s.tenants.X, a)).toEqual([]);
    expect(await second.read()).toBe("unauthorized");
  });

  it("sessão revogada no servidor: 401, a aba encerra o contexto e não grava mais", async () => {
    const s = await server();
    s.person("a@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    const old = tab.context();
    await s.sessions.revokeSession(old.sessionId!, "user_revoked");
    expect(await tab.read()).toBe("unauthorized");
    await tab.actions.revalidate();
    expect(tab.runtime.controller.getState().status).toBe("unauthenticated");
    expect(await tab.save("depois", old)).toBe("StaleOperationError");
    expect(await tab.read()).toBe("session_changed");
  });
});

describe("trabalho não enviado é preservado por conta e empresa (P1.5.3.4)", () => {
  it("trocar de empresa e voltar: cada empresa reencontra o seu; a sessão antiga não grava mais, nem em outra aba", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    const stale = await openTab();
    await stale.load();
    await tab.save("x1");
    await tab.actions.switchTenant(s.tenants.Y);
    await tab.identify();
    expect(await tab.pending()).toEqual([]);
    await tab.save("y1");

    // A aba parada em X não soube da troca: a gravação dela é recusada no disco, e nada se perde.
    expect(stale.context().isCurrent()).toBe(true);
    expect(await stale.save("de-sessao-antiga")).toBe("StaleOperationError");

    await tab.actions.switchTenant(s.tenants.X);
    await tab.identify();
    expect(await tab.pending()).toEqual(["x1"]);
    expect(await tab.save("x2")).toBe("ok");
    expect(saved(s.tenants.X, a)).toEqual(["x1", "x2"]);
    expect(saved(s.tenants.Y, a)).toEqual(["y1"]);
  });

  it("sessão expirada ou revogada: fica guardado; outra conta da mesma empresa não vê; a mesma conta, confirmada, reencontra", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    s.person("b@x.test", { X: "SUPER_ADMIN" });
    const tab = await openTab();
    await tab.login("a@x.test");
    await tab.save("trabalho");
    const old = tab.context();
    await s.sessions.revokeSession(old.sessionId!, "admin");
    await tab.actions.revalidate();
    expect(tab.runtime.controller.getState().status).toBe("unauthenticated");
    expect(await tab.kind(tab.pending())).toBe("StaleOperationError");

    await tab.login("b@x.test");
    expect(await tab.pending()).toEqual([]);
    await tab.save("de-b");
    await tab.actions.logout();
    expect(saved(s.tenants.X, a)).toEqual(["trabalho"]);

    await tab.login("a@x.test");
    expect(await tab.pending()).toEqual(["trabalho"]);
    expect(await tab.save("antiga", old)).toBe("StaleOperationError");
    expect(await tab.save("continua")).toBe("ok");
  });

  it("login novo da mesma conta por cima da sessão aberta: preserva, e só a sessão nova grava", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    await tab.save("antes");
    const old = tab.context();
    await tab.login("a@x.test");
    expect(tab.context().sessionId).not.toBe(old.sessionId);
    expect(await tab.save("antiga", old)).toBe("StaleOperationError");
    await tab.save("depois");
    expect(saved(s.tenants.X, a)).toEqual(["antes", "depois"]);
  });

  it("saída pedida e confirmada: apaga os dados da conta em TODAS as empresas dela, e só os dela", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    const b = s.person("b@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("b@x.test");
    await tab.save("de-b");
    await tab.login("a@x.test");
    await tab.save("x1");
    disk.set(tab.pointerKey(), "rascunho-x");
    await tab.actions.switchTenant(s.tenants.Y);
    await tab.identify();
    await tab.save("y1");
    await tab.actions.logout();
    expect(saved(s.tenants.X, a)).toEqual([]);
    expect(saved(s.tenants.Y, a)).toEqual([]);
    expect([...disk.keys()].filter((key) => key.endsWith(a))).toEqual([]);
    expect(saved(s.tenants.X, b)).toEqual(["de-b"]);
  });

  it("sessão que expirou e depois \"Sair\": a saída confirmada apaga, mesmo com a sessão já encerrada neste aparelho por outra aba", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    const first = await openTab();
    await first.login("a@x.test");
    const second = await openTab();
    await second.load();
    await second.save("trabalho");
    await s.sessions.revokeSession(first.context().sessionId!, "admin");
    await second.actions.revalidate();
    expect(saved(s.tenants.X, a)).toEqual(["trabalho"]);
    // Esta aba ainda mostra a conta, e o servidor confirma a saída (204 idempotente).
    await first.actions.logout();
    expect(saved(s.tenants.X, a)).toEqual([]);
  });

  it("\"Sair\" na tela antiga não apaga o trabalho da mesma conta num login mais novo", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    const first = await openTab();
    await first.login("a@x.test");
    const second = await openTab();
    await second.login("a@x.test");
    await second.save("novo");
    // Antes de sair, a leitura recusada já bloqueou o espaço desta aba; "Sair" ainda declara a sessão antiga.
    const reading = first.read();
    expect(await reading).toBe("session_changed");
    expect(first.context().isCurrent()).toBe(false);
    await first.actions.logout();
    expect(s.activeSessions(a)).toBeGreaterThan(0);
    expect(await second.read()).toBe(AUTHORIZED);
    expect(saved(s.tenants.X, a)).toEqual(["novo"]);
  });

  it("o backend não confirma a identidade: o espaço é bloqueado na hora e só reabre com a confirmação", async () => {
    const s = await server();
    s.person("a@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    await tab.save("trabalho");
    // Vínculo suspenso no servidor: a sessão existe, a identidade é recusada.
    const membership = s.fake.memberships[0]!;
    const removed = s.fake.memberships.splice(0, 1);
    expect(await tab.kind(tab.identify())).not.toBe("ok");
    expect(tab.context().isCurrent()).toBe(false);
    expect(await tab.save("bloqueada")).toBe("StaleOperationError");
    expect(await tab.kind(tab.pending())).toBe("StaleOperationError");
    s.fake.memberships.push(...removed);
    expect(membership).toBe(removed[0]);
    await tab.identify();
    expect(await tab.pending()).toEqual(["trabalho"]);
  });

  it("sem rede o espaço aberto continua servindo; recarregar sem servidor não abre espaço nenhum", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    await tab.save("antes");
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await tab.kind(tab.identify())).toBe("network");
    expect(await tab.save("offline")).toBe("ok");

    const reloaded = await openTab();
    await reloaded.load();
    expect(reloaded.runtime.controller.getState().status).toBe("error");
    expect(reloaded.context().isCurrent()).toBe(false);
    expect(await reloaded.kind(reloaded.pending())).toBe("StaleOperationError");
    expect(saved(s.tenants.X, a)).toEqual(["antes", "offline"]);
  });

  it("falha ao encerrar o espaço: bloqueio, nada abre e nada se perde; a nova tentativa conclui", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    await tab.save("x1");
    idb.fail(true);
    await tab.actions.switchTenant(s.tenants.Y);
    expect(tab.runtime.controller.getState()).toEqual({ status: "error", error: "cleanup_failed" });
    expect(tab.context().isCurrent()).toBe(false);
    idb.fail(false);
    await tab.actions.revalidate();
    await tab.identify();
    expect(tab.context().tenantId).toBe(s.tenants.Y);
    expect(saved(s.tenants.X, a)).toEqual(["x1"]);
  });
});

describe("\"Sair\" pergunta, e a limpeza interrompida é retomada", () => {
  const failDrafts = () => idb.fail((name) => name.startsWith(DRAFTS));

  async function withWork() {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    await tab.save("x1");
    await tab.actions.switchTenant(s.tenants.Y);
    await tab.identify();
    await tab.save("y1");
    await tab.save("y2");
    const left = () => ({ x: saved(s.tenants.X, a), y: saved(s.tenants.Y, a) });
    return { s, a, tab, left };
  }
  const KEPT = { x: ["x1"], y: ["y1", "y2"] };
  const GONE = { x: [], y: [] };

  it("sem trabalho guardado: sai sem perguntar", async () => {
    const s = await server();
    s.person("a@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    expect(await tab.signOut(false)).toEqual({ proceed: true, prompts: [] });
    expect(tab.status()).toBe("unauthenticated");
    expect(registered()).toEqual([]);
  });

  it("com trabalho em duas empresas: a pergunta conta as duas; cancelar mantém a sessão e os dados, sem falar com o servidor", async () => {
    const { s, tab, left } = await withWork();
    s.requests.length = 0;
    const { proceed, prompts } = await tab.signOut(false);
    expect(proceed).toBe(false);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.text).toMatch(/em todas as empresas/);
    expect(prompts[0]!.text).toMatch(/1 vistoria alterada/);
    expect(prompts[0]!.text).toMatch(/2 vistorias alteradas/);
    expect(prompts[0]!.text).toMatch(/não é possível recuperá-lo/);
    expect(s.requests.some((request) => request.path.includes("logout"))).toBe(false);
    expect(left()).toEqual(KEPT);
    expect(tab.status()).toBe("authenticated");
    expect(registered()).toEqual([]);
    expect(await tab.save("y3")).toBe("ok");
  });

  it("confirmado e aceito pelo servidor: apaga nas duas empresas e conclui o registro", async () => {
    const { tab, left } = await withWork();
    await tab.signOut(true);
    expect(left()).toEqual(GONE);
    expect(tab.status()).toBe("unauthenticated");
    expect(registered()).toEqual([]);
  });

  it("sem conseguir ler o aparelho: não sai às cegas; a nova tentativa pergunta de verdade", async () => {
    const { tab, left } = await withWork();
    idb.unavailable(true);
    const kinds: string[] = [];
    const result = await tab.signOut((prompt) => {
      const { kind } = prompt as { kind: string };
      kinds.push(kind);
      idb.unavailable(false);
      return kind === "unverified";
    });
    expect(kinds).toEqual(["unverified", "discard"]);
    expect(result.proceed).toBe(false);
    expect(left()).toEqual(KEPT);
  });

  it("falha de rede ao sair: continua conectado, nada é apagado e o registro é retirado; expirar depois também não apaga", async () => {
    const { s, tab, left } = await withWork();
    const online = globalThis.fetch;
    vi.stubGlobal("fetch", async () => {
      throw new TypeError("Failed to fetch");
    });
    expect(await tab.kind(tab.signOut(true))).toBe("network");
    expect(tab.status()).toBe("authenticated");
    expect(registered()).toEqual([]);
    vi.stubGlobal("fetch", online);
    await s.sessions.revokeSession(tab.context().sessionId!, "admin");
    await tab.actions.revalidate();
    expect(tab.status()).toBe("unauthenticated");
    expect(left()).toEqual(KEPT);
  });

  it("servidor recusa (a conta entrou de novo em outra aba): nada é apagado e o registro é retirado", async () => {
    const { s, a, tab } = await withWork();
    const second = await openTab();
    await second.login("a@x.test");
    await second.save("novo");
    await tab.actions.logout();
    expect(saved(s.tenants.X, a)).toEqual(["x1", "novo"]);
    expect(saved(s.tenants.Y, a)).toEqual(["y1", "y2"]);
    expect(registered()).toEqual([]);
    expect(await second.read()).toBe(AUTHORIZED);
  });

  it.each([1, 2])("limpeza interrompida, %i recarga(s): continua bloqueado, sem login nem espaço; ao conseguir, conclui e libera", async (reloads) => {
    const { s, tab, left } = await withWork();
    s.onceAnswered("logout", failDrafts);
    await tab.signOut(true);
    expect(tab.status()).toBe("cleanup_failed");
    expect(registered()).toMatchObject([{ confirmed: true }]);

    let current = tab;
    for (let count = 0; count < reloads; count += 1) {
      current = await openTab();
      await current.load();
      expect(current.status()).toBe("cleanup_failed");
      expect(current.context().isCurrent()).toBe(false);
    }
    idb.fail(false);
    await current.actions.revalidate();
    expect(current.status()).toBe("unauthenticated");
    expect(left()).toEqual(GONE);
    expect(registered()).toEqual([]);
  });

  it("limpeza interrompida no meio (uma empresa apagada, a outra não): a retomada termina a que faltou", async () => {
    const { s, tab, left } = await withWork();
    s.onceAnswered("logout", () => idb.fail((name) => name.startsWith(`${DRAFTS}:${s.tenants.X}`)));
    await tab.signOut(true);
    expect(tab.status()).toBe("cleanup_failed");
    expect(left().x).toEqual(["x1"]);
    idb.fail(false);
    const reloaded = await openTab();
    await reloaded.load();
    expect(reloaded.status()).toBe("unauthenticated");
    expect(left()).toEqual(GONE);
  });

  it("com a limpeza pendente, outra conta da mesma empresa não entra; depois de concluída, entra e só a dela aparece", async () => {
    const { s, tab, left } = await withWork();
    s.person("b@x.test", { X: "INSPECTOR" });
    s.onceAnswered("logout", failDrafts);
    await tab.signOut(true);
    const reloaded = await openTab();
    // O login chega ao servidor, mas a tela não abre enquanto os dados de A não forem apagados.
    await reloaded.login("b@x.test").catch(() => undefined);
    expect(reloaded.status()).toBe("cleanup_failed");
    expect(reloaded.context().isCurrent()).toBe(false);
    idb.fail(false);
    await reloaded.actions.revalidate();
    await reloaded.identify();
    expect(reloaded.status()).toBe("authenticated");
    expect(await reloaded.pending()).toEqual([]);
    expect(left()).toEqual(GONE);
  });

  it("a MESMA conta entra de novo com a limpeza confirmada pendente: ela é concluída antes de o espaço abrir, e o trabalho novo fica", async () => {
    const { s, a, tab, left } = await withWork();
    s.onceAnswered("logout", failDrafts);
    await tab.signOut(true);
    idb.fail(false);
    const reloaded = await openTab();
    await reloaded.login("a@x.test");
    expect(left()).toEqual(GONE);
    await reloaded.save("novo");
    // A aba antiga, ainda bloqueada, tenta concluir a limpeza dela: não alcança o trabalho do login novo.
    await tab.actions.revalidate();
    expect(saved(s.tenants.X, a)).toEqual(["novo"]);
    expect(registered()).toEqual([]);
  });

  it("aba fechada logo depois de pedir a saída, com a conta ainda conectada: nada é apagado, e a sessão continua", async () => {
    const { tab, left } = await withWork();
    await tab.closeWhileLeaving();
    const alive = await openTab();
    await alive.load();
    expect(alive.status()).toBe("authenticated");
    expect(left()).toEqual(KEPT);
    expect(await alive.save("y3")).toBe("ok");
    // A saída seguinte é outro pedido, e conclui normalmente.
    await alive.signOut(true);
    expect(left()).toEqual(GONE);
  });

  it("saída que não pode ser registrada no aparelho: nem chega ao servidor", async () => {
    const { s, tab, left } = await withWork();
    s.requests.length = 0;
    idb.fail((name) => name === EXIT_DB);
    const set = vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("cheio", "QuotaExceededError");
    });
    await expect(tab.signOut(true)).rejects.toMatchObject({ name: "TorresExitNotRecordedError" });
    set.mockRestore();
    idb.fail(false);
    expect(s.requests.some((request) => request.path.includes("logout"))).toBe(false);
    expect(tab.status()).toBe("authenticated");
    expect(left()).toEqual(KEPT);
  });

  it("registro de saídas ilegível: com sessão, bloqueia; sem sessão, o login aparece", async () => {
    const { s, tab } = await withWork();
    idb.unavailable(true);
    const blocked = await openTab();
    await blocked.load();
    expect(blocked.status()).toBe("cleanup_failed");
    s.jar.clear();
    const anonymous = await openTab();
    await anonymous.load();
    expect(anonymous.status()).toBe("unauthenticated");
    void tab;
  });

  it("o registro do modo Torres não se mistura com o do Supabase nem conta como empresa", async () => {
    const { a, tab } = await withWork();
    disk.set(`torres:session-cleanup-pending:${a}`, "c|1|supabase");
    expect(await tab.work()).toHaveLength(2);
    await tab.signOut(true);
    expect(disk.get(`torres:session-cleanup-pending:${a}`)).toBe("c|1|supabase");
  });
});

describe("aba antiga nunca apaga trabalho novo (M1)", () => {
  /** A aba A está em X; `existed`: já havia trabalho (e portanto o espaço) quando ela pediu a saída. */
  async function suspended(existed: boolean) {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    const old = await openTab();
    await old.login("a@x.test");
    if (existed) await old.save("velho");
    else expect(idb.dump(`${DRAFTS}:${s.tenants.X}:${a}`)).toBeNull();
    return { s, a, old, inX: () => saved(s.tenants.X, a) };
  }
  const CASES = [["já existia", true], ["ainda não existia", false]] as const;

  it.each(CASES)("outra aba conclui a limpeza, a conta entra de novo e grava; a aba suspensa é retomada (o espaço %s)", async (_label, existed) => {
    const { a, old, inX } = await suspended(existed);
    await old.requestExit();
    expect(registered()).toMatchObject([{ accountId: a, confirmed: true }]);

    const other = await openTab();
    await other.load();
    expect(other.status()).toBe("unauthenticated");
    expect(inX()).toEqual([]);
    expect(registered()).toEqual([]);
    await other.login("a@x.test");
    await other.save("novo");
    disk.set(other.pointerKey(), "rascunho-novo");

    await old.cleanUp();
    expect(inX()).toEqual(["novo"]);
    expect(disk.get(other.pointerKey())).toBe("rascunho-novo");
    // Repetir também não apaga, e a sessão nova continua gravando.
    await old.cleanUp();
    expect(await other.save("novo-2")).toBe("ok");
    expect(inX()).toEqual(["novo", "novo-2"]);
  });

  it.each(CASES)("a conta entra de novo ANTES de a resposta do servidor chegar à aba antiga (o espaço %s)", async (_label, existed) => {
    const { s, old, inX } = await suspended(existed);
    const release = s.holdResponse("logout");
    const leaving = old.actions.logout();
    await vi.waitFor(() => expect(s.requests.at(-1)).toMatchObject({ path: expect.stringContaining("logout"), status: 204 }));
    const other = await openTab();
    await other.login("a@x.test");
    await other.save("novo");
    release();
    await leaving;
    expect(inX()).toEqual(existed ? ["velho", "novo"] : ["novo"]);
    expect(registered()).toEqual([]);
  });

  it("a sessão nova grava em OUTRA empresa, criada só depois da saída: nenhum espaço fora do pedido é alcançado", async () => {
    const { s, a, old } = await suspended(true);
    await old.requestExit();
    const other = await openTab();
    await other.login("a@x.test");
    await other.actions.switchTenant(s.tenants.Y);
    await other.identify();
    await other.save("novo-em-y");
    await old.cleanUp();
    expect(saved(s.tenants.Y, a)).toEqual(["novo-em-y"]);
  });

  it("a aba atrasada não retira nem substitui a saída mais recente, que conclui a própria limpeza", async () => {
    const { s, a, old, inX } = await suspended(true);
    await old.requestExit();
    const other = await openTab();
    await other.login("a@x.test");
    await other.save("novo");
    s.onceAnswered("logout", () => idb.fail((name) => name.startsWith(DRAFTS)));
    await other.actions.logout();
    const [recent] = registered();
    expect(recent).toMatchObject({ accountId: a, confirmed: true });
    idb.fail(false);

    await old.cleanUp();
    expect(registered()).toEqual([recent]);
    expect(inX()).toEqual(["novo"]);
    await other.actions.revalidate();
    expect(inX()).toEqual([]);
    expect(registered()).toEqual([]);
  });

  it("aba antiga que só pede a saída depois do login novo, já sem sessão no navegador: o pedido é recusado e nada é apagado", async () => {
    const { s, a, old, inX } = await suspended(true);
    const other = await openTab();
    await other.login("a@x.test");
    await other.save("novo");
    await s.sessions.revokeSession(other.context().sessionId!, "admin");
    s.jar.clear();
    await old.actions.logout();
    expect(s.requests.at(-1)).toMatchObject({ path: expect.stringContaining("logout"), status: 204 });
    expect(inX()).toEqual(["velho", "novo"]);
    expect(registered().filter((exit) => exit.accountId === a)).toEqual([]);
  });

  it("no disco: a gravação de uma sessão nova cancela a autorização de saídas de outra, mesmo sem passar pelo registro", async () => {
    const { s, a, old, inX } = await suspended(true);
    await old.requestExit();
    const { offlineStoreFor } = await import("@/modules/torres-vistoria/draft/lib/offline-store");
    const fresh = old.contexts.createTorresCleanupContext({ accountId: a, tenantId: s.tenants.X, sessionId: "sessao-nova" }).context;
    await offlineStoreFor(fresh).saveInspectionUpdate({ inspectionId: "novo", payload: {}, updatedAt: "1" });
    await old.cleanUp();
    expect(inX()).toEqual(["velho", "novo"]);
  });
});

describe("sem confirmação do servidor, nada é apagado (M3)", () => {
  async function withWork() {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    s.person("b@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    await tab.save("trabalho");
    return { s, a, tab, left: () => saved(s.tenants.X, a) };
  }
  const reload = async () => {
    const tab = await openTab();
    await tab.load();
    return tab;
  };

  it("1 e 2. saída só pedida e sessão expirada: o login aparece, os dados ficam, e a mesma conta os reencontra", async () => {
    const { s, tab, left } = await withWork();
    await tab.closeWhileLeaving();
    await s.sessions.revokeSession(tab.context().sessionId!, "expired");
    const back = await reload();
    expect(back.status()).toBe("unauthenticated");
    expect(back.context().isCurrent()).toBe(false);
    expect(left()).toEqual(["trabalho"]);
    expect(registered()).toMatchObject([{ confirmed: false }]);
    await reload();
    expect(left()).toEqual(["trabalho"]);

    await back.login("a@x.test");
    expect(await back.pending()).toEqual(["trabalho"]);
    expect(registered()).toEqual([]);
  });

  it("3. outra conta autenticada: entra no próprio espaço, sem ver nem apagar o da anterior", async () => {
    const { tab, left } = await withWork();
    await tab.closeWhileLeaving();
    const other = await openTab();
    await other.login("b@x.test");
    expect(other.status()).toBe("authenticated");
    expect(await other.pending()).toEqual([]);
    expect(left()).toEqual(["trabalho"]);
    await other.save("de-b");
    await other.signOut(true);
    expect(left()).toEqual(["trabalho"]);
  });

  it("4. falha de rede, com o servidor tendo aceitado ou não: nada é apagado, nem na volta", async () => {
    const { s, tab, left } = await withWork();
    const online = globalThis.fetch;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      await online(url, init);
      throw new TypeError("Failed to fetch");
    });
    expect(await tab.kind(tab.actions.logout())).toBe("network");
    const offline = await reload();
    expect(offline.status()).toBe("network");
    expect(offline.context().isCurrent()).toBe(false);
    vi.stubGlobal("fetch", online);
    expect(s.activeSessions(tab.context().accountId!)).toBe(0);
    expect((await reload()).status()).toBe("unauthenticated");
    expect(left()).toEqual(["trabalho"]);
    expect(registered()).toEqual([]);
  });

  it("5 e 7. confirmada, e a página recarrega durante a limpeza: fica bloqueado até concluir, e então apaga", async () => {
    const { s, tab, left } = await withWork();
    s.onceAnswered("logout", () => idb.fail((name) => name.startsWith(DRAFTS)));
    await tab.signOut(true);
    expect(registered()).toMatchObject([{ confirmed: true, sessionId: expect.any(String) }]);
    expect((await reload()).status()).toBe("cleanup_failed");
    expect(left()).toEqual(["trabalho"]);
    idb.fail(false);
    expect((await reload()).status()).toBe("unauthenticated");
    expect(left()).toEqual([]);
    expect(registered()).toEqual([]);
  });

  it("6. confirmação de uma saída anterior não vale para outra: nem a resposta atrasada, nem um registro sem autorização no espaço", async () => {
    const { s, a, tab, left } = await withWork();
    const release = s.holdResponse("logout");
    const leaving = tab.requestExit();
    await vi.waitFor(() => expect(s.requests.at(-1)!.path).toContain("logout"));
    const [first] = registered();
    // A conta volta, e a nova saída dela fica só pedida.
    const back = await openTab();
    await back.login("a@x.test");
    await back.closeWhileLeaving();
    const [second] = registered();
    expect(second!.id).not.toBe(first!.id);
    release();
    await leaving;
    expect(registered()).toEqual([second]);
    await tab.cleanUp();
    expect(left()).toEqual(["trabalho"]);

    // Registro confirmado da saída anterior que tenha sobrado no aparelho.
    idb.put(EXIT_DB, "exits", { ...first!, confirmed: true });
    s.jar.clear();
    expect((await reload()).status()).toBe("unauthenticated");
    expect(left()).toEqual(["trabalho"]);
    expect(registered()).toEqual([second]);
    expect(second).toMatchObject({ accountId: a, confirmed: false });
  });

  it("registro de versão anterior, ou ilegível, nunca vale como confirmação", async () => {
    const { a, left } = await withWork();
    disk.set(`torres-api:torres:session-cleanup-pending:${a}`, "corrompido");
    idb.put(EXIT_DB, "exits", { id: "sem-forma", confirmed: true });
    expect((await reload()).status()).toBe("authenticated");
    expect(left()).toEqual(["trabalho"]);
  });

  it("8. nova sessão da mesma conta antes da retomada: confirmada, limpa antes de abrir; só pedida, preserva", async () => {
    const { s, tab, left } = await withWork();
    await tab.requestExit();
    const back = await openTab();
    await back.login("a@x.test");
    expect(left()).toEqual([]);
    await back.save("novo");
    await back.closeWhileLeaving();
    await s.sessions.revokeSession(back.context().sessionId!, "expired");
    const again = await openTab();
    await again.login("a@x.test");
    expect(await again.pending()).toEqual(["novo"]);
    expect(await again.save("novo-2")).toBe("ok");
  });
});

describe("navegador que não informa os bancos existentes (M2)", () => {
  async function withWork() {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    await tab.save("x1");
    await tab.actions.switchTenant(s.tenants.Y);
    await tab.identify();
    await tab.save("y1");
    s.requests.length = 0;
    const left = () => [saved(s.tenants.X, a), saved(s.tenants.Y, a)];
    const asksLogout = () => s.requests.some((request) => request.path.includes("logout"));
    return { s, tab, left, asksLogout };
  }
  it.each([
    ["ausente", () => idbListing(undefined)],
    ["com erro", () => idbListing(async () => Promise.reject(new Error("falhou")))],
    ["que omite espaços existentes", () => idbListing(async () => [])],
  ])("consulta %s: desconhecido, e não vazio; não chama o servidor nem apaga, com ou sem a pergunta", async (_label, breakListing) => {
    const { tab, left, asksLogout } = await withWork();
    breakListing();
    expect(await tab.localData.readTorresLocalWork()).toEqual({ status: "unknown" });
    const kinds: string[] = [];
    const { proceed } = await tab.signOut((prompt) => {
      kinds.push((prompt as { kind: string }).kind);
      // Tentar de novo uma vez; depois, continuar conectado.
      return kinds.length < 2;
    });
    expect(kinds).toEqual(["unverified", "unverified"]);
    expect(proceed).toBe(false);
    await expect(tab.actions.logout()).rejects.toMatchObject({ name: "TorresLocalWorkUnknownError" });
    expect(asksLogout()).toBe(false);
    expect(left()).toEqual([["x1"], ["y1"]]);
    expect(tab.status()).toBe("authenticated");
    expect(await tab.save("y2")).toBe("ok");
    expect(registered()).toEqual([]);
  });

  it.each([
    ["ausente", undefined],
    ["com erro", async () => Promise.reject(new Error("falhou"))],
  ])("consulta %s e trabalho só em OUTRA empresa, que não dá para ver: desconhecido, e a saída não começa", async (_label, databases) => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    await tab.save("x1");
    await tab.actions.switchTenant(s.tenants.Y);
    await tab.identify();
    idbListing(databases);
    expect(await tab.localData.readTorresLocalWork()).toEqual({ status: "unknown" });
    await expect(tab.actions.logout()).rejects.toMatchObject({ name: "TorresLocalWorkUnknownError" });
    expect(s.requests.some((request) => request.path.includes("logout"))).toBe(false);
    expect(saved(s.tenants.X, a)).toEqual(["x1"]);
  });

  it("consulta vazia de verdade: nenhum trabalho, sai sem perguntar", async () => {
    const s = await server();
    s.person("a@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    idbListing(async () => []);
    expect(await tab.localData.readTorresLocalWork()).toEqual({ status: "empty" });
    expect(await tab.signOut(false)).toEqual({ proceed: true, prompts: [] });
    expect(tab.status()).toBe("unauthenticated");
  });

  it("consulta bem-sucedida: encontra as duas empresas, pergunta e, confirmado, apaga as duas", async () => {
    const { s, tab, left } = await withWork();
    expect(await tab.localData.readTorresLocalWork()).toMatchObject({ status: "found", work: [{ tenantId: s.tenants.X }, { tenantId: s.tenants.Y }] });
    const { prompts } = await tab.signOut(true);
    expect(prompts.map((prompt) => prompt.kind)).toEqual(["discard"]);
    expect(left()).toEqual([[], []]);
  });

  it("empresa que a consulta não mostrou não é apagada pela saída", async () => {
    const { s, tab, left } = await withWork();
    const all = await idb.databases();
    idbListing(async () => all.filter(({ name }) => !name.includes(s.tenants.X)));
    await tab.signOut(true);
    expect(left()).toEqual([["x1"], []]);
  });
});

describe("retenção do trabalho local", () => {
  const at = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();

  it("vencido há muito tempo: continua guardado e acessível; só o descarte confirmado apaga, e só a empresa aberta", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    for (const tenant of [s.tenants.X, s.tenants.Y]) {
      idb.plant(`${DRAFTS}:${tenant}:${a}`, {
        pending_inspection_updates: [{ inspectionId: "velha", payload: {}, updatedAt: at(400) }],
        pending_photo_uploads: [{ id: "f", createdAt: at(200) }],
      });
    }
    const tab = await openTab();
    await tab.login("a@x.test");
    expect(await tab.pending()).toEqual(["velha"]);
    const work = await tab.work();
    expect(work).toHaveLength(2);
    expect(work.every((item) => item.updates === 1 && item.photos === 1 && Math.abs(Date.parse(item.lastActivityAt!) - Date.parse(at(200))) < 60_000)).toBe(true);

    const here = work.find((item) => item.tenantId === s.tenants.X)!;
    const other = work.find((item) => item.tenantId === s.tenants.Y)!;
    expect(await tab.localData.discardTorresLocalWork(other)).toBe(false);
    // Algo mudou desde o aviso: o usuário não viu, então não apaga.
    await tab.contexts.currentStorageContext();
    idb.put(`${DRAFTS}:${s.tenants.X}:${a}`, "pending_inspection_updates", { inspectionId: "nova", payload: {}, updatedAt: at(1) });
    expect(await tab.localData.discardTorresLocalWork(here)).toBe(false);
    expect(saved(s.tenants.X, a)).toEqual(["velha", "nova"]);

    const seen = (await tab.work()).find((item) => item.tenantId === s.tenants.X)!;
    expect(await tab.localData.discardTorresLocalWork(seen)).toBe(true);
    expect(saved(s.tenants.X, a)).toEqual([]);
    expect(saved(s.tenants.Y, a)).toEqual(["velha"]);
    expect(await tab.save("depois")).toBe("ok");
  });

  it("outra conta da mesma empresa não fica sabendo que existe trabalho guardado", async () => {
    const s = await server();
    const a = s.person("a@x.test", { X: "INSPECTOR" });
    s.person("b@x.test", { X: "SUPER_ADMIN" });
    idb.plant(`${DRAFTS}:${s.tenants.X}:${a}`, { pending_inspection_updates: [{ inspectionId: "velha", updatedAt: at(80) }] });
    const tab = await openTab();
    await tab.login("b@x.test");
    expect(await tab.localData.readTorresLocalWork()).toEqual({ status: "empty" });
    expect(await tab.signOut(false)).toEqual({ proceed: true, prompts: [] });
    expect(saved(s.tenants.X, a)).toEqual(["velha"]);
  });
});

describe("respostas atrasadas, espaços antigos e provedor", () => {
  it("resposta da empresa anterior que chega depois da troca é descartada", async () => {
    const s = await server();
    s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    const release = s.holdResponse("inspection-types");
    const late = tab.read();
    await vi.waitFor(() => expect(s.requests.at(-1)).toMatchObject({ path: expect.stringContaining("inspection-types"), status: 503 }));
    await tab.actions.switchTenant(s.tenants.Y);
    await tab.identify();
    expect(tab.context().tenantId).toBe(s.tenants.Y);
    // O servidor a autorizou na empresa antiga; ela chega com a nova já na tela.
    release();
    expect(await late).toBe("session_changed");
  });

  it("o espaço Torres único de antes não é lido, enviado nem apagado por ninguém", async () => {
    const s = await server();
    s.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    idb.plant(DRAFTS, { pending_inspection_updates: [{ inspectionId: "antiga" }], pending_photo_uploads: [{ id: "foto-antiga" }] });
    disk.set("torres-api:torres:active-draft-id", "antigo");
    const before = structuredClone(idb.dump(DRAFTS));
    const tab = await openTab();
    await tab.login("a@x.test");
    expect(await tab.pending()).toEqual([]);
    expect(disk.get(tab.pointerKey())).toBeUndefined();
    await tab.actions.switchTenant(s.tenants.Y);
    await tab.identify();
    await tab.actions.logout();
    expect(idb.dump(DRAFTS)).toEqual(before);
    expect(disk.get("torres-api:torres:active-draft-id")).toBe("antigo");
  });

  it("troca de provedor: a sessão Torres não serve ao modo Supabase, nem a do Supabase ao Torres", async () => {
    const s = await server();
    s.person("a@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    await tab.login("a@x.test");
    const torres = tab.context();
    vi.stubEnv("VITE_AUTH_PROVIDER", "supabase");
    expect(tab.context()).toMatchObject({ provider: "supabase", accountId: null });
    expect(await tab.read()).toBe("session_changed");
    tab.contexts.openSessionStorage({ accountId: torres.accountId!, sessionId: "supa", confirm: () => true });
    expect(tab.context().name("x")).not.toBe(torres.name("x"));
    expect(await tab.read()).toBe("session_changed");
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    expect(tab.context()).toBe(torres);
  });

  it("o id da sessão não é o token, e o token nunca chega ao código da página nem ao disco", async () => {
    const s = await server();
    s.person("a@x.test", { X: "INSPECTOR" });
    const tab = await openTab();
    const identity = await tab.login("a@x.test");
    await tab.save("x");
    const token = s.jar.get(COOKIE)!;
    expect(identity!.session.id).not.toBe(token);
    expect(JSON.stringify([identity, tab.runtime.controller.getState(), idb.names(), idb.names().map((name) => idb.dump(name)), [...disk]])).not.toContain(token);
  });
});
