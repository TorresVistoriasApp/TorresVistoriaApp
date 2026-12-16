import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@supabase/supabase-js";
import { fakeIndexedDb, fakeLocalStorage } from "../../../helpers/fake-browser-storage";

/**
 * Sessão Supabase e dados locais ponta a ponta, sem navegador: serviço de
 * autenticação, porta da sessão, limpeza, rascunhos e fila de envio REAIS; só o
 * cliente Supabase, o IndexedDB e o localStorage são falsos. As conferências leem
 * o "disco" falso direto, sem passar pelo código testado. Nenhum componente React
 * é montado: nada aqui pode depender deles.
 */

const mocks = vi.hoisted(() => ({ signOut: vi.fn(), getSession: vi.fn(), recordEvent: vi.fn() }));
vi.mock("@/infra/supabase/client", () => ({
  db: { auth: { signOut: mocks.signOut, getSession: mocks.getSession }, from: vi.fn(), rpc: vi.fn(), storage: {} },
}));
vi.mock("@/core/audit/audit-service", () => ({ auditService: { recordEvent: mocks.recordEvent } }));

const A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
/** `sid`: sessão do servidor. Renovar o token a mantém; entrar de novo cria outra. */
const sessionOf = (id: string, jti = "t", sid = `sessao-${id}`) =>
  ({ access_token: `h.${b64({ sub: id, session_id: sid, jti })}.s`, user: { id } }) as unknown as Session;

const DB = "torres-vistoria-offline";
const POINTER = "torres:active-draft-id";
const SERVICE = "torres_active_draft_service_id";
const PENDING = "torres:session-cleanup-pending:";
const EXIT_DB = "torres-session-exit";
/** Saídas não concluídas registradas em cada cópia. */
const exitMarks = () => ({
  local: [...storage.keys()].filter((key) => key.startsWith(PENDING)).length,
  indexedDb: idb.dump(EXIT_DB)?.marks.length ?? 0,
});

let idb: ReturnType<typeof fakeIndexedDb>;
let storage: Map<string, string>;

/** Carga nova da página: módulos novos, mesmo armazenamento. */
async function loadPage() {
  vi.resetModules();
  const [finalize, { authService }, { consumerAuthService }, { registerDraftSessionData }, { offlineStoreFor }, drafts, queue, inspections, { queryClient }, cleanup, contexts, identity] =
    await Promise.all([
      import("@/core/auth/finalize-session"),
      import("@/core/auth/auth-service"),
      import("@/core/auth/services/consumer-auth-service"),
      import("@/modules/torres-vistoria/draft/register-session-data"),
      import("@/modules/torres-vistoria/draft/lib/offline-store"),
      import("@/modules/torres-vistoria/draft/services/draft-service"),
      import("@/modules/torres-vistoria/draft/lib/sync-queue"),
      import("@/modules/torres-vistoria/services/inspection-service"),
      import("@/infra/query/query-client"),
      import("@/core/auth/session-cleanup"),
      import("@/shared/lib/session-storage"),
      import("@/infra/supabase/session-identity"),
    ]);
  const gate = finalize.supabaseSessionGate;
  registerDraftSessionData();
  // O cliente falso: guarda a sessão no navegador e avisa a porta, como o real.
  const store = (session: Session | null) =>
    session ? storage.set(identity.authStorageKey(), JSON.stringify(session)) : storage.delete(identity.authStorageKey());
  const stored = (): Session | null => JSON.parse(storage.get(identity.authStorageKey()) ?? "null");
  const receive = (session: Session | null) => {
    store(session);
    return gate.receive(session);
  };
  mocks.getSession.mockReset().mockImplementation(async () => ({ data: { session: stored() }, error: null }));
  mocks.signOut.mockReset().mockImplementation(async () => {
    receive(null);
    return { error: null };
  });
  mocks.recordEvent.mockReset().mockResolvedValue(undefined);
  const history: string[] = [];
  gate.subscribe(() => {
    const state = gate.getState();
    history.push(state.status === "ready" ? `ready:${state.session?.user.id ?? "anonimo"}` : state.status);
  });
  const context = () => contexts.currentStorageContext();
  const seed = async (mark: string, target = context()) => {
    const store = offlineStoreFor(target);
    await store.saveFormSnapshot({ inspectionId: "v1", data: { mark }, updatedAt: "1" });
    await store.saveInspectionUpdate({ inspectionId: "v1", payload: { mark }, updatedAt: "1" });
    await store.queuePhotoUpload({ id: "f1", tenantId: mark } as Parameters<typeof store.queuePhotoUpload>[0]);
    drafts.rememberActiveDraftId(target, mark);
    drafts.rememberActiveDraftServiceId(target, mark);
  };
  return { gate, receive, authService, consumerAuthService, offlineStoreFor, drafts, queue, inspections, queryClient, cleanup, context, contexts, history, seed };
}
type Page = Awaited<ReturnType<typeof loadPage>>;

