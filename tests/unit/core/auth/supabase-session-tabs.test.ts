import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@supabase/supabase-js";
import { fakeIndexedDb, fakeLocalStorage } from "../../../helpers/fake-browser-storage";

/**
 * Bloqueio durável (R5) e coordenação entre abas (R6). Cada aba é uma carga própria
 * dos módulos REAIS (porta, sincronização, registro de saída, fila e rascunhos)
 * sobre o mesmo localStorage e IndexedDB falsos. O cliente de autenticação é falso e
 * só avisa as outras abas quando o teste manda: é assim que avisos se perdem.
 */

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const sessionOf = (id: string, sid = `sessao-${id}`) =>
  ({ access_token: `h.${b64({ sub: id, session_id: sid })}.s`, user: { id } }) as unknown as Session;

const DRAFTS = "torres-vistoria-offline";
const EXIT_DB = "torres-session-exit";
const EXIT_KEY = "torres:session-cleanup-pending:";

let idb: ReturnType<typeof fakeIndexedDb>;
let disk: Map<string, string>;
let local: ReturnType<typeof fakeLocalStorage>;
const tabs: Array<() => void> = [];

async function openTab({ remoteFails = false } = {}) {
  vi.resetModules();
  type Listener = (event: string, session: Session | null) => unknown;
  let listener: Listener = () => undefined;
  const identity = await import("@/infra/supabase/session-identity");
  const key = identity.authStorageKey();
  const stored = (): Session | null => JSON.parse(local.getItem(key) ?? "null");
  const remote = { fails: remoteFails };
  const auth = {
    onAuthStateChange: (callback: Listener) => {
      listener = callback;
      return { data: { subscription: { unsubscribe: () => undefined } } };
    },
    getSession: vi.fn(async () => ({ data: { session: stored() }, error: null })),
    signOut: async () => {
      if (remote.fails) return { error: new Error("Failed to fetch") };
      disk.delete(key);
      await listener("SIGNED_OUT", null);
      return { error: null };
    },
  };
  // Módulos reais, um conjunto por aba (um `vi.mock` seria compartilhado entre elas).
  const [{ db }, { auditService }] = await Promise.all([import("@/infra/supabase/client"), import("@/core/audit/audit-service")]);
  Object.assign(db.auth, auth);
  vi.spyOn(auditService, "recordEvent").mockResolvedValue(undefined as never);
  const [{ supabaseSessionGate: gate }, { connectSupabaseSession }, { authService }, { registerDraftSessionData }, { offlineStoreFor }, queue, { inspectionService }, contexts, sender, pointers] =
    await Promise.all([
      import("@/core/auth/finalize-session"),
      import("@/core/auth/supabase/supabase-session-sync"),
      import("@/core/auth/auth-service"),
      import("@/modules/torres-vistoria/draft/register-session-data"),
      import("@/modules/torres-vistoria/draft/lib/offline-store"),
      import("@/modules/torres-vistoria/draft/lib/sync-queue"),
      import("@/modules/torres-vistoria/services/inspection-service"),
      import("@/shared/lib/session-storage"),
      import("@/modules/torres-vistoria/draft/lib/operation-session"),
      import("@/modules/torres-vistoria/draft/services/draft-service"),
    ]);
  registerDraftSessionData();
  const page = new EventTarget();
  const doc = new EventTarget();
  const history: string[] = [];
  gate.subscribe(() => {
    const state = gate.getState();
    history.push(state.status === "ready" ? (state.session?.user.id ?? "anonimo") : state.status);
  });
  tabs.push(connectSupabaseSession(auth as never, gate, { page: page as never, doc: doc as never }));
  return {
    gate, history, authService, remote, queue, inspectionService, offlineStoreFor, sender, pointers, auth, db,
    context: () => contexts.currentStorageContext(),
    /** Login nesta aba: guarda a sessão e avisa só esta aba. */
    login: async (session: Session) => {
      disk.set(key, JSON.stringify(session));
      await listener("SIGNED_IN", session);
    },
    /** Aviso vindo de outra aba, verdadeiro ou não. */
    message: (event: string, session: Session | null) => listener(event, session),
    resume: () => doc.dispatchEvent(new Event("visibilitychange")),
    online: () => page.dispatchEvent(new Event("online")),
  };
}
type Tab = Awaited<ReturnType<typeof openTab>>;

