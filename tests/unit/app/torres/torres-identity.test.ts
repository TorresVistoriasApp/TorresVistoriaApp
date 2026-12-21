import { afterEach, describe, expect, it, vi } from "vitest";
import { createTorresAuthRuntime, type TorresAuthRuntime } from "@/app/torres";
import { createTorresAuthBindings } from "@/app/torres/torres-auth-session";
import { clearTorresLocalData, recordTorresExit } from "@/app/torres/torres-local-data";
import {
  createTorresIdentityLoader,
  resolveTorresIdentityView,
  TorresIdentityCleanupError,
  torresIdentityQueryKey,
  TorresIdentityMismatchError,
} from "@/app/torres/torres-identity";
import type { TorresAuthPort, TorresSessionView } from "@/core/auth/torres";
import { UserRole } from "@/core/rbac/roles";
import { TorresApiError, type TorresIdentity } from "@/infra/torres-api";
import { activeDraftServiceKey, activeDraftStorageKey } from "@/modules/torres-vistoria/draft/lib/constants";
import { currentStorageContext, openTorresStorage, StaleOperationError } from "@/shared/lib/session-storage";
import { fakeIndexedDb, fakeLocalStorage } from "../../../helpers/fake-browser-storage";

/** P1.5.3.2 — identidade da conta e limpeza dos dados da empresa/conta anterior. */

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const EXPIRES = { idleExpiresAt: "2026-12-16T20:00:00.000Z", absoluteExpiresAt: "2026-12-17T08:00:00.000Z" };
const member = (tenantId: string): TorresSessionView => ({
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: tenantId,
  role: UserRole.INSPECTOR,
  tenantSelectionRequired: false,
  mfaVerified: false,
  ...EXPIRES,
});
const identity = (accountId: string, tenantId: string | null = TENANT_A, sessionId = `sessao-${accountId}`): TorresIdentity => ({
  session: { id: sessionId },
  account: { id: accountId, email: `${accountId}@exemplo.test`, name: null },
  tenant: tenantId ? { id: tenantId, displayName: "Empresa", role: "INSPECTOR" } : null,
});
const apiError = (kind: "network" | "unauthorized") => new TorresApiError({ kind, status: null, code: "TESTE", path: "/teste" });

const runtimes: TorresAuthRuntime[] = [];
function setup(clearLocalData = vi.fn(async () => undefined), endLocalSession = vi.fn(async () => undefined)) {
  const port = {
    getSession: vi.fn(async () => member(TENANT_A)),
    login: vi.fn(async () => member(TENANT_A)),
    verifyMfa: vi.fn(),
    switchTenant: vi.fn(async (tenantId: string) => ({ activeTenantId: tenantId, ...EXPIRES })),
    logout: vi.fn(async () => undefined),
  } satisfies TorresAuthPort;
  const runtime = createTorresAuthRuntime({ api: port, clearLocalData, endLocalSession });
  runtimes.push(runtime);
  return { port, runtime, clearLocalData, endLocalSession };
}
afterEach(() => {
  while (runtimes.length) runtimes.pop()!.dispose();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("fronteiras: troca de empresa, logout e fim da sessão", () => {
  it("troca de empresa esvazia o cache e encerra o espaço local ANTES de a empresa nova ser publicada, sem apagar", async () => {
    const { port, runtime, clearLocalData, endLocalSession } = setup();
    await runtime.controller.start();
    runtime.queryClient.setQueryData(["torres", "vistoria", "qualquer"], "dado da empresa A");
    port.getSession.mockResolvedValue(member(TENANT_B));
    endLocalSession.mockImplementationOnce(async () => {
      expect(runtime.controller.getState().status).toBe("transitioning");
      expect(runtime.queryClient.getQueryCache().getAll()).toHaveLength(0);
    });
    await runtime.controller.switchTenant(TENANT_B);
    expect(endLocalSession).toHaveBeenCalledTimes(1);
    expect(clearLocalData).not.toHaveBeenCalled();
    expect(runtime.controller.getState()).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_B } });
  });

  it("só a saída pedida apaga; sessão encerrada no servidor preserva; revalidar a mesma sessão não faz nada", async () => {
    const { port, runtime, clearLocalData, endLocalSession } = setup();
    await runtime.controller.start();
    await runtime.controller.revalidate();
    expect(clearLocalData).not.toHaveBeenCalled();
    expect(endLocalSession).not.toHaveBeenCalled();
    await runtime.controller.logout();
    expect(clearLocalData).toHaveBeenCalledTimes(1);
    expect(endLocalSession).not.toHaveBeenCalled();
    await runtime.controller.revalidate();
    port.getSession.mockResolvedValue({ authenticated: false } as never);
    await runtime.controller.revalidate();
    expect(clearLocalData).toHaveBeenCalledTimes(1);
    expect(endLocalSession).toHaveBeenCalledTimes(1);
  });

  it("falha ao encerrar o espaço local: bloqueio, sem publicar a empresa nova; a nova tentativa encerra de novo", async () => {
    const { port, runtime, endLocalSession } = setup();
    await runtime.controller.start();
    port.getSession.mockResolvedValue(member(TENANT_B));
    endLocalSession.mockRejectedValueOnce(new Error("IndexedDB"));
    await runtime.controller.switchTenant(TENANT_B);
    expect(runtime.controller.getState()).toEqual({ status: "error", error: "cleanup_failed" });
    await runtime.controller.revalidate();
    expect(endLocalSession).toHaveBeenCalledTimes(2);
    expect(runtime.controller.getState()).toMatchObject({ status: "authenticated", session: { activeTenantId: TENANT_B } });
  });
});