/** O que está no "disco", no espaço da conta (`null` = espaço antigo, em quarentena). */
function disk(account: string | null) {
  const suffix = account ? `:${account}` : "";
  const dump = idb.dump(`${DB}${suffix}`);
  const rows = (store: string) => ((dump?.[store] ?? []) as Array<{ inspectionId?: string }>).filter((row) => row.inspectionId !== "__sessoes_encerradas__");
  const marks = (store: string, read: (row: never) => unknown) => (rows(store) as never[]).map(read);
  return {
    snapshots: marks("local_form_snapshots", (row: { data: { mark: string } }) => row.data.mark),
    updates: marks("pending_inspection_updates", (row: { payload: { mark: string } }) => row.payload.mark),
    photos: marks("pending_photo_uploads", (row: { tenantId: string }) => row.tenantId),
    draft: storage.get(`${POINTER}${suffix}`) ?? null,
    service: storage.get(`${SERVICE}${suffix}`) ?? null,
  };
}
const EMPTY = { snapshots: [], updates: [], photos: [], draft: null, service: null };
const full = (mark: string) => ({ snapshots: [mark], updates: [mark], photos: [mark], draft: mark, service: mark });

const settled = (page: Page, status: string) => vi.waitFor(() => expect(page.gate.getState().status).toBe(status));
async function enter(page: Page, id: string | null) {
  page.receive(id ? sessionOf(id) : null);
  await vi.waitFor(() => expect(page.gate.getState()).toMatchObject({ status: "ready", session: id ? { user: { id } } : null }));
}
const failure = (promise: Promise<unknown>) => promise.then(() => "resolveu", (error: Error) => error.name);

beforeEach(() => {
  idb = fakeIndexedDb();
  storage = new Map();
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", fakeLocalStorage(storage));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("logout manual", () => {
  it("aguarda a limpeza: rascunho, vistoria pendente, fila de fotos, ponteiros e caches somem antes de a sessão ser dada como encerrada", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    page.queryClient.setQueryData(["dado"], "da conta A");
    expect(disk(A)).toEqual(full("A"));

    expect(await page.authService.signOut()).toBe("signed_out");

    expect(page.history).toEqual([`ready:${A}`, "ending", "ready:anonimo"]);
    expect(disk(A)).toEqual(EMPTY);
    expect(page.queryClient.getQueryCache().getAll()).toHaveLength(0);
    expect(exitMarks()).toEqual({ local: 0, indexedDb: 0 });
  });

  it("os outros serviços de logout seguem a mesma política", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    await page.consumerAuthService.signOut();
    expect(disk(A)).toEqual(EMPTY);
  });

  it("cliques e chamadas simultâneas compartilham uma única saída", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    await Promise.all([page.authService.signOut(), page.authService.signOut(), page.consumerAuthService.signOut()]);
    expect(mocks.signOut).toHaveBeenCalledTimes(1);
    expect(page.history).toEqual([`ready:${A}`, "ending", "ready:anonimo"]);
    expect(disk(A)).toEqual(EMPTY);
  });

  it("dados do modo Torres não são tocados", async () => {
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    const torresPage = await loadPage();
    torresPage.contexts.openTorresStorage({ accountId: A, tenantId: "empresa", sessionId: "t1" });
    await torresPage.seed("torres");
    const before = idb.dump(`torres-api:${DB}:empresa:${A}`);
    expect(before).not.toBeNull();
    vi.stubEnv("VITE_AUTH_PROVIDER", "supabase");
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    await page.authService.signOut();
    expect(disk(A)).toEqual(EMPTY);
    expect(idb.dump(`torres-api:${DB}:empresa:${A}`)).toEqual(before);
    expect(storage.get(`torres-api:${POINTER}:empresa:${A}`)).toBe("torres");
  });
});

