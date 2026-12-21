import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../../../../helpers/fake-browser-storage";
import { fakePhotoServer } from "../../../../helpers/fake-photo-server";

/**
 * Persistência das fotos ponta a ponta, sem navegador: captura (hook), caixa de saída,
 * IndexedDB, serviço de fotos e sincronização REAIS. Falsos: o servidor, o disco e a
 * compressão (não há canvas no Node). `openPage()` é uma carga nova da página: módulos
 * novos, mesmo disco e mesmo servidor.
 */

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_USER = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const INSPECTION = "33333333-3333-4333-8333-333333333333";
const OTHER_INSPECTION = "44444444-4444-4444-8444-444444444444";

const mocks = vi.hoisted(() => ({ db: {} as Record<string, unknown>, user: {} as Record<string, unknown>, prepare: null as unknown as (file: File) => Promise<File> }));
vi.mock("@/infra/supabase/client", () => ({ db: new Proxy({}, { get: (_target, key: string) => mocks.db[key] }) }));
vi.mock("@/core/auth/user-context", () => ({ useUser: () => mocks.user }));
vi.mock("@/shared/lib/compress-image", () => ({
  preparePhotoForUpload: (file: File) => mocks.prepare(file),
  prepareUploadAssets: async (file: File) => ({ thumbnail: file, metadata: { width: 1, height: 1, resolution: "1x1", contentHash: null } }),
}));

let idb: ReturnType<typeof fakeIndexedDb>;
let server: ReturnType<typeof fakePhotoServer>;
const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
let account = USER;
let signedIn = true;