const status = (tab: Tab, expected: string) => vi.waitFor(() => expect(tab.gate.getState().status).toBe(expected));
const shows = (tab: Tab, id: string | null) =>
  vi.waitFor(() => expect(tab.gate.getState()).toMatchObject({ status: "ready", session: id ? { user: { id } } : null }));
const failure = (promise: Promise<unknown>) => promise.then(() => "resolveu", (error: Error) => error.name);
const update = (mark: string) => ({ inspectionId: mark, payload: { mark }, updatedAt: "1" });
const save = (tab: Tab, mark: string, context = tab.context()) => failure(tab.offlineStoreFor(context).saveInspectionUpdate(update(mark)));
const queued = (id: string) => (idb.dump(`${DRAFTS}:${id}`)?.pending_inspection_updates ?? []).map((row) => (row as { inspectionId: string }).inspectionId);
const marksOnDisk = () => ({
  local: [...disk.keys()].filter((key) => key.startsWith(EXIT_KEY)).length,
  indexedDb: idb.dump(EXIT_DB)?.marks.length ?? 0,
});

/** Duas abas na conta A; a segunda pode ficar suspensa (não recebe avisos nem eventos). */
async function twoTabs() {
  const first = await openTab();
  await first.login(sessionOf(A));
  const second = await openTab();
  await shows(second, A);
  return { first, second };
}