describe("resultado do logout (R7)", () => {
  it("falha de rede: rejeita, a sessão continua e nada é apagado; uma expiração posterior mantém os dados", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    mocks.signOut.mockResolvedValue({ error: new Error("Failed to fetch") });
    expect(await failure(page.authService.signOut())).toBe("AppError");
    expect(page.gate.getState()).toMatchObject({ status: "ready", session: { user: { id: A } } });
    expect(disk(A)).toEqual(full("A"));
    await enter(page, null);
    expect(disk(A)).toEqual(full("A"));
  });

  it("sessão já revogada ou expirada: `already_ended`, nunca erro de saída; a limpeza pedida é feita e aguardada", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    // O cliente real tenta renovar, o servidor recusa em definitivo, ele descarta a sessão e devolve o erro.
    mocks.signOut.mockImplementation(async () => {
      page.receive(null);
      return { error: new Error("Invalid Refresh Token: Refresh Token Not Found") };
    });
    expect(await page.authService.signOut()).toBe("already_ended");
    expect(page.gate.getState()).toEqual({ status: "ready", session: null });
    expect(disk(A)).toEqual(EMPTY);
  });

  it("a revogação é descoberta antes, no registro de auditoria: mesmo resultado, sem chamar a saída do servidor", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    mocks.recordEvent.mockImplementation(async () => {
      page.receive(null);
      throw new Error("JWT expired");
    });
    expect(await page.authService.signOut()).toBe("already_ended");
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(disk(A)).toEqual(EMPTY);
  });

  it("falha só na auditoria não impede a saída confirmada", async () => {
    const page = await loadPage();
    await enter(page, A);
    mocks.recordEvent.mockRejectedValue(new Error("auditoria fora"));
    expect(await page.authService.signOut()).toBe("signed_out");
  });

  it("sessão já revogada e limpeza com falha: bloqueio, não aviso de sucesso", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    idb.fail(true);
    mocks.signOut.mockImplementation(async () => {
      page.receive(null);
      return { error: new Error("Invalid Refresh Token") };
    });
    expect(await failure(page.authService.signOut())).toBe("SessionCleanupError");
    expect(page.gate.getState()).toEqual({ status: "cleanup_failed" });
  });
});

describe("falha na limpeza", () => {
  it("bloqueia: nenhuma sessão é publicada, nem um login novo, até a nova tentativa limpar", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    idb.fail(true);
    expect(await failure(page.authService.signOut())).toBe("SessionCleanupError");

    page.receive(sessionOf(B));
    expect(page.gate.getState()).toEqual({ status: "cleanup_failed" });
    await page.gate.retry();
    expect(page.gate.getState()).toEqual({ status: "cleanup_failed" });

    idb.fail(false);
    await page.gate.retry();
    expect(page.gate.getState()).toMatchObject({ status: "ready", session: { user: { id: B } } });
    expect(disk(A)).toEqual(EMPTY);
  });

  it.each([["com a sessão", A], ["sem sessão", null]])("recarregar ou reabrir o navegador %s não escapa do bloqueio", async (_label, id) => {
    const before = await loadPage();
    await enter(before, A);
    await before.seed("A");
    idb.fail(true);
    await failure(before.authService.signOut());

    const after = await loadPage();
    after.receive(id ? sessionOf(id) : null);
    await settled(after, "cleanup_failed");
    expect(after.history.filter((state) => state.startsWith("ready"))).toEqual([]);
    idb.fail(false);
    await after.gate.retry();
    expect(after.gate.getState().status).toBe("ready");
    expect(disk(A)).toEqual(EMPTY);
  });

  it("IndexedDB que não responde: termina em bloqueio; a limpeza abandonada não apaga nada depois", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    vi.useFakeTimers();
    idb.hang();
    const leaving = failure(page.authService.signOut());
    await vi.advanceTimersByTimeAsync(15_000);
    expect(await leaving).toBe("SessionCleanupError");
    idb.resume();
    await vi.advanceTimersByTimeAsync(100);
    expect(page.gate.getState()).toEqual({ status: "cleanup_failed" });
    expect(disk(A)).toEqual(full("A"));
  });
});