beforeEach(() => {
  idb = fakeIndexedDb();
  account = USER;
  signedIn = true;
  server = fakePhotoServer(() => (signedIn ? { access_token: `h.${b64({ sub: account, session_id: `s-${account}` })}.s`, expires_at: Date.now() } : null));
  mocks.db = server.db;
  mocks.user = { tenantId: TENANT, userId: USER };
  mocks.prepare = async (file) => new File([file], "foto.webp", { type: "image/webp" });
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", fakeLocalStorage(new Map()));
  vi.stubGlobal("navigator", { onLine: true, userAgent: "teste" });
  vi.spyOn(console, "warn").mockReturnValue(undefined);
  vi.spyOn(console, "error").mockReturnValue(undefined);
  vi.spyOn(console, "log").mockReturnValue(undefined);
  vi.spyOn(console, "info").mockReturnValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

async function openPage() {
  vi.resetModules();
  const [session, hooks, outbox, local, queue, { photoService }, { offlineStoreFor }, { draftService }, { inspectionService }] = await Promise.all([
    import("@/shared/lib/session-storage"),
    import("@/modules/torres-vistoria/hooks/use-photos"),
    import("@/modules/torres-vistoria/draft/lib/photo-outbox"),
    import("@/modules/torres-vistoria/draft/lib/local-photos"),
    import("@/modules/torres-vistoria/draft/lib/sync-queue"),
    import("@/modules/torres-vistoria/services/photo-service"),
    import("@/modules/torres-vistoria/draft/lib/offline-store"),
    import("@/modules/torres-vistoria/draft/services/draft-service"),
    import("@/modules/torres-vistoria/services/inspection-service"),
  ]);
  session.openSessionStorage({ accountId: account, sessionId: `s-${account}`, confirm: () => true });
  const context = session.currentStorageContext();

  /** As ações como a tela as recebe. */
  const actions = (inspectionId = INSPECTION) => {
    let value!: ReturnType<typeof hooks.usePhotoOutbox>;
    renderToStaticMarkup(createElement(() => ((value = hooks.usePhotoOutbox(inspectionId)), null)));
    return value;
  };
  const listLocal = (inspectionId = INSPECTION) =>
    outbox.listLocalPhotos(context, { inspectionId, tenantId: mocks.user.tenantId as string, userId: mocks.user.userId as string });
  /** A lista única que a vistoria mostra. */
  const photos = async (inspectionId = INSPECTION) => {
    const confirmed = await photoService.listByInspection(inspectionId).catch(() => undefined);
    return local.mergeInspectionPhotos(confirmed, (await listLocal(inspectionId)).photos);
  };
  const states = async (inspectionId = INSPECTION) => (await photos(inspectionId)).map((photo) => photo.local?.state ?? "servidor");
  const settled = () => vi.waitFor(async () => {
    const { photos: list } = await listLocal();
    expect(list.filter(({ photo, state }) => state === "sending" || (state === "stored" && !photo.attempts))).toEqual([]);
  });
  return { context, hooks, outbox, local, queue, photoService, offlineStoreFor, draftService, inspectionService, actions, listLocal, photos, states, settled, close: () => session.closeSessionStorage() };
}

const DISK = `torres-vistoria-offline:${USER}`;
const onDisk = () => (idb.dump(DISK)?.pending_photo_uploads ?? []) as Array<{ id: string; blob: File; category: string; state: string; attempts: number; lastError: string | null }>;
const shot = (name = "IMG_1.jpg", content = name) => new File([content], name, { type: "image/jpeg" });
const never = () => new Promise<never>(() => undefined);

describe("captura: o disco vem antes de tudo", () => {
  it("1. recarregar durante o upload mantém a foto, com o original, e o envio conclui depois sem duplicar", async () => {
    server.fail("upload", "hang");
    const page = await openPage();
    expect(await page.actions().capture({ file: shot(), category: "FRENTE" })).toBe(true);
    await vi.waitFor(() => expect(server.calls).toEqual(["upload"]));
    expect(await page.states()).toEqual(["sending"]);

    const reloaded = await openPage();
    // Nenhum envio está em andamento NESTA página: a tela não diz que está enviando.
    expect(await reloaded.states()).toEqual(["stored"]);
    expect(await onDisk()[0]!.blob.text()).toBe("IMG_1.jpg");
    const [photo] = await reloaded.photos();
    expect(await reloaded.actions().retry(photo!)).toBe(true);
    await vi.waitFor(async () => expect(await reloaded.states()).toEqual(["servidor"]));
    expect(server.rows()).toHaveLength(1);
  });

  it("nada vai para a rede, nem para a compressão, antes de o disco confirmar", async () => {
    const page = await openPage();
    const prepare = vi.fn(mocks.prepare);
    mocks.prepare = prepare;
    idb.hang();
    const capturing = page.actions().capture({ file: shot(), category: "FRENTE" });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(prepare).not.toHaveBeenCalled();
    expect(server.calls).toEqual([]);
    idb.resume();
    expect(await capturing).toBe(true);
    await vi.waitFor(() => expect(server.rows()).toHaveLength(1));
  });

  it.each([true, false])("2. sem internet (navigator.onLine=%s): a foto fica no aparelho e sai quando a rede volta", async (onLine) => {
    vi.stubGlobal("navigator", { onLine, userAgent: "teste" });
    server.offline(true);
    const page = await openPage();
    expect(await page.actions().capture({ file: shot(), category: "FRENTE" })).toBe(true);
    await vi.waitFor(async () => expect(await page.states()).toEqual(["failed"]));

    const reopened = await openPage();
    expect(await reopened.states()).toEqual(["failed"]);
    server.offline(false);
    expect(await reopened.queue.flushPendingPhotos(reopened.context, { force: true })).toEqual({ synced: 1, failed: 0 });
    expect(await reopened.states()).toEqual(["servidor"]);
  });

  it("disco recusou: não é dada como salva, não é enviada, e pode ser salva de novo", async () => {
    const page = await openPage();
    idb.fail(true);
    expect(await page.actions().capture({ file: shot(), category: "FRENTE" })).toBe(false);
    expect(await page.states()).toEqual(["unprotected"]);
    expect(server.calls).toEqual([]);
    expect(await page.queue.flushPendingPhotos(page.context, { force: true }).catch(() => "recusado")).toBe("recusado");
    expect(server.calls).toEqual([]);

    idb.fail(false);
    const [photo] = await page.photos();
    expect(await page.actions().retry(photo!)).toBe(true);
    await vi.waitFor(async () => expect(await page.states()).toEqual(["servidor"]));
  });

  it("disco ilegível: a foto não protegida continua visível e a leitura é declarada incompleta", async () => {
    const page = await openPage();
    idb.unavailable(true);
    expect(await page.actions().capture({ file: shot(), category: "FRENTE" })).toBe(false);
    expect(await page.listLocal()).toMatchObject({ disk: "failed", inMemory: 1, photos: [{ state: "unprotected" }] });
  });

  it("arquivo vazio da câmera não é dado como salvo", async () => {
    const page = await openPage();
    expect(await page.actions().capture({ file: new File([], "x.jpg", { type: "image/jpeg" }), category: "FRENTE" })).toBe(false);
    expect(onDisk()).toEqual([]);
  });
});

describe("falha no envio nunca descarta a foto", () => {
  it.each([
    ["3. conexão interrompida no arquivo", "upload", "network"],
    ["3. conexão interrompida no registro", "insert", "network"],
    ["4. erro HTTP 500 no arquivo", "upload", "http500"],
    ["4. erro HTTP 500 no registro", "insert", "http500"],
    ["5. sessão recusada pelo servidor", "insert", "auth"],
  ] as const)("%s", async (_name, step, fault) => {
    server.fail(step, fault);
    const page = await openPage();
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await vi.waitFor(async () => expect(await page.states()).toEqual(["failed"]));
    expect(onDisk()[0]).toMatchObject({ state: "failed", attempts: 1, lastError: expect.any(String) });
    expect(await onDisk()[0]!.blob.text()).toBe("IMG_1.jpg");

    const reopened = await openPage();
    expect(await reopened.queue.flushPendingPhotos(reopened.context, { force: true })).toEqual({ synced: 1, failed: 0 });
    expect(server.rows()).toHaveLength(1);
    expect(server.objects.size).toBe(2);
  });

  it("4. timeout: a foto fica, e um envio travado não segura os outros", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    server.fail("upload", "hang");
    server.fail("upload", "hang");
    const page = await openPage();
    const { capture } = page.actions();
    const captures = Promise.all(["FRENTE", "TRASEIRA", "EXT_LATERAL_ESQ"].map((category) => capture({ file: shot(category), category })));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await captures).toEqual([true, true, true]);
    await vi.advanceTimersByTimeAsync(121_000);
    vi.useRealTimers();
    await vi.waitFor(async () => expect((await page.states()).sort()).toEqual(["failed", "failed", "servidor"]));
  });

  it("5. sem sessão no cliente: a foto fica no aparelho", async () => {
    const page = await openPage();
    signedIn = false;
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    expect(onDisk()).toHaveLength(1);
    expect(server.calls).toEqual([]);
  });

  it("falha de compressão não apaga nem altera o original", async () => {
    mocks.prepare = async () => {
      throw new Error("Formato HEIC não pôde ser convertido.");
    };
    const page = await openPage();
    await page.actions().capture({ file: shot("IMG.heic"), category: "FRENTE" });
    await vi.waitFor(async () => expect(await page.states()).toEqual(["failed"]));
    expect(await onDisk()[0]!.blob.text()).toBe("IMG.heic");
  });

  it("6. várias fotos seguidas: a primeira falha e nenhuma se perde", async () => {
    server.fail("upload", "http500");
    const page = await openPage();
    const { capture } = page.actions();
    await Promise.all(["FRENTE", "TRASEIRA", "EXT_LATERAL_ESQ"].map((category) => capture({ file: shot(category), category })));
    await vi.waitFor(async () => expect((await page.states()).sort()).toEqual(["failed", "servidor", "servidor"]));
    expect((await page.photos()).map(({ category }) => category).sort()).toEqual(["EXT_LATERAL_ESQ", "FRENTE", "TRASEIRA"]);
  });

  it("repetição automática espera cada vez mais, até um teto", async () => {
    const { outbox, ...page } = await openPage();
    expect([1, 2, 3, 20].map(outbox.retryDelayMs)).toEqual([30_000, 60_000, 120_000, 900_000]);
    server.fail("upload", "network");
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    const backend = page.queue.photoBackendFor(page.context);
    const later = (ms: number) => ({ now: new Date(Date.now() + ms) });
    expect(await outbox.flushPhotos(page.context, backend, later(1_000))).toEqual({ synced: 0, failed: 0 });
    expect(await outbox.flushPhotos(page.context, backend, later(31_000))).toEqual({ synced: 1, failed: 0 });
  });
});

