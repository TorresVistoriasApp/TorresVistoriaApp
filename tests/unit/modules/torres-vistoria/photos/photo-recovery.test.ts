import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../../../../helpers/fake-browser-storage";
import { fakePhotoServer } from "../../../../helpers/fake-photo-server";

/**
 * Correções C1, A1, M1, M2 e M3 da persistência de fotos. Mesmo esquema de
 * photo-persistence.test.ts: código real, com servidor, disco e compressão falsos.
 * `openPage()` é uma carga nova da página sobre o mesmo disco e o mesmo servidor.
 */

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_USER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const INSPECTION = "33333333-3333-4333-8333-333333333333";
const OTHER_INSPECTION = "44444444-4444-4444-8444-444444444444";

const mocks = vi.hoisted(() => ({
  db: {} as Record<string, unknown>,
  prepare: null as unknown as (file: File, options: { signal: AbortSignal }) => Promise<File>,
}));
vi.mock("@/infra/supabase/client", () => ({ db: new Proxy({}, { get: (_target, key: string) => mocks.db[key] }) }));
vi.mock("@/shared/lib/compress-image", () => ({
  preparePhotoForUpload: (file: File, options: { signal: AbortSignal }) => mocks.prepare(file, options),
  prepareUploadAssets: async (file: File) => ({ thumbnail: file, metadata: { width: 1, height: 1, resolution: "1x1", contentHash: null } }),
}));

let idb: ReturnType<typeof fakeIndexedDb>;
let server: ReturnType<typeof fakePhotoServer>;
let account = USER;
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
const instant = async (file: File) => new File([file], "foto.webp", { type: "image/webp" });
const never = () => new Promise<never>(() => undefined);