describe("verificação de pendências (R4)", () => {
  it("distingue nada pendente de trabalho não enviado", async () => {
    const page = await loadPage();
    await enter(page, A);
    expect(await page.cleanup.checkPendingWork()).toBe("none");
    await page.seed("A");
    expect(await page.cleanup.checkPendingWork()).toBe("pending");
  });

  it("sem resposta: `unverified` no prazo; a resposta tardia não muda sessão nem dados; a nova tentativa funciona", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    vi.useFakeTimers();
    idb.hang();
    const check = page.cleanup.checkPendingWork();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(await check).toBe("unverified");
    idb.resume();
    await vi.advanceTimersByTimeAsync(100);
    vi.useRealTimers();
    expect(page.history).toEqual([`ready:${A}`]);
    expect(mocks.signOut).not.toHaveBeenCalled();
    expect(disk(A)).toEqual(full("A"));
    expect(await page.cleanup.checkPendingWork()).toBe("pending");
  });

  it("erro ou sessão trocada durante a verificação: `unverified`, nunca `none`", async () => {
    const page = await loadPage();
    await enter(page, A);
    const unregister = page.cleanup.registerPendingWork(async () => {
      throw new Error("falha");
    });
    expect(await page.cleanup.checkPendingWork()).toBe("unverified");
    unregister();
    const check = page.cleanup.checkPendingWork();
    page.receive(sessionOf(B));
    expect(await check).toBe("unverified");
  });
});

describe("sessão encerrada sem pedido (expirada, revogada, outra aba)", () => {
  it("sai da interface e da memória; o trabalho não enviado fica guardado para a MESMA conta", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    page.queryClient.setQueryData(["dado"], "da conta A");
    page.receive(null);
    expect(page.gate.getState()).toEqual({ status: "ending" });
    await settled(page, "ready");
    expect(page.queryClient.getQueryCache().getAll()).toHaveLength(0);
    await enter(page, A);
    expect((await page.offlineStoreFor(page.context()).listPhotoUploads()).map((photo) => photo.tenantId)).toEqual(["A"]);
  });

  it("outra conta não vê nem apaga o que ficou; a saída dela também não", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    await enter(page, B);
    expect(await page.offlineStoreFor(page.context()).countPending()).toBe(0);
    await page.seed("B");
    await page.authService.signOut();
    expect(disk(B)).toEqual(EMPTY);
    expect(disk(A)).toEqual(full("A"));
  });

  it("troca direta de conta (login em outra aba): passa por `ending` e limpa a memória antes de publicar", async () => {
    const page = await loadPage();
    await enter(page, A);
    page.queryClient.setQueryData(["dado"], "da conta A");
    await enter(page, B);
    expect(page.history).toEqual([`ready:${A}`, "ending", `ready:${B}`]);
    expect(page.queryClient.getQueryCache().getAll()).toHaveLength(0);
  });

  it("login e renovação do token são publicados na hora, sem passar por limpeza", async () => {
    const page = await loadPage();
    await page.receive(null);
    await page.receive(sessionOf(A, "1"));
    const context = page.context();
    page.receive(sessionOf(A, "2"));
    expect(page.gate.getState()).toMatchObject({ session: { access_token: sessionOf(A, "2").access_token } });
    expect(page.history).not.toContain("ending");
    // A renovação não interrompe as operações em andamento.
    expect(context.isCurrent()).toBe(true);
  });
});