describe("rascunho: aparelho e servidor numa lista só", () => {
  it("7. fechar e reabrir mostra as enviadas e as pendentes, sem repetir, com categoria e metadados", async () => {
    const page = await openPage();
    const { capture } = page.actions();
    await capture({ file: shot("a"), category: "FRENTE" });
    await page.settled();
    server.offline(true);
    const metadata = { damageLocation: "PORTA_DIANTEIRA", damageCategory: "RISCO", damageSeverity: "LEVE", displayName: "Avaria 1" };
    await capture({ file: shot("b"), category: "AVARIA_REGISTRO", latitude: -23.5, longitude: -46.6, gpsAccuracy: 8, metadata });
    await page.settled();
    server.offline(false);

    const reopened = await openPage();
    const list = await reopened.photos();
    expect(list.map((photo) => [photo.category, photo.local?.state ?? "servidor"])).toEqual([["FRENTE", "servidor"], ["AVARIA_REGISTRO", "failed"]]);
    expect(list[1]).toMatchObject({ damage_location: "PORTA_DIANTEIRA", damage_category: "RISCO", damage_severity: "LEVE", display_name: "Avaria 1", latitude: -23.5, longitude: -46.6, gps_accuracy: 8 });

    const capturedAt = list[1]!.captured_at;
    await reopened.queue.flushPendingPhotos(reopened.context, { force: true });
    expect(server.rows()[1]).toMatchObject({
      tenant_id: TENANT, inspection_id: INSPECTION, uploaded_by: USER, category: "AVARIA_REGISTRO",
      damage_location: "PORTA_DIANTEIRA", damage_severity: "LEVE", latitude: -23.5, gps_accuracy: 8, captured_at: capturedAt,
    });
    expect(await reopened.states()).toEqual(["servidor", "servidor"]);
  });

  it("sem servidor, as já confirmadas aparecem pela cópia do aparelho", async () => {
    const page = await openPage();
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    server.offline(true);
    expect(await (await openPage()).states()).toEqual(["confirmed"]);
  });

  it("8. alternar entre etapas (ou vistorias) mantém cada foto na sua", async () => {
    server.offline(true);
    const page = await openPage();
    await page.actions(INSPECTION).capture({ file: shot("a"), category: "FRENTE" });
    await page.actions(OTHER_INSPECTION).capture({ file: shot("b"), category: "TRASEIRA" });
    await page.settled();
    expect((await page.photos(INSPECTION)).map(({ category }) => category)).toEqual(["FRENTE"]);
    expect((await page.photos(OTHER_INSPECTION)).map(({ category }) => category)).toEqual(["TRASEIRA"]);
    expect(await page.states(INSPECTION)).toEqual(["failed"]);
  });

  it("nenhuma foto de outra conta ou empresa aparece nem é enviada", async () => {
    server.offline(true);
    const page = await openPage();
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    server.offline(false);

    // Mesma conta, outra empresa ativa.
    mocks.user = { tenantId: OTHER_TENANT, userId: USER };
    expect((await page.listLocal()).photos).toEqual([]);
    page.close();
    // Outra conta no mesmo aparelho, na mesma vistoria.
    account = OTHER_USER;
    mocks.user = { tenantId: TENANT, userId: OTHER_USER };
    const other = await openPage();
    expect((await other.listLocal()).photos).toEqual([]);
    expect(await other.queue.flushPendingPhotos(other.context, { force: true })).toEqual({ synced: 0, failed: 0 });
    expect(server.rows()).toEqual([]);
    expect(onDisk()).toHaveLength(1);
  });

  it("confirmação durante uma consulta em andamento não some da tela", async () => {
    const page = await openPage();
    const qc = new QueryClient();
    const key = ["photos", INSPECTION];
    qc.setQueryData(key, [{ id: "antiga" }]);
    const stale = qc.fetchQuery({ queryKey: key, queryFn: () => new Promise((resolve) => setTimeout(() => resolve([{ id: "antiga" }]), 30)) }).catch(() => undefined);
    await page.hooks.applyPhotoChange(qc, { inspectionId: INSPECTION, confirmed: { id: "nova" } });
    await stale;
    expect(qc.getQueryData(key)).toEqual([{ id: "antiga" }, { id: "nova" }]);
    qc.clear();
  });
});