describe("clearTorresLocalData", () => {
  it("saída aceita: apaga rascunhos, filas e ponteiros; preferências do aparelho ficam", async () => {
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    openTorresStorage({ accountId: "conta-1", tenantId: TENANT_A, sessionId: "s1" });
    const name = `torres-api:torres-vistoria-offline:${TENANT_A}:conta-1`;
    const data = new Map([
      [activeDraftStorageKey(currentStorageContext()), "rascunho"],
      [activeDraftServiceKey(currentStorageContext()), "servico"],
      ["preferencia", "fica"],
    ]);
    vi.stubGlobal("localStorage", fakeLocalStorage(data));
    const idb = fakeIndexedDb();
    // Espaço Torres único de antes: sem dono conhecido, ninguém o abre nem apaga.
    idb.plant("torres-api:torres-vistoria-offline", { pending_photo_uploads: [{ id: "antiga" }] });
    idb.plant(name, { pending_photo_uploads: [{ id: "f1" }] });
    vi.stubGlobal("indexedDB", idb);
    const before = currentStorageContext();
    await recordTorresExit(async () => undefined);
    expect(idb.dump(name)!.pending_photo_uploads).toEqual([{ id: "f1" }]);
    await clearTorresLocalData();
    expect(idb.dump(name)!.pending_photo_uploads).toEqual([]);
    expect(idb.dump("torres-api:torres-vistoria-offline")!.pending_photo_uploads).toEqual([{ id: "antiga" }]);
    // Operações da sessão anterior param, e nada é aberto até a identidade da nova chegar.
    expect(before.isCurrent()).toBe(false);
    expect(currentStorageContext().isCurrent()).toBe(false);
    expect([...data.keys()]).toEqual(["preferencia"]);
  });

  it("falha do IndexedDB é propagada (vira cleanup_failed)", async () => {
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    openTorresStorage({ accountId: "conta-1", tenantId: TENANT_A, sessionId: "s1" });
    vi.stubGlobal("localStorage", fakeLocalStorage(new Map()));
    const idb = fakeIndexedDb();
    vi.stubGlobal("indexedDB", idb);
    await recordTorresExit(async () => undefined);
    idb.fail(true);
    await expect(clearTorresLocalData()).rejects.toThrow("falha simulada");
    // A limpeza continua devida: nada novo abre antes de ela concluir.
    expect(() => openTorresStorage({ accountId: "conta-2", tenantId: TENANT_A, sessionId: "s2" })).toThrow(StaleOperationError);
    idb.fail(false);
    await clearTorresLocalData();
    openTorresStorage({ accountId: "conta-2", tenantId: TENANT_A, sessionId: "s2" });
    expect(currentStorageContext()).toMatchObject({ accountId: "conta-2", sessionId: "s2" });
    await clearTorresLocalData();
  });

  it("sem saída aceita pelo servidor: encerra o espaço e preserva tudo", async () => {
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    const name = `torres-api:torres-vistoria-offline:${TENANT_A}:conta-1`;
    const data = new Map<string, string>();
    vi.stubGlobal("localStorage", fakeLocalStorage(data));
    const idb = fakeIndexedDb();
    idb.plant(name, { pending_photo_uploads: [{ id: "f1" }] });
    vi.stubGlobal("indexedDB", idb);
    openTorresStorage({ accountId: "conta-1", tenantId: TENANT_A, sessionId: "s1" });
    data.set(activeDraftStorageKey(currentStorageContext()), "rascunho");
    await expect(recordTorresExit(async () => Promise.reject(new Error("rede")))).rejects.toThrow("rede");
    await clearTorresLocalData();
    expect(currentStorageContext().isCurrent()).toBe(false);
    expect(idb.dump(name)!.pending_photo_uploads).toEqual([{ id: "f1" }]);
    expect([...data.values()]).toEqual(["rascunho"]);
  });

  it("navegador sem armazenamento: nada a apagar", async () => {
    vi.stubGlobal("indexedDB", undefined);
    vi.stubGlobal("localStorage", undefined);
    await expect(clearTorresLocalData()).resolves.toBeUndefined();
  });
});