describe("operações presas à conta de origem (R3)", () => {
  it("gravação iniciada por A: depois da troca, é interrompida e não chega ao espaço de B nem ao de A", async () => {
    const page = await loadPage();
    await enter(page, A);
    const fromA = page.context();
    await enter(page, B);
    expect(await failure(page.seed("atrasado", fromA))).toBe("StaleOperationError");
    page.drafts.rememberActiveDraftId(fromA, "atrasado");
    expect(disk(B)).toEqual(EMPTY);
    expect(disk(A)).toEqual(EMPTY);
  });

  it("a sessão muda enquanto o banco abre: a gravação já iniciada para antes da transação", async () => {
    const page = await loadPage();
    await enter(page, A);
    idb.hang();
    const saving = failure(page.offlineStoreFor(page.context()).saveInspectionUpdate({ inspectionId: "v", payload: {}, updatedAt: "1" }));
    page.receive(null);
    idb.resume();
    expect(await saving).toBe("StaleOperationError");
    expect(disk(A).updates).toEqual([]);
  });

  it("leitura atrasada não entrega os dados de A a uma operação encerrada", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.seed("A");
    const reading = failure(page.offlineStoreFor(page.context()).listPhotoUploads());
    page.receive(sessionOf(B));
    expect(await reading).toBe("StaleOperationError");
  });

  it("a mesma conta que entra de novo não herda as operações da sessão anterior", async () => {
    const page = await loadPage();
    await enter(page, A);
    const old = page.context();
    await enter(page, null);
    await enter(page, A);
    expect(old.isCurrent()).toBe(false);
    expect(await failure(page.seed("antigo", old))).toBe("StaleOperationError");
  });

  /** Fila de A com duas vistorias; o envio da primeira fica esperando a resposta. */
  async function flushInterrupted(page: Page) {
    const store = page.offlineStoreFor(page.context());
    for (const id of ["v1", "v2"]) await store.saveInspectionUpdate({ inspectionId: id, payload: { mark: id }, updatedAt: "1" });
    const sent: string[] = [];
    let answer!: () => void;
    const real = vi.spyOn(page.inspections.inspectionService, "update").mockImplementation((async (
      id: string,
      _payload: unknown,
      options: { assertSession: () => Promise<void> },
    ) => {
      await options.assertSession();
      sent.push(id);
      await new Promise<void>((resolve) => (answer = resolve));
    }) as never);
    const flushing = page.queue.flushOfflineQueue(page.context());
    await vi.waitFor(() => expect(sent).toEqual(["v1"]));
    return { sent, flushing, answer: () => answer(), real };
  }

  it("envio da fila de A: a troca para B interrompe; o item já enviado sai da fila de A e o outro fica nela", async () => {
    const page = await loadPage();
    await enter(page, A);
    const { sent, flushing, answer } = await flushInterrupted(page);
    await enter(page, B);
    answer();
    await flushing;
    expect(sent).toEqual(["v1"]);
    expect(disk(A).updates).toEqual(["v2"]);
    expect(disk(B)).toEqual(EMPTY);
  });

  it("outra aba trocou o token antes de esta página saber: o envio é recusado pela fonte do token", async () => {
    const page = await loadPage();
    await enter(page, A);
    await page.offlineStoreFor(page.context()).saveInspectionUpdate({ inspectionId: "v1", payload: { mark: "v1" }, updatedAt: "1" });
    const sent: string[] = [];
    vi.spyOn(page.inspections.inspectionService, "update").mockImplementation((async (id: string, _payload: unknown, options: { assertSession: () => Promise<void> }) => {
      await options.assertSession();
      sent.push(id);
    }) as never);
    mocks.getSession.mockResolvedValue({ data: { session: sessionOf(B) }, error: null });
    expect(await page.queue.flushOfflineQueue(page.context())).toEqual({ synced: 0, failed: 1 });
    expect(sent).toEqual([]);
    expect(disk(A).updates).toEqual(["v1"]);
  });

  it("alteração mais nova, gravada durante o envio, continua na fila", async () => {
    const page = await loadPage();
    await enter(page, A);
    const { flushing, answer, real } = await flushInterrupted(page);
    await page.offlineStoreFor(page.context()).saveInspectionUpdate({ inspectionId: "v1", payload: { mark: "v1-nova" }, updatedAt: "2" });
    real.mockResolvedValue(undefined as never);
    answer();
    await flushing;
    expect(disk(A).updates).toEqual(["v1-nova"]);
  });

  it("contexto do Supabase nunca alcança o espaço Torres, mesmo com o provedor trocado, e vice-versa", async () => {
    const page = await loadPage();
    await enter(page, A);
    const supabase = page.context();
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    page.contexts.openTorresStorage({ accountId: A, tenantId: "empresa", sessionId: "t1" });
    const torres = page.context();
    await page.seed("supabase", supabase);
    await page.seed("torres", torres);
    vi.stubEnv("VITE_AUTH_PROVIDER", "supabase");
    await page.seed("torres", torres);
    expect(disk(A)).toEqual(full("supabase"));
    expect(idb.names().filter((name) => name !== EXIT_DB)).toEqual([`torres-api:${DB}:empresa:${A}`, `${DB}:${A}`]);
    expect(storage.get(`torres-api:${POINTER}:empresa:${A}`)).toBe("torres");
  });

  it("sem sessão não há espaço: ler, gravar e enviar são recusados", async () => {
    const page = await loadPage();
    await enter(page, null);
    expect(await failure(page.seed("x"))).toBe("StaleOperationError");
    expect(await failure(page.queue.getPendingSyncCount(page.context()))).toBe("StaleOperationError");
    expect(idb.names().filter((name) => name !== EXIT_DB)).toEqual([]);
  });
});