describe("remoção", () => {
  it("9. remove só a foto escolhida; a que nunca saiu do aparelho não toca no servidor", async () => {
    const page = await openPage();
    mocks.prepare = never;
    const { capture, remove } = page.actions();
    // As duas primeiras ocupam o envio; a terceira espera a vez.
    for (const category of ["FRENTE", "TRASEIRA", "EXT_LATERAL_ESQ"]) await capture({ file: shot(category), category });
    await vi.waitFor(async () => expect(await page.states()).toEqual(["sending", "sending", "stored"]));
    await remove((await page.photos())[2]!);
    expect(onDisk().map(({ category }) => category)).toEqual(["FRENTE", "TRASEIRA"]);
    expect(server.calls).toEqual([]);
  });

  it("9. foto cujo envio falhou depois de chegar: sai do aparelho e do servidor, só ela", async () => {
    const page = await openPage();
    const { capture, remove } = page.actions();
    await capture({ file: shot("a"), category: "FRENTE" });
    await page.settled();
    server.fail("insert", "lost");
    await capture({ file: shot("b"), category: "TRASEIRA" });
    await page.settled();
    expect(server.rows()).toHaveLength(2);
    // O registro chegou: a lista do servidor já a mostra. Remover pela visão antiga da tela.
    const [stored] = (await page.listLocal()).photos.filter(({ photo }) => photo.category === "TRASEIRA");
    await remove(page.local.toInspectionPhoto(stored!, null));
    expect(server.rows().map((row) => row.category)).toEqual(["FRENTE"]);
    expect(onDisk().map(({ category }) => category)).toEqual(["FRENTE"]);
  });

  it("9. sem rede: some da tela já, e do servidor quando a rede volta", async () => {
    server.fail("insert", "lost");
    const page = await openPage();
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    server.offline(true);
    const [{ photo }] = (await page.listLocal()).photos as [{ photo: { id: string; inspectionId: string } }];
    await page.outbox.removeLocalPhoto(page.context, photo, page.queue.photoBackendFor(page.context));
    expect((await page.listLocal()).photos).toEqual([]);
    expect(server.rows()).toHaveLength(1);

    server.offline(false);
    const reopened = await openPage();
    await reopened.queue.flushPendingPhotos(reopened.context, { force: true });
    expect(server.rows()).toEqual([]);
    expect(onDisk()).toEqual([]);
  });

  it("9. removida durante o envio: não reaparece ao terminar", async () => {
    let release!: () => void;
    mocks.prepare = (file) => new Promise((resolve) => (release = () => resolve(file)));
    const page = await openPage();
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await vi.waitFor(async () => expect(await page.states()).toEqual(["sending"]));
    await page.actions().remove((await page.photos())[0]!);
    expect(await page.photos()).toEqual([]);
    release();
    await vi.waitFor(() => expect(onDisk()).toEqual([]));
    expect(server.rows()).toEqual([]);
    expect(await page.photos()).toEqual([]);
  });
});