beforeEach(() => {
  idb = fakeIndexedDb();
  disk = new Map();
  local = fakeLocalStorage(disk);
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", local);
  vi.stubEnv("VITE_API_URL", "http://projeto.teste.local");
  vi.stubEnv("VITE_API_ANON_KEY", "chave-publica");
});
afterEach(() => {
  while (tabs.length) tabs.pop()!();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("R5: o bloqueio não depende de uma gravação só", () => {
  const full = () => {
    vi.spyOn(local, "setItem").mockImplementation(() => {
      throw new DOMException("cheio", "QuotaExceededError");
    });
  };

  it.each([
    ["localStorage cheio", full, { local: 0, indexedDb: 1 }],
    ["cópia do IndexedDB recusando gravações", () => idb.fail((name) => name === EXIT_DB), { local: 1, indexedDb: 0 }],
  ])("%s: recarregar e reiniciar continuam bloqueados até a limpeza concluir", async (_label, breakStorage, marks) => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    await save(tab, "v1");
    breakStorage();
    const wasFull = vi.isMockFunction(local.setItem);
    const alsoFailing = (name: string) => name.startsWith(DRAFTS) || (!wasFull && name === EXIT_DB);
    idb.fail(alsoFailing);

    expect(await failure(tab.authService.signOut())).toBe("SessionCleanupError");
    expect(marksOnDisk()).toEqual(marks);

    for (let load = 0; load < 2; load += 1) {
      const reloaded = await openTab();
      await status(reloaded, "cleanup_failed");
      expect(reloaded.history).not.toContain("anonimo");
      expect(reloaded.history).not.toContain(A);
    }

    idb.fail(false);
    const last = await openTab();
    await shows(last, null);
    expect(queued(A)).toEqual([]);
    expect(marksOnDisk()).toEqual({ local: 0, indexedDb: 0 });
  });

  it("nenhuma cópia grava: a saída nem começa; a sessão e os dados continuam", async () => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    await save(tab, "v1");
    full();
    idb.fail(true);
    const signOut = vi.spyOn(tab.db.auth, "signOut");
    expect(await failure(tab.authService.signOut())).toBe("SessionExitNotRecordedError");
    expect(signOut).not.toHaveBeenCalled();
    await shows(tab, A);
    idb.fail(false);
    expect(queued(A)).toEqual(["v1"]);
    expect(tab.context().isCurrent()).toBe(true);
  });

  it.each([
    ["localStorage inacessível", () => vi.spyOn(local, "getItem").mockImplementation((key) => {
      if (key.startsWith("sb-")) return disk.get(key) ?? null;
      throw new Error("SecurityError");
    })],
    ["IndexedDB inacessível", () => idb.unavailable(true)],
  ])("%s: sem saber se há saída pendente, a sessão não é publicada; sem sessão, o login aparece", async (label, breakStorage) => {
    const first = await openTab();
    await first.login(sessionOf(A));
    if (label.startsWith("localStorage")) disk.set(`${EXIT_KEY}outra`, "r|0|x");
    breakStorage();
    const tab = await openTab();
    await status(tab, "unverified");
    expect(tab.history).toEqual(["unverified"]);
    await tab.gate.retry();
    expect(tab.gate.getState()).toEqual({ status: "unverified" });

    vi.restoreAllMocks();
    idb.unavailable(false);
    await tab.gate.retry();
    await shows(tab, A);

    idb.unavailable(true);
    disk.clear();
    await shows(await openTab(), null);
  });

  it("marca corrompida continua bloqueando e ainda identifica a conta a limpar", async () => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    await save(tab, "v1");
    disk.clear();
    disk.set(`${EXIT_KEY}${A}`, "\u0000lixo");
    idb.fail((name) => name.startsWith(DRAFTS));
    const reloaded = await openTab();
    await status(reloaded, "cleanup_failed");
    idb.fail(false);
    await reloaded.gate.retry();
    await shows(reloaded, null);
    expect(queued(A)).toEqual([]);
  });

  it("marca só sai quando as DUAS cópias saem: senão refaria a limpeza sobre dados novos", async () => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    const remove = vi.spyOn(local, "removeItem").mockImplementation((key) => {
      if (key.startsWith(EXIT_KEY)) throw new Error("falha");
      disk.delete(key);
    });
    expect(await failure(tab.authService.signOut())).toBe("SessionCleanupError");
    remove.mockRestore();
    await tab.gate.retry();
    await shows(tab, null);
    expect(marksOnDisk()).toEqual({ local: 0, indexedDb: 0 });
  });

  const request = (age: number) => disk.set(`${EXIT_KEY}${A}`, `r|${Date.now() - age}|sessao-${A}`);
  const dropToken = () => disk.delete([...disk.keys()].find((key) => key.startsWith("sb-"))!);

  it.each([["agora", 1_000], ["ontem", 24 * 3_600_000]])("página fechada no meio da saída (%s) e a sessão já acabou: a limpeza é feita ao reabrir", async (_label, age) => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    await save(tab, "v1");
    request(age);
    dropToken();
    const reopened = await openTab();
    await shows(reopened, null);
    expect(reopened.history).not.toContain(A);
    expect(queued(A)).toEqual([]);
  });

  it.each([["agora", 1_000], ["ontem", 24 * 3_600_000]])("página fechada no meio da saída (%s) e a sessão ainda existe: a saída é retomada, a conta não reabre", async (_label, age) => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    await save(tab, "v1");
    request(age);
    const reopened = await openTab();
    await shows(reopened, null);
    expect(reopened.history).not.toContain(A);
    expect(queued(A)).toEqual([]);
    expect(marksOnDisk()).toEqual({ local: 0, indexedDb: 0 });
  });

  it("saída retomada que o servidor não confirma: nada é apagado e a sessão continua, como na saída comum", async () => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    await save(tab, "v1");
    request(1_000);
    const reopened = await openTab({ remoteFails: true });
    await shows(reopened, A);
    expect(queued(A)).toEqual(["v1"]);
    expect(marksOnDisk()).toEqual({ local: 0, indexedDb: 0 });
    expect(await save(reopened, "v2")).toBe("resolveu");
  });

  it("a aba que saía fechou, mas a conta segue trabalhando em outra: o pedido é retirado e não apaga o trabalho novo", async () => {
    const { second } = await twoTabs();
    request(0);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    second.resume();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(marksOnDisk().local).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * 60_000 + 1_000);
    expect(marksOnDisk().local).toBe(0);
    vi.useRealTimers();
    await save(second, "novo");
    dropToken();
    await second.message("SIGNED_OUT", null);
    await shows(second, null);
    expect(queued(A)).toEqual(["novo"]);
  });

  it.each([
    ["localStorage corrompido, IndexedDB íntegro", "lixo", `c|5|sessao-${A}`],
    ["localStorage íntegro, IndexedDB corrompido", `c|5|sessao-${A}`, 42],
    ["as duas corrompidas", "c|", { x: 1 }],
    ["fases diferentes", `r|9|sessao-${A}`, `c|5|sessao-${A}`],
  ])("cópias divergentes (%s): bloqueia e só abre depois de limpar", async (_label, localValue, idbValue) => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    await save(tab, "v1");
    disk.set(`${EXIT_KEY}${A}`, localValue);
    idb.put(EXIT_DB, "marks", { userId: A, value: idbValue });
    idb.fail((name) => name.startsWith(DRAFTS));
    const blocked = await openTab();
    await status(blocked, "cleanup_failed");
    expect(blocked.history).not.toContain(A);
    idb.fail(false);
    await blocked.gate.retry();
    await shows(blocked, null);
    expect(queued(A)).toEqual([]);
    expect(marksOnDisk()).toEqual({ local: 0, indexedDb: 0 });
  });

  it("falha de rede na saída retira o pedido", async () => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    tab.remote.fails = true;
    expect(await failure(tab.authService.signOut())).toBe("AppError");
    expect(marksOnDisk()).toEqual({ local: 0, indexedDb: 0 });
    await shows(tab, A);
  });
});