describe("quarentena dos dados sem dono (R1)", () => {
  const plantLegacy = () => {
    idb.plant(DB, {
      pending_inspection_updates: [{ inspectionId: "v9", payload: { mark: "antigo" }, updatedAt: "0" }],
      // `uploadedBy` igual ao da conta que entra: nem assim é atribuído sozinho.
      pending_photo_uploads: [{ id: "f9", tenantId: "antigo", uploadedBy: B }],
      local_form_snapshots: [{ inspectionId: "v9", data: { mark: "antigo" }, updatedAt: "0" }],
    });
    storage.set(POINTER, "antigo");
    storage.set(SERVICE, "antigo");
  };

  async function expectQuarantined(page: Page) {
    const context = page.context();
    const store = page.offlineStoreFor(context);
    expect(await store.countPending()).toBe(0);
    expect(await store.getFormSnapshot("v9")).toBeNull();
    expect(page.drafts.getRememberedActiveDraftId(context)).toBeNull();
    expect(page.drafts.getRememberedActiveDraftServiceId(context)).toBeNull();
    expect(await page.cleanup.checkPendingWork()).toBe("none");
    const update = vi.spyOn(page.inspections.inspectionService, "update");
    expect(await page.queue.flushOfflineQueue(context)).toEqual({ synced: 0, failed: 0 });
    expect(update).not.toHaveBeenCalled();
    expect(disk(null)).toEqual(full("antigo"));
  }

  it("sessão que já estava aberta na atualização não herda nada", async () => {
    plantLegacy();
    // Marca deixada por uma versão intermediária de desenvolvimento: não vale mais.
    storage.set("torres:legacy-storage-owner", B);
    const page = await loadPage();
    await page.receive(sessionOf(B)); // primeira informação da página já é uma sessão
    await expectQuarantined(page);
  });

  it("login por link de e-mail (a página já abre com a sessão da URL) não herda, nem depois de recarregar", async () => {
    plantLegacy();
    const page = await loadPage();
    await page.receive(sessionOf(B, "da-url"));
    page.receive(sessionOf(B, "SIGNED_IN repetido"));
    await expectQuarantined(page);
    const reloaded = await loadPage();
    await reloaded.receive(sessionOf(B));
    await expectQuarantined(reloaded);
  });

  it("login comum, saída, outra conta e limpeza com falha: os dados antigos ficam intactos", async () => {
    plantLegacy();
    const before = structuredClone(idb.dump(DB));
    const page = await loadPage();
    await enter(page, null);
    await enter(page, A);
    await expectQuarantined(page);
    await page.seed("A");
    await page.authService.signOut();
    await enter(page, B);
    await page.seed("B");
    idb.fail(true);
    await failure(page.authService.signOut());
    idb.fail(false);
    const reloaded = await loadPage();
    reloaded.receive(null);
    await settled(reloaded, "ready");
    expect(idb.dump(DB)).toEqual(before);
    expect([storage.get(POINTER), storage.get(SERVICE)]).toEqual(["antigo", "antigo"]);
  });
});