describe("resposta perdida", () => {
  it.each(["upload", "insert"] as const)("10. o servidor recebeu (%s), a resposta não chegou: repetir não duplica nem apaga o arquivo", async (step) => {
    server.fail(step, "lost");
    const page = await openPage();
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    // Registro gravado: a consulta pelo UUID o reconhece na hora. Só o arquivo: falta completar.
    expect(onDisk()[0]).toMatchObject({ state: step === "insert" ? "confirmed" : "failed" });
    // O registro que ficou no servidor tem os arquivos: nada foi desfeito às cegas.
    for (const row of server.rows()) expect(server.objects.has(row.storage_path as string)).toBe(true);
    expect(await page.photos()).toHaveLength(1);

    await page.queue.flushPendingPhotos(page.context, { force: true });
    expect(server.rows()).toHaveLength(1);
    expect(server.objects.size).toBe(2);
    expect(onDisk()[0]).toMatchObject({ state: "confirmed" });
    expect(await page.states()).toEqual(["servidor"]);
  });

  it("registro com o mesmo UUID em outra vistoria não vale como confirmação", async () => {
    server.fail("upload", "network");
    const page = await openPage();
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    await server.db.from("inspection_photos").insert({ id: onDisk()[0]!.id, tenant_id: TENANT, inspection_id: OTHER_INSPECTION, storage_path: "x" }).select().single();
    expect(await page.queue.flushPendingPhotos(page.context, { force: true })).toEqual({ synced: 0, failed: 1 });
    expect(onDisk()[0]).toMatchObject({ state: "failed" });
  });
});