describe("R6: outras abas", () => {
  it("depois do logout confirmado, a aba que não foi avisada não grava nem envia", async () => {
    const { first, second } = await twoTabs();
    const context = second.context();
    await save(second, "v1");
    await first.authService.signOut();

    // Nenhum aviso chegou: a segunda aba ainda acha que está conectada.
    expect(second.gate.getState()).toMatchObject({ session: { user: { id: A } } });
    expect(await save(second, "depois", context)).toBe("StaleOperationError");
    second.pointers.rememberActiveDraftId(context, "depois");
    expect(await failure(second.sender.assertSender(context))).toBe("StaleOperationError");
    const send = vi.spyOn(second.inspectionService, "update");
    expect(await failure(second.queue.flushOfflineQueue(context))).toBe("StaleOperationError");
    expect(send).not.toHaveBeenCalled();
    expect(queued(A)).toEqual([]);
    expect([...disk.keys()].filter((key) => key.includes(A))).toEqual([]);
  });

  it("a aba ainda enxerga a sessão antiga no localStorage (propagação atrasada): o IndexedDB recusa na mesma transação", async () => {
    const { first, second } = await twoTabs();
    const context = second.context();
    const snapshot = new Map(disk);
    await first.authService.signOut();
    for (const [key, value] of snapshot) disk.set(key, value);
    expect(context.isCurrent()).toBe(true);
    expect(await save(second, "depois", context)).toBe("StaleOperationError");
    expect(await failure(second.offlineStoreFor(context).queuePhotoUpload({ id: "f" } as never))).toBe("StaleOperationError");
    expect(await failure(second.offlineStoreFor(context).tryClaimPhotoUpload("f"))).toBe("StaleOperationError");
    expect(await failure(second.sender.assertSender(context))).toBe("StaleOperationError");
    expect(queued(A)).toEqual([]);
  });

  it("gravação simultânea ao logout: ou é apagada pela limpeza, ou é recusada; nunca sobra", async () => {
    for (let delay = 0; delay < 12; delay += 1) {
      idb = fakeIndexedDb();
      vi.stubGlobal("indexedDB", idb);
      disk.clear();
      const { first, second } = await twoTabs();
      const context = second.context();
      const leaving = first.authService.signOut();
      for (let tick = 0; tick < delay; tick += 1) await new Promise((resolve) => setTimeout(resolve));
      await save(second, "corrida", context);
      await leaving;
      expect(queued(A)).toEqual([]);
    }
  });

  it.each([["retomada", "resume"], ["de volta à rede", "online"]] as const)("aba suspensa e %s: percebe a sessão encerrada sem receber aviso", async (_label, event) => {
    const { first, second } = await twoTabs();
    await first.authService.signOut();
    second[event]();
    await shows(second, null);
    expect(second.history).toContain("ending");
  });

  it("retomada com outra conta conectada: troca para ela, e as operações antigas continuam recusadas", async () => {
    const { first, second } = await twoTabs();
    const old = second.context();
    await first.authService.signOut();
    await first.login(sessionOf(B));
    expect(await save(second, "depois", old)).toBe("StaleOperationError");
    second.resume();
    await shows(second, B);
    expect(await save(second, "depois", old)).toBe("StaleOperationError");
    expect(queued(A)).toEqual([]);
    expect(queued(B)).toEqual([]);
  });

  it("a mesma conta entrou de novo em outra aba: a sessão antiga não volta a gravar; a nova grava", async () => {
    const { first, second } = await twoTabs();
    const old = second.context();
    await first.authService.signOut();
    await first.login(sessionOf(A, "sessao-nova"));
    expect(await save(second, "depois", old)).toBe("StaleOperationError");
    second.resume();
    await vi.waitFor(() => expect(second.context().sessionId).toBe("sessao-nova"));
    expect(await save(second, "nova")).toBe("resolveu");
    expect(queued(A)).toEqual(["nova"]);
  });

  it("limpeza repetida por uma aba atrasada não apaga o que a conta gravou no login novo", async () => {
    const { first } = await twoTabs();
    await first.authService.signOut();
    await first.login(sessionOf(A, "sessao-nova"));
    await save(first, "nova");
    disk.set(`${EXIT_KEY}${A}`, `c|${Date.now()}|sessao-${A}`);
    await shows(await openTab(), A);
    expect(queued(A)).toEqual(["nova"]);
  });

  it("avisos atrasados, repetidos e fora de ordem não reabrem nem derrubam sessão", async () => {
    const { first, second } = await twoTabs();
    const old = second.context();
    await first.authService.signOut();
    await second.message("SIGNED_OUT", null);
    await second.message("SIGNED_OUT", null);
    await shows(second, null);
    second.history.length = 0;
    await second.message("TOKEN_REFRESHED", sessionOf(A));
    await second.message("SIGNED_IN", sessionOf(A));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(second.history).not.toContain(A);
    expect(await save(second, "depois", old)).toBe("StaleOperationError");

    await first.login(sessionOf(B));
    await second.message("SIGNED_IN", sessionOf(B));
    await shows(second, B);
    await second.message("SIGNED_OUT", null);
    await new Promise((resolve) => setTimeout(resolve, 20));
    await shows(second, B);
    expect(await save(second, "v-b")).toBe("resolveu");
  });

  it("sem conseguir confirmar (localStorage ilegível, sessão corrompida ou IndexedDB travado): bloqueia gravações e envios", async () => {
    const { second } = await twoTabs();
    const context = second.context();
    const key = [...disk.keys()].find((name) => name.startsWith("sb-"))!;
    const session = disk.get(key)!;

    const read = vi.spyOn(local, "getItem").mockImplementation(() => {
      throw new Error("SecurityError");
    });
    expect(await save(second, "x", context)).toBe("StaleOperationError");
    read.mockRestore();
    disk.set(key, "{corrompido");
    expect(await save(second, "x", context)).toBe("StaleOperationError");
    disk.set(key, session);

    vi.useFakeTimers();
    idb.hang();
    const sending = failure(second.sender.assertSender(context));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await sending).toBe("Error");
    idb.resume();
    vi.useRealTimers();
    expect(queued(A)).toEqual([]);

    // Confirmou de novo: volta a gravar.
    expect(await save(second, "ok", context)).toBe("resolveu");
  });

  it("sem rede para renovar o token, a sessão guardada continua valendo e a gravação local funciona", async () => {
    const { second } = await twoTabs();
    second.auth.getSession.mockResolvedValue({ data: { session: null }, error: null });
    await second.message("TOKEN_REFRESHED", null);
    second.online();
    await new Promise((resolve) => setTimeout(resolve, 20));
    await shows(second, A);
    expect(await save(second, "offline")).toBe("resolveu");
  });

  it("duas abas saem ao mesmo tempo: as duas terminam fora, com uma limpeza só e sem marca sobrando", async () => {
    for (let delay = 0; delay < 6; delay += 1) {
      idb = fakeIndexedDb();
      vi.stubGlobal("indexedDB", idb);
      disk.clear();
      const { first, second } = await twoTabs();
      await save(first, "v1");
      const leaving = first.authService.signOut();
      for (let tick = 0; tick < delay; tick += 1) await new Promise((resolve) => setTimeout(resolve));
      const outcomes = await Promise.all([leaving, second.authService.signOut()]);
      for (const outcome of outcomes) expect(["signed_out", "already_ended"]).toContain(outcome);
      await shows(first, null);
      await shows(second, null);
      expect(queued(A)).toEqual([]);
      expect(marksOnDisk()).toEqual({ local: 0, indexedDb: 0 });
    }
  });

  it("sem rede nesta aba, mas outra já saiu: não diz que continua conectado", async () => {
    const { first, second } = await twoTabs();
    await first.authService.signOut();
    second.remote.fails = true;
    expect(await second.authService.signOut()).toBe("already_ended");
    await shows(second, null);
  });

  it("sair com B já conectada por outra aba: limpa A, não encerra B, e a aba passa a mostrar B", async () => {
    const { first, second } = await twoTabs();
    await save(second, "v1");
    await first.login(sessionOf(B));
    await save(first, "de-b");
    const signOut = vi.spyOn(second.db.auth, "signOut");
    expect(await second.authService.signOut()).toBe("already_ended");
    expect(signOut).not.toHaveBeenCalled();
    await shows(second, B);
    await shows(first, B);
    expect(queued(A)).toEqual([]);
    expect(queued(B)).toEqual(["de-b"]);
  });

  it("resposta atrasada regrava o token da sessão encerrada: ela não volta, nem nesta aba, nem em outra, nem ao recarregar", async () => {
    const { first, second } = await twoTabs();
    await first.authService.signOut();
    first.history.length = 0;
    await first.login(sessionOf(A));
    await shows(first, null);
    expect(first.history).not.toContain(A);
    await vi.waitFor(() => expect([...disk.keys()].some((key) => key.startsWith("sb-"))).toBe(false));

    // A segunda ainda mostra A, e o token regravado coincide com o dela.
    disk.set("sb-projeto-auth-token", JSON.stringify(sessionOf(A)));
    second.resume();
    await shows(second, null);

    disk.set("sb-projeto-auth-token", JSON.stringify(sessionOf(A)));
    const reloaded = await openTab();
    await shows(reloaded, null);
    expect(reloaded.history).not.toContain(A);

    // Um login de verdade, depois disso, funciona.
    await reloaded.login(sessionOf(A, "sessao-nova"));
    await shows(reloaded, A);
  });

  it("fim de sessão esvazia os caches em memória registrados, pedido ou não", async () => {
    const tab = await openTab();
    await tab.login(sessionOf(A));
    const clear = vi.fn();
    (await import("@/shared/lib/session-memory")).registerSessionMemory(clear);
    await tab.login(sessionOf(B));
    expect(clear).toHaveBeenCalledTimes(1);
  });
});