beforeEach(() => {
  idb = fakeIndexedDb();
  account = USER;
  server = fakePhotoServer(() => ({ access_token: `h.${b64({ sub: account, session_id: `s-${account}` })}.s`, expires_at: Date.now() }));
  mocks.db = server.db;
  mocks.prepare = instant;
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", fakeLocalStorage(new Map()));
  vi.stubGlobal("navigator", { onLine: true, userAgent: "teste" });
  for (const method of ["log", "info", "warn", "error"] as const) vi.spyOn(console, method).mockReturnValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openPage() {
  vi.resetModules();
  const [session, outbox, local, queue, { photoService }, { offlineStoreFor }, { draftService }, { inspectionService }, cleanup, registration] = await Promise.all([
    import("@/shared/lib/session-storage"),
    import("@/modules/torres-vistoria/draft/lib/photo-outbox"),
    import("@/modules/torres-vistoria/draft/lib/local-photos"),
    import("@/modules/torres-vistoria/draft/lib/sync-queue"),
    import("@/modules/torres-vistoria/services/photo-service"),
    import("@/modules/torres-vistoria/draft/lib/offline-store"),
    import("@/modules/torres-vistoria/draft/services/draft-service"),
    import("@/modules/torres-vistoria/services/inspection-service"),
    import("@/core/auth/session-cleanup"),
    import("@/modules/torres-vistoria/draft/register-session-data"),
  ]);
  session.openSessionStorage({ accountId: account, sessionId: `s-${account}`, confirm: () => true });
  registration.registerDraftSessionData();
  const context = session.currentStorageContext();

  const capture = (category: string, { inspectionId = INSPECTION, file = shot(category), onSlow }: { inspectionId?: string; file?: File; onSlow?: () => void } = {}) =>
    outbox.capturePhoto(context, { file, category, inspectionId, tenantId: TENANT, uploadedBy: account, inspectionLabel: "nº 7 · ABC-1D23" }, { onSlow });
  const send = (id: string, options?: { steal?: boolean }) => queue.sendStoredPhoto(context, id, options);
  /** Tudo o que a conta tem no aparelho, como em "Fotos no aparelho". */
  const all = async (tenantId = TENANT) => (await outbox.listLocalPhotos(context, { tenantId, userId: account })).photos;
  const states = async () => (await all()).map(({ state }) => state);
  /** A lista única que a vistoria mostra. */
  const screen = async () => {
    const own = (await outbox.listLocalPhotos(context, { inspectionId: INSPECTION, tenantId: TENANT, userId: account })).photos;
    return local.mergeInspectionPhotos(await photoService.listByInspection(INSPECTION), own);
  };
  const flush = () => queue.flushPendingPhotos(context, { force: true });
  return { session, context, outbox, local, queue, photoService, store: offlineStoreFor(context), draftService, inspectionService, cleanup, capture, send, all, states, screen, flush };
}

const shot = (content: string, name = "IMG_1.jpg", type = "image/jpeg") => new File([content], name, { type });
const onDisk = () => (idb.dump(`torres-vistoria-offline:${USER}`)?.pending_photo_uploads ?? []) as Array<{ id: string; photoId: string; blob: File; state: string; attempts: number }>;
const uploads = () => server.calls.filter((call) => call === "upload").length;
const deletions = () => server.calls.filter((call) => call.startsWith("delete:") || call.startsWith("rpc:") || call === "remove");
const onlySetTimeout = { toFake: ["setTimeout", "clearTimeout"] as ("setTimeout" | "clearTimeout")[] };

describe("C1 — o prazo do rascunho nunca apaga fotos", () => {
  it("vencida com foto já confirmada: nada é apagado, nesta abertura nem nas próximas", async () => {
    const page = await openPage();
    const { id } = await page.capture("FRENTE");
    expect(await page.send(id)).toBe("confirmed");
    server.expire(INSPECTION);
    expect(await page.draftService.cleanupExpiredDrafts()).toBe(0);

    // A cópia local já saiu pelo prazo dela: a proteção vem do servidor.
    await page.store.purgeConfirmedPhotos(new Date(Date.now() + 1e10));
    const reopened = await openPage();
    expect(await reopened.all()).toEqual([]);
    expect(await reopened.draftService.cleanupExpiredDrafts()).toBe(0);
    expect(deletions()).toEqual([]);
    expect(server.objects.size).toBe(2);
    expect(server.rows()).toHaveLength(1);
  });

  it("vencida com foto pendente: enviá-la não torna a vistoria excluível", async () => {
    server.fail("upload", "network");
    const page = await openPage();
    const { id } = await page.capture("FRENTE");
    await page.send(id);
    server.expire(INSPECTION);
    expect(await page.draftService.cleanupExpiredDrafts()).toBe(0);
    expect(await page.flush()).toEqual({ synced: 1, failed: 0 });
    expect(await page.draftService.cleanupExpiredDrafts()).toBe(0);
    expect(await (await openPage()).draftService.cleanupExpiredDrafts()).toBe(0);
    expect(deletions()).toEqual([]);
  });

  it("foto em envio, em remoção, ou ainda só na memória também protege", async () => {
    const page = await openPage();
    mocks.prepare = never;
    const sending = await page.capture("FRENTE");
    void page.send(sending.id);
    await vi.waitFor(async () => expect(await page.states()).toEqual(["sending"]));
    server.expire(INSPECTION, OTHER_INSPECTION);
    idb.fail(true);
    await page.capture("TRASEIRA", { inspectionId: OTHER_INSPECTION });
    idb.fail(false);
    expect(await page.outbox.inspectionsWithLocalPhotos(page.context)).toEqual(new Set([INSPECTION, OTHER_INSPECTION]));
    expect(await page.draftService.cleanupExpiredDrafts()).toBe(0);
    expect(deletions()).toEqual([]);
  });

  it("vencida sem nenhuma foto sai, sozinha, sem a rotina que apaga todas de uma vez", async () => {
    const page = await openPage();
    await page.send((await page.capture("FRENTE")).id);
    server.expire(INSPECTION, OTHER_INSPECTION);
    expect(await page.draftService.cleanupExpiredDrafts()).toBe(1);
    expect(deletions()).toEqual([`delete:inspections:${OTHER_INSPECTION}`]);
  });

  it.each(["disco", "servidor"])("sem conseguir consultar o %s, nada é apagado", async (source) => {
    const page = await openPage();
    server.expire(INSPECTION);
    if (source === "disco") idb.unavailable(true);
    else server.offline(true);
    expect(await page.draftService.cleanupExpiredDrafts()).toBe(0);
    expect(deletions()).toEqual([]);
  });
});

describe("A1 — recuperar fotos que não podem ser enviadas", () => {
  it.each([
    ["excluída", "gone", "não está disponível no servidor"],
    ["concluída em outro aparelho", "completed", "já foi concluída"],
  ] as const)("vistoria %s: a foto continua acessível, identificada, com o motivo e o arquivo original", async (_name, reason, message) => {
    server.refuse(INSPECTION, reason);
    const page = await openPage();
    await page.send((await page.capture("FRENTE", { file: shot("bytes originais", "IMG_9.HEIC", "image/heic") })).id);

    const reopened = await openPage();
    const [item] = await reopened.all();
    expect(item).toMatchObject({ state: "failed", photo: { category: "FRENTE", lastError: expect.stringContaining(message) } });
    expect(reopened.local.describeInspection(item!.photo)).toBe("Vistoria nº 7 · ABC-1D23");

    const requests = server.calls.length;
    const file = reopened.local.originalPhotoFile(item!.photo);
    expect(await file.text()).toBe("bytes originais");
    expect(file).toMatchObject({ type: "image/heic" });
    expect(file.name).toMatch(/^vistoria-no?-7-abc-1d23_.+_\d{8}-\d{6}_[0-9a-f]{8}\.heic$/);
    // Exportar não fala com o servidor nem altera a foto guardada.
    expect(server.calls).toHaveLength(requests);
    expect(onDisk()).toHaveLength(1);
  });

  it("foto que o disco recusou também pode ser exportada", async () => {
    const page = await openPage();
    idb.fail(true);
    expect((await page.capture("FRENTE")).saved).toBe(false);
    const [item] = await page.all();
    expect(item!.state).toBe("unprotected");
    expect(await page.local.originalPhotoFile(item!.photo).text()).toBe("FRENTE");
  });

  it("fotos do mesmo segundo e categoria têm nomes diferentes", async () => {
    const page = await openPage();
    await Promise.all([page.capture("FRENTE"), page.capture("FRENTE")]);
    const names = (await page.all()).map(({ photo }) => page.local.originalPhotoFile(photo).name);
    expect(new Set(names).size).toBe(2);
  });

  it("outra conta, e outra empresa da mesma conta, não veem nem exportam nada", async () => {
    server.refuse(INSPECTION, "gone");
    const page = await openPage();
    await page.send((await page.capture("FRENTE")).id);
    expect(await page.all(OTHER_TENANT)).toEqual([]);
    page.session.closeSessionStorage();
    expect(await page.outbox.listLocalPhotos(page.context, { tenantId: TENANT, userId: USER })).toEqual({ photos: [], disk: "failed", inMemory: 0 });

    account = OTHER_USER;
    expect(await (await openPage()).all()).toEqual([]);
    account = USER;
    expect(await (await openPage()).all()).toHaveLength(1);
  });

  it("a área mostra vistoria, categoria, data, motivo e ações; remover pede confirmação", async () => {
    server.refuse(INSPECTION, "gone");
    const page = await openPage();
    await page.send((await page.capture("FRENTE")).id);
    const [item] = await page.all();
    const { LocalPhotoRow } = await import("@/modules/torres-vistoria/draft/components/local-photos-panel");
    const noop = () => undefined;
    const render = (state: "failed" | "confirmed") =>
      renderToStaticMarkup(createElement(LocalPhotoRow, { item: { ...item!, state }, image: { full: "blob:f", thumbnail: "blob:t" }, onSave: noop, onRetry: noop, onRemove: noop }));
    const failed = render("failed");
    for (const text of ["Vistoria nº 7 · ABC-1D23", "blob:t", "Motivo: A vistoria não está disponível", "Falha no envio", "Salvar arquivo", "Tentar enviar", "Remover"]) expect(failed).toContain(text);
    expect(failed).toMatch(/\d{2}\/\d{2}\/\d{4}/);
    expect(failed).not.toContain("Remover definitivamente");
    // Já no servidor: só exportar.
    expect(render("confirmed")).not.toMatch(/Tentar enviar|Remover/);
    expect(render("confirmed")).toContain("Salvar arquivo");
  });

  it("salvar arquivo: download comum, ou o menu do sistema no iPhone; nada é dado como salvo", async () => {
    const link = { click: vi.fn(), remove: vi.fn(), href: "", download: "" };
    vi.stubGlobal("document", { createElement: () => link, body: { appendChild: vi.fn() } });
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:x");
    const { saveFileToDevice } = await import("@/shared/lib/save-file");
    const file = shot("a", "foto.jpg");
    expect(await saveFileToDevice(file)).toBe("download_started");
    expect(link).toMatchObject({ href: "blob:x", download: "foto.jpg" });

    const share = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { userAgent: "iPhone", canShare: () => true, share });
    expect(await saveFileToDevice(file)).toBe("shared");
    expect(share).toHaveBeenCalledWith({ files: [file] });
    share.mockRejectedValueOnce(Object.assign(new Error(), { name: "AbortError" }));
    expect(await saveFileToDevice(file)).toBe("cancelled");
    expect(link.click).toHaveBeenCalledTimes(1);
    share.mockRejectedValueOnce(Object.assign(new Error(), { name: "NotAllowedError" }));
    expect(await saveFileToDevice(file)).toBe("download_started");
  });
});

describe("M1 — compressão travada não segura a fila", () => {
  it("duas travam, a terceira e a quarta seguem; as travadas ficam com o original e são reenviadas após recarregar", async () => {
    vi.useFakeTimers(onlySetTimeout);
    const signals: AbortSignal[] = [];
    mocks.prepare = (file, { signal }) => {
      signals.push(signal);
      return signals.length <= 2 ? never() : instant(file);
    };
    const page = await openPage();
    for (const category of ["FRENTE", "TRASEIRA", "CAPO", "TETO"]) {
      const capturing = page.capture(category);
      await vi.advanceTimersByTimeAsync(20);
      void page.send((await capturing).id);
    }
    await vi.advanceTimersByTimeAsync(80_000);
    expect(server.rows()).toEqual([]);
    await vi.advanceTimersByTimeAsync(15_000);
    vi.useRealTimers();
    await vi.waitFor(async () => expect(await page.states()).toEqual(["failed", "failed", "confirmed", "confirmed"]));
    // O trabalho abandonado foi mandado parar.
    expect(signals.slice(0, 2).map(({ aborted }) => aborted)).toEqual([true, true]);
    const [stuck] = await page.all();
    expect(stuck!.photo.lastError).toContain("preparação da imagem demorou demais");
    expect(await stuck!.photo.blob.text()).toBe("FRENTE");

    mocks.prepare = instant;
    const reopened = await openPage();
    expect(await reopened.flush()).toEqual({ synced: 2, failed: 0 });
    expect(server.rows()).toHaveLength(4);
    expect(new Set(server.rows().map(({ id }) => id))).toEqual(new Set(onDisk().map(({ id }) => id)));
  });

  it("erro numa foto não impede as outras, e a repetição usa o mesmo UUID", async () => {
    mocks.prepare = (file) => (file.name === "ruim.jpg" ? Promise.reject(new Error("Falha ao converter imagem.")) : instant(file));
    const page = await openPage();
    const [bad, ...good] = await Promise.all([page.capture("FRENTE", { file: shot("x", "ruim.jpg") }), page.capture("TRASEIRA"), page.capture("CAPO")]);
    expect(await Promise.all([bad!, ...good].map(({ id }) => page.send(id)))).toEqual(["failed", "confirmed", "confirmed"]);
    expect((await page.all()).find(({ photo }) => photo.id === bad!.id)!.photo.lastError).toContain("Não foi possível preparar esta imagem");
    mocks.prepare = instant;
    expect(await page.send(bad!.id, { steal: true })).toBe("confirmed");
    expect(server.rows().map(({ id }) => id)).toContain(bad!.id);
    expect(onDisk().find(({ id }) => id === bad!.id)).toMatchObject({ photoId: bad!.id, attempts: 2 });
  });

  it("remover uma foto em preparo cancela o preparo na hora e não envia nada", async () => {
    let signal!: AbortSignal;
    mocks.prepare = (_file, options) => ((signal = options.signal), never());
    const page = await openPage();
    const { id } = await page.capture("FRENTE");
    const sending = page.send(id);
    await vi.waitFor(async () => expect(await page.states()).toEqual(["sending"]));
    await page.outbox.removeLocalPhoto(page.context, { id, inspectionId: INSPECTION }, page.queue.photoBackendFor(page.context));
    expect(await sending).toBe("failed");
    expect(signal.aborted).toBe(true);
    await vi.waitFor(() => expect(onDisk()).toEqual([]));
    expect(uploads()).toBe(0);
  });

  it("trave onde travar, a vez é devolvida", async () => {
    vi.useFakeTimers(onlySetTimeout);
    const page = await openPage();
    const backend = { send: vi.fn(never), reconcile: async () => null, discard: async () => undefined };
    const ids: string[] = [];
    for (const category of ["FRENTE", "TRASEIRA", "CAPO"]) {
      const capturing = page.capture(category);
      await vi.advanceTimersByTimeAsync(20);
      ids.push((await capturing).id);
    }
    const results = Promise.all(ids.map((id) => page.outbox.sendPhoto(page.context, id, backend)));
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
    expect(backend.send).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
    expect(await results).toEqual(["failed", "failed", "failed"]);
    expect(onDisk()).toHaveLength(3);
  });
});

describe("M2 — o servidor recebeu, a resposta não chegou", () => {
  /** A resposta se perde, e a conferência imediata também não tem rede: só resta reconciliar depois. */
  async function lostAnswer() {
    const page = await openPage();
    const { id } = await page.capture("FRENTE");
    const find = vi.spyOn(page.photoService, "findUploaded");
    server.fail("insert", "lost");
    const list = server.db.storage.from;
    server.db.storage.from = () => ({ ...list(), list: async () => ({ data: null, error: { message: "Failed to fetch" } }) }) as never;
    expect(await page.send(id)).toBe("failed");
    server.db.storage.from = list;
    find.mockRestore();
    expect(server.rows().filter((row) => row.id === id)).toHaveLength(1);
    return { page, id };
  }

  it("concluída em outro aparelho: a foto é reconhecida pelo UUID, sem reenviar nem duplicar", async () => {
    const { id } = await lostAnswer();
    server.refuse(INSPECTION, "completed");
    const sent = uploads();
    const reopened = await openPage();
    expect(await reopened.flush()).toEqual({ synced: 1, failed: 0 });
    expect(uploads()).toBe(sent);
    expect(server.rows().map((row) => row.id)).toEqual([id]);
    expect(await reopened.states()).toEqual(["confirmed"]);
    expect((await reopened.screen()).map((photo) => photo.local?.state ?? "servidor")).toEqual(["servidor"]);
  });

  it("não vira pendência fantasma no laudo nem no logout", async () => {
    const { page } = await lostAnswer();
    server.refuse(INSPECTION, "completed");
    const blocker = async () => page.local.photoEmissionBlocker(page.local.summarizePhotoSync(await page.screen()), { disk: "ok", inMemory: 0 });
    // O registro sozinho não comprova o arquivo: até a conferência, ela ainda bloqueia.
    expect(await blocker()).not.toBeNull();
    await page.outbox.reconcilePhotos(page.context, page.queue.photoBackendFor(page.context));
    expect(await blocker()).toBeNull();
    expect(await page.cleanup.checkPendingWork()).toBe("none");

  });

  it("não vira pendência fantasma na exclusão da vistoria", async () => {
    const { page } = await lostAnswer();
    await page.inspectionService.softDelete(INSPECTION);
    expect(deletions()).toContain(`delete:inspections:${INSPECTION}`);
  });

  it("sem rede para conferir, continua pendente: não saber não é confirmar", async () => {
    const { page } = await lostAnswer();
    server.offline(true);
    expect(await page.cleanup.checkPendingWork()).toBe("pending");
    await expect(page.draftService.deleteDraft(INSPECTION)).rejects.toThrow("1 foto ainda não enviada");
    expect(await page.states()).toEqual(["failed"]);
  });

  it("arquivo sem registro, ou registro sem arquivo, não confirma: o envio é completado com o mesmo UUID", async () => {
    const page = await openPage();
    server.fail("insert", "network");
    const first = await page.capture("FRENTE");
    await page.send(first.id);
    expect(server.objects.size).toBe(2);
    await page.outbox.reconcilePhotos(page.context, page.queue.photoBackendFor(page.context));
    expect(await page.states()).toEqual(["failed"]);
    expect(await page.flush()).toEqual({ synced: 1, failed: 0 });

    const { page: other, id } = await lostAnswer();
    server.objects.clear();
    await other.outbox.reconcilePhotos(other.context, other.queue.photoBackendFor(other.context));
    expect((await other.all()).find(({ photo }) => photo.id === id)!.state).toBe("failed");
    expect(await other.flush()).toEqual({ synced: 1, failed: 0 });
    expect(server.objects.size).toBe(2);
    expect(server.rows().filter((row) => row.id === id)).toHaveLength(1);
  });

  it("registro com o mesmo UUID em outra vistoria ou empresa não confirma", async () => {
    const { page, id } = await lostAnswer();
    for (const other of [{ inspectionId: OTHER_INSPECTION, tenantId: TENANT }, { inspectionId: INSPECTION, tenantId: OTHER_TENANT }]) {
      expect(await page.photoService.findUploaded({ photoId: id, ...other })).toBeNull();
    }
    expect(await page.photoService.findUploaded({ photoId: id, inspectionId: INSPECTION, tenantId: TENANT })).toMatchObject({ id });
  });

  it("duas abas enviando a mesma foto ao mesmo tempo: um registro só", async () => {
    const first = await openPage();
    const { id } = await first.capture("FRENTE");
    const second = await openPage();
    expect(await Promise.all([first.send(id, { steal: true }), second.send(id, { steal: true })])).toEqual(["confirmed", "confirmed"]);
    expect(server.rows()).toHaveLength(1);
    expect(server.objects.size).toBe(2);
  });
});

describe("M3 — quem decide é o resultado da gravação, não o tempo", () => {
  async function slowCapture() {
    vi.useFakeTimers(onlySetTimeout);
    const page = await openPage();
    idb.hang();
    const onSlow = vi.fn();
    const capturing = page.capture("FRENTE", { onSlow });
    await vi.advanceTimersByTimeAsync(9_000);
    expect(onSlow).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onSlow).toHaveBeenCalledTimes(1);
    return { page, capturing };
  }

  it("conclui depois de 10 s: a foto é uma só, salva, enviada, e não volta depois da limpeza", async () => {
    const { page, capturing } = await slowCapture();
    expect(page.outbox.countPhotosInMemory(page.context)).toBe(1);
    idb.resume();
    await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();
    const { id, saved } = await capturing;
    expect(saved).toBe(true);
    expect(await page.states()).toEqual(["stored"]);
    expect(page.outbox.countPhotosInMemory(page.context)).toBe(0);

    expect(await page.send(id)).toBe("confirmed");
    expect(await page.outbox.pendingPhotosByInspection(page.context)).toEqual(new Map());
    await page.store.purgeConfirmedPhotos(new Date(Date.now() + 1e10));
    expect(await page.all()).toEqual([]);
    expect(await (await openPage()).all()).toEqual([]);
  });

  it("enquanto grava: não é dada como salva nem como perdida, e não é enviada", async () => {
    const { page, capturing } = await slowCapture();
    const reading = page.all();
    await vi.advanceTimersByTimeAsync(10_100);
    const [item] = await reading;
    expect(item!.state).toBe("saving");
    const summary = page.local.summarizePhotoSync([page.local.toInspectionPhoto(item!, null)]);
    expect(summary).toEqual({ saving: 1, unprotected: 0, unsent: 0, failed: 0 });
    expect(page.local.describePhotoSync(summary, { disk: "ok", inMemory: 0 })?.text).toContain("ainda sendo gravada");
    expect(page.local.photoEmissionBlocker(summary, { disk: "ok", inMemory: 0 })).not.toBeNull();
    expect(server.calls).toEqual([]);
    // Pode ser exportada mesmo assim.
    expect(await page.local.originalPhotoFile(item!.photo).text()).toBe("FRENTE");
    idb.resume();
    await vi.advanceTimersByTimeAsync(500);
    await capturing;
  });

  it("falha depois de 10 s: só então é declarada não protegida, com o motivo e o arquivo", async () => {
    const { page, capturing } = await slowCapture();
    idb.fail(true);
    idb.resume();
    await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();
    expect((await capturing).saved).toBe(false);
    const [item] = await page.all();
    expect(item).toMatchObject({ state: "unprotected", photo: { lastError: expect.any(String) } });
    expect(await item!.photo.blob.text()).toBe("FRENTE");

    idb.fail(false);
    expect(await page.outbox.protectAgain(item!.photo.id)).toBe(true);
    expect(await page.states()).toEqual(["stored"]);
    expect(onDisk()).toHaveLength(1);
  });

  it("removida enquanto gravava: a gravação tardia não a traz de volta", async () => {
    const { page, capturing } = await slowCapture();
    const reading = page.all();
    await vi.advanceTimersByTimeAsync(10_100);
    const [item] = await reading;
    await page.outbox.removeLocalPhoto(page.context, { id: item!.photo.id, inspectionId: INSPECTION }, page.queue.photoBackendFor(page.context));
    idb.resume();
    await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();
    await capturing;
    expect(onDisk()).toEqual([]);
    expect(await page.all()).toEqual([]);
    expect(await (await openPage()).all()).toEqual([]);
  });

  it("página recarregada com a gravação atrasada: vale o que chegou ao disco, uma vez só", async () => {
    const { capturing } = await slowCapture();
    idb.resume();
    await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();
    await capturing;
    const reopened = await openPage();
    expect(await reopened.states()).toEqual(["stored"]);
    expect(await reopened.flush()).toEqual({ synced: 1, failed: 0 });
    expect(server.rows()).toHaveLength(1);
  });
});