describe("limpeza", () => {
  it("o original só sai depois de confirmado E do prazo; pendente nunca sai", async () => {
    const page = await openPage();
    const { capture } = page.actions();
    await capture({ file: shot("a"), category: "FRENTE" });
    await page.settled();
    server.offline(true);
    await capture({ file: shot("b"), category: "TRASEIRA" });
    await page.settled();
    const store = page.offlineStoreFor(page.context);
    const retention = page.outbox.CONFIRMED_RETENTION_MS;
    await store.purgeConfirmedPhotos(new Date(Date.now() - retention));
    expect(onDisk()).toHaveLength(2);
    await store.purgeConfirmedPhotos(new Date(Date.now() + 365 * retention));
    expect(onDisk().map(({ category }) => category)).toEqual(["TRASEIRA"]);
  });

  it("cópia já confirmada não conta como trabalho por enviar", async () => {
    const page = await openPage();
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    const store = page.offlineStoreFor(page.context);
    expect(onDisk()).toHaveLength(1);
    expect(await store.countPending()).toBe(0);
    expect((await store.summary()).photos).toBe(0);
  });

  it("disco ilegível: a limpeza não assume que não há pendentes", async () => {
    const page = await openPage();
    server.expire(INSPECTION);
    idb.unavailable(true);
    expect(await page.draftService.cleanupExpiredDrafts()).toBe(0);
    expect(server.calls).toEqual([]);
  });

  it("excluir vistoria ou rascunho com foto pendente é recusado, com o motivo", async () => {
    server.fail("upload", "network");
    const page = await openPage();
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    await expect(page.draftService.deleteDraft(INSPECTION)).rejects.toThrow("1 foto ainda não enviada");
    await expect(page.inspectionService.softDelete(INSPECTION)).rejects.toThrow("1 foto ainda não enviada");
    expect(server.calls.filter((call) => call !== "list")).toEqual(["upload"]);
    expect(onDisk()).toHaveLength(1);
  });
});