describe("identidade", () => {
  const SESSION = member(TENANT_A);
  const hooks = () => ({ onSessionChanged: vi.fn(async () => undefined), onRefused: vi.fn(), settleExits: vi.fn(async () => undefined), onSession: vi.fn() });

  it("saída interrompida que não pôde ser concluída: a identidade não é entregue e nenhum espaço abre", async () => {
    const options = hooks();
    const load = createTorresIdentityLoader({ getIdentity: async () => identity("conta-1"), ...options });
    options.settleExits.mockRejectedValueOnce(new Error("limpeza falhou"));
    await expect(load(SESSION)).rejects.toBeInstanceOf(TorresIdentityCleanupError);
    expect(options.onSession).not.toHaveBeenCalled();
    expect(options.onRefused).toHaveBeenCalledTimes(1);
    expect((await load(SESSION)).account.id).toBe("conta-1");
    expect(options.settleExits).toHaveBeenLastCalledWith({ accountId: "conta-1", tenantId: TENANT_A, sessionId: "sessao-conta-1" }, expect.any(Number));
  });

  it("recusa do servidor bloqueia o espaço aberto; falha de rede não (o trabalho com o aplicativo aberto continua)", async () => {
    const options = hooks();
    const getIdentity = vi.fn(async () => identity("conta-1"));
    const load = createTorresIdentityLoader({ getIdentity, ...options });
    await load(SESSION);
    getIdentity.mockRejectedValueOnce(apiError("network"));
    await expect(load(SESSION)).rejects.toMatchObject({ kind: "network" });
    expect(options.onRefused).not.toHaveBeenCalled();
    getIdentity.mockRejectedValueOnce(apiError("unauthorized"));
    await expect(load(SESSION)).rejects.toMatchObject({ kind: "unauthorized" });
    expect(options.onRefused).toHaveBeenCalledTimes(1);
  });

  it("de outra empresa, ou com outro papel, que não os da sessão: recusada, sem abrir espaço nenhum", async () => {
    const options = hooks();
    const load = createTorresIdentityLoader({ getIdentity: async () => identity("conta-1", TENANT_B), ...options });
    await expect(load(SESSION)).rejects.toBeInstanceOf(TorresIdentityMismatchError);
    // Outra conta da MESMA empresa entrou entre as duas respostas: a conta dela não aparece com as permissões da anterior.
    const other = createTorresIdentityLoader({ getIdentity: async () => identity("conta-2"), ...options });
    await expect(other({ ...SESSION, role: UserRole.SUPER_ADMIN })).rejects.toBeInstanceOf(TorresIdentityMismatchError);
    expect(options.onSession).not.toHaveBeenCalled();
    expect(options.onRefused).toHaveBeenCalledTimes(2);
  });

  it("login novo da mesma conta na mesma empresa: é outra sessão, e encerra a anterior antes de abrir", async () => {
    const options = hooks();
    const getIdentity = vi.fn(async () => identity("conta-1", TENANT_A, "s1"));
    const load = createTorresIdentityLoader({ getIdentity, ...options });
    await load(SESSION);
    await load(SESSION);
    expect(options.onSessionChanged).not.toHaveBeenCalled();
    getIdentity.mockResolvedValue(identity("conta-1", TENANT_A, "s2"));
    await load(SESSION);
    expect(options.onSessionChanged).toHaveBeenCalledTimes(1);
    expect(options.onSession).toHaveBeenLastCalledWith({ accountId: "conta-1", tenantId: TENANT_A, sessionId: "s2" });
  });

  it("identidade atrasada da sessão anterior não reabre o espaço dela", async () => {
    const options = hooks();
    let release!: (value: TorresIdentity) => void;
    const getIdentity = vi.fn<() => Promise<TorresIdentity>>().mockImplementationOnce(() => new Promise((resolve) => (release = resolve)));
    const load = createTorresIdentityLoader({ getIdentity, ...options });
    const late = load(SESSION);
    getIdentity.mockResolvedValue(identity("conta-2"));
    await load(SESSION);
    release(identity("conta-1"));
    await expect(late).rejects.toBeInstanceOf(StaleOperationError);
    expect(options.onSession.mock.calls.map(([opened]) => opened.accountId)).toEqual(["conta-2"]);
  });

  it("outra conta na mesma empresa: esvazia as memórias e encerra o espaço da anterior antes de entregar a nova, sem apagar", async () => {
    const { runtime, clearLocalData, endLocalSession } = setup();
    const getIdentity = vi.fn(async () => identity("conta-1"));
    const { actions } = createTorresAuthBindings(runtime, { listTenants: vi.fn(), elevateMfa: vi.fn(), getIdentity });
    const session = member(TENANT_A);
    const fetchIdentity = () =>
      runtime.queryClient.fetchQuery({ queryKey: torresIdentityQueryKey(session), queryFn: () => actions.getIdentity(session), staleTime: 0 });

    await fetchIdentity();
    runtime.queryClient.setQueryData(["torres", "vistoria", "dados"], "da conta 1");
    await fetchIdentity();
    expect(endLocalSession).not.toHaveBeenCalled();

    getIdentity.mockResolvedValue(identity("conta-2"));
    expect((await fetchIdentity()).account.id).toBe("conta-2");
    expect(endLocalSession).toHaveBeenCalledTimes(1);
    expect(clearLocalData).not.toHaveBeenCalled();
    expect(runtime.queryClient.getQueryData(["torres", "vistoria", "dados"])).toBeUndefined();
  });

  it("limpeza da conta anterior falhou: não entrega a nova, e tenta de novo", async () => {
    const options = hooks();
    const getIdentity = vi.fn(async () => identity("conta-1"));
    const load = createTorresIdentityLoader({ getIdentity, ...options });
    await load(SESSION);
    getIdentity.mockResolvedValue(identity("conta-2"));
    options.onSessionChanged.mockRejectedValueOnce(new Error("falha"));
    await expect(load(SESSION)).rejects.toBeInstanceOf(TorresIdentityCleanupError);
    expect((await load(SESSION)).account.id).toBe("conta-2");
    expect(options.onSessionChanged).toHaveBeenCalledTimes(2);
  });

  it("falha transitória mantém a identidade carregada; recusa, divergência e limpeza pendente nunca mantêm", () => {
    const data = identity("conta-1");
    expect(resolveTorresIdentityView({ data: undefined, error: null })).toEqual({ status: "loading" });
    expect(resolveTorresIdentityView({ data, error: apiError("network") })).toMatchObject({ status: "ready" });
    expect(resolveTorresIdentityView({ data: undefined, error: apiError("network") })).toMatchObject({ status: "error", recheck: false });
    expect(resolveTorresIdentityView({ data, error: apiError("unauthorized") })).toMatchObject({ status: "error", recheck: true });
    expect(resolveTorresIdentityView({ data, error: new TorresIdentityMismatchError() })).toMatchObject({ status: "error", recheck: true });
    expect(resolveTorresIdentityView({ data, error: new TorresIdentityCleanupError() })).toMatchObject({ status: "error", recheck: false });
  });
});