describe("o que a tela afirma", () => {
  it("estados, contagem de concluídas, aviso do rascunho e bloqueio do laudo", async () => {
    const page = await openPage();
    server.fail("upload", "network");
    await page.actions().capture({ file: shot(), category: "FRENTE" });
    await page.settled();
    const [photo] = await page.photos();
    const { PhotoSyncBadge } = await import("@/modules/torres-vistoria/components/photos/photo-sync-badge");
    const { PhotoDamageGallery } = await import("@/modules/torres-vistoria/components/photos/photo-damage-gallery");
    const { computePhotoCaptureStats } = await import("@/modules/torres-vistoria/domain/photos/photo-capture-stats");
    const { DEFAULT_PHOTO_CAPTURE_CONTEXT } = await import("@/modules/torres-vistoria/domain/photos/photo-capture-visibility");

    const badge = (state: "stored" | "sending" | "confirmed" | "failed" | "unprotected") =>
      renderToStaticMarkup(createElement(PhotoSyncBadge, { photo: { ...photo!, local: { ...photo!.local!, state } } }));
    expect(badge("stored")).toContain("Salva no aparelho");
    expect(badge("sending")).toContain("Enviando");
    expect(badge("confirmed")).toContain("Enviada e confirmada");
    expect(badge("failed")).toContain("Falha no envio — aguardando nova tentativa");
    expect(badge("unprotected")).toContain("Falha na gravação local — ação necessária");

    const fromServer = { ...photo!, local: undefined };
    expect(renderToStaticMarkup(createElement(PhotoSyncBadge, { photo: fromServer, showConfirmed: true }))).toContain("Enviada e confirmada");
    expect(renderToStaticMarkup(createElement(PhotoSyncBadge, { photo: fromServer }))).toBe("");

    // Selo verde de concluída só para a do servidor.
    const gallery = (item: typeof photo) => renderToStaticMarkup(createElement(PhotoDamageGallery, { photos: [item!], onAdd: () => undefined, onView: () => undefined }));
    expect(gallery(photo)).not.toContain("bg-success");
    expect(gallery({ ...photo!, id: "x", local: undefined })).toContain("bg-success");
    expect(computePhotoCaptureStats([photo!], DEFAULT_PHOTO_CAPTURE_CONTEXT)).toMatchObject({ totalPhotos: 0, completedSlots: 0 });

    const { summarizePhotoSync, describePhotoSync, photoEmissionBlocker } = page.local;
    const summary = summarizePhotoSync([photo!]);
    expect(summary).toEqual({ saving: 0, unprotected: 0, unsent: 1, failed: 1 });
    expect(describePhotoSync(summary, { disk: "ok", inMemory: 0 })?.text).toContain("1 foto salva só neste aparelho");
    expect(photoEmissionBlocker(summary, { disk: "ok", inMemory: 0 })).toContain("1 foto ainda não foi enviada");
    const none = summarizePhotoSync([{ ...photo!, local: undefined }]);
    expect(describePhotoSync(none, { disk: "ok", inMemory: 0 })).toBeNull();
    expect(photoEmissionBlocker(none, { disk: "ok", inMemory: 0 })).toBeNull();
    expect(describePhotoSync(none, { disk: "failed", inMemory: 0 })?.urgent).toBe(true);
    expect(photoEmissionBlocker(none, { disk: "failed", inMemory: 0 })).not.toBeNull();
    expect(describePhotoSync({ saving: 0, unprotected: 2, unsent: 0, failed: 0 }, { disk: "ok", inMemory: 0 })?.text).toContain("2 fotos NÃO foram salvas");
  });

  it("num espaço com várias, mostra primeiro a que pede atenção", async () => {
    const { local } = await openPage();
    const of = (id: string, state?: "stored" | "failed" | "unprotected") => ({ id, ...(state ? { local: { entryId: id, state, lastError: null } } : {}) }) as never;
    expect(local.pickSlotPhoto([of("1", "failed"), of("2", "stored"), of("3")])).toMatchObject({ id: "1" });
    expect(local.pickSlotPhoto([of("1"), of("2")])).toMatchObject({ id: "2" });
    expect(local.pickSlotPhoto([])).toBeUndefined();
  });

  it("salvar o formulário não deixa o cabeçalho dizer 'Sincronizado' com foto por enviar", async () => {
    const { useSyncStore } = await import("@/modules/torres-vistoria/draft/stores/sync-store");
    useSyncStore.setState({ status: "saving", pendingCount: 0, unsentPhotos: 2 });
    useSyncStore.getState().markSynced();
    expect(useSyncStore.getState()).toMatchObject({ status: "pending", pendingCount: 2 });
    useSyncStore.getState().setUnsentPhotos(0);
    useSyncStore.getState().markSynced();
    expect(useSyncStore.getState().status).toBe("synced");
  });
});

describe("independência de provedor", () => {
  it("a caixa de saída guarda e envia com qualquer backend, no espaço Torres", async () => {
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    try {
      vi.resetModules();
      const { openTorresStorage, currentStorageContext } = await import("@/shared/lib/session-storage");
      const outbox = await import("@/modules/torres-vistoria/draft/lib/photo-outbox");
      openTorresStorage({ accountId: USER, tenantId: TENANT, sessionId: "t1" });
      const context = currentStorageContext();
      const { id, saved } = await outbox.capturePhoto(context, { file: shot(), category: "FRENTE", inspectionId: INSPECTION, tenantId: TENANT, uploadedBy: USER });
      expect(saved).toBe(true);
      expect(idb.dump(`torres-api:torres-vistoria-offline:${TENANT}:${USER}`)!.pending_photo_uploads).toHaveLength(1);
      const send = vi.fn(async () => ({ id }));
      expect(await outbox.flushPhotos(context, { send, reconcile: async () => null, discard: async () => undefined }, { force: true })).toEqual({ synced: 1, failed: 0 });
      expect(send).toHaveBeenCalledWith(expect.objectContaining({ photoId: id, accountId: USER, tenantId: TENANT }), expect.any(AbortSignal));
      expect(server.calls).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
