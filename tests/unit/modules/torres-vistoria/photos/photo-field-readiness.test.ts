import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../../../../helpers/fake-browser-storage";
import { fakePhotoServer } from "../../../../helpers/fake-photo-server";

/**
 * Defeitos N1 (gravação lenta), N2 (descarte do rascunho) e N7 (arquivo não comprovado).
 *
 * Em N1 a tela é a página REAL de fotos, desenhada a partir do estado que o código real publicou
 * em cada instante. Leitura e gravação disputam o mesmo disco falso, parado por mais de 14 s:
 * nenhum estado é informado à mão.
 */

const USER = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const INSPECTION = "33333333-3333-4333-8333-333333333333";
const OTHER_INSPECTION = "44444444-4444-4444-8444-444444444444";

const mocks = vi.hoisted(() => ({ db: {} as Record<string, unknown>, prepare: null as unknown as (file: File) => Promise<File> }));
vi.mock("@/infra/supabase/client", () => ({ db: new Proxy({}, { get: (_target, key: string) => mocks.db[key] }) }));
vi.mock("@/core/auth/user-context", () => ({ useUser: () => ({ tenantId: TENANT, userId: USER }) }));
vi.mock("@/shared/lib/compress-image", () => ({
  preparePhotoForUpload: (file: File) => mocks.prepare(file),
  prepareUploadAssets: async (file: File) => ({ thumbnail: file, metadata: { width: 1, height: 1, resolution: "1x1", contentHash: null } }),
}));

let idb: ReturnType<typeof fakeIndexedDb>;
let server: ReturnType<typeof fakePhotoServer>;
const webp = (content: string) => new File([content], "foto.webp", { type: "image/webp" });

// A primeira carga transforma todos os módulos da tela: com a máquina ocupada, passa do limite de um teste.
beforeAll(async () => {
  await import("@/modules/torres-vistoria/pages/inspection-photos-page");
}, 60_000);

beforeEach(() => {
  idb = fakeIndexedDb();
  const token = `h.${Buffer.from(JSON.stringify({ sub: USER, session_id: "s" })).toString("base64url")}.s`;
  server = fakePhotoServer(() => ({ access_token: token, expires_at: Date.now() }));
  mocks.db = server.db;
  mocks.prepare = async () => webp("webp comprimido");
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
  const [session, outbox, local, queue, { photoService }, { draftService }, hooks, { InspectionProvider }, { InspectionPhotosPage }, { DraftAutoSaveBanner }] = await Promise.all([
    import("@/shared/lib/session-storage"),
    import("@/modules/torres-vistoria/draft/lib/photo-outbox"),
    import("@/modules/torres-vistoria/draft/lib/local-photos"),
    import("@/modules/torres-vistoria/draft/lib/sync-queue"),
    import("@/modules/torres-vistoria/services/photo-service"),
    import("@/modules/torres-vistoria/draft/services/draft-service"),
    import("@/modules/torres-vistoria/hooks/use-photos"),
    import("@/modules/torres-vistoria/context/inspection-context"),
    import("@/modules/torres-vistoria/pages/inspection-photos-page"),
    import("@/modules/torres-vistoria/draft/components/draft-auto-save-banner"),
  ]);
  session.openSessionStorage({ accountId: USER, sessionId: "s", confirm: () => true });
  const context = session.currentStorageContext();
  const capture = (category: string, inspectionId = INSPECTION, content = category) =>
    outbox.capturePhoto(context, { file: new File([content], "IMG.jpg", { type: "image/jpeg" }), category, inspectionId, tenantId: TENANT, uploadedBy: USER });
  const send = (id: string) => queue.sendStoredPhoto(context, id);
  const list = async (inspectionId = INSPECTION) => (await outbox.listLocalPhotos(context, { inspectionId, tenantId: TENANT, userId: USER })).photos;
  const flush = () => queue.flushPendingPhotos(context, { force: true });

  /** A tela de fotos aberta: mesma consulta e mesmo tratamento de mudanças que o aplicativo usa. */
  function openScreen() {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(["photos", INSPECTION], []);
    const observer = new QueryObserver(qc, {
      queryKey: ["photos", INSPECTION, "local"],
      queryFn: () => outbox.listLocalPhotos(context, { inspectionId: INSPECTION, tenantId: TENANT, userId: USER }),
      networkMode: "always",
      structuralSharing: false,
    });
    const stops = [observer.subscribe(() => undefined), outbox.onPhotoChange((change) => void hooks.applyPhotoChange(qc, change))];
    const render = () =>
      renderToStaticMarkup(
        createElement(QueryClientProvider, { client: qc },
          createElement(MemoryRouter, null,
            createElement(InspectionProvider, { inspectionId: INSPECTION, children: [createElement(DraftAutoSaveBanner, { key: "b" }), createElement(InspectionPhotosPage, { key: "p" })] }))),
      );
    return { render, close: () => (stops.forEach((stop) => stop()), qc.clear()) };
  }
  return { context, outbox, local, queue, photoService, draftService, capture, send, list, flush, openScreen };
}

const onDisk = () => (idb.dump(`torres-vistoria-offline:${USER}`)?.pending_photo_uploads ?? []) as Array<{ id: string; blob: File; state: string }>;
const RELOAD = /recarregue/i;

describe("N1 — gravação lenta", () => {
  /** O disco para DEPOIS de a tela carregar; a captura e as leituras seguintes ficam presas nele. */
  async function slowDisk() {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const page = await openPage();
    const { PHOTO_CAPTURE_SECTIONS } = await import("@/modules/torres-vistoria/domain/photos/photo-catalog");
    const screen = page.openScreen();
    await vi.advanceTimersByTimeAsync(50);
    expect(screen.render()).toContain("Documento do veículo");
    idb.hang();
    /** Na primeira categoria: é a seção que a tela já mostra aberta. */
    const capture = () => page.capture(PHOTO_CAPTURE_SECTIONS[0]!.categories[0]!.key, INSPECTION, "bytes originais");
    const resume = async () => {
      idb.resume();
      await vi.advanceTimersByTimeAsync(100);
    };
    return { page, screen, capture, resume };
  }

  it("15 s de disco parado: a foto aparece na hora, como 'gravando', e nunca se orienta a recarregar", async () => {
    const { page, screen, capture, resume } = await slowDisk();
    let settled = false;
    const capturing = capture().finally(() => (settled = true));

    let elapsed = 0;
    for (const second of [0, 3, 9, 11, 13, 15]) {
      await vi.advanceTimersByTimeAsync((second - elapsed) * 1_000 + (second === 0 ? 10 : 0));
      elapsed = second;
      const html = screen.render();
      expect(settled, `${second} s`).toBe(false);
      expect(html, `${second} s`).toContain("Gravando no aparelho…");
      expect(html, `${second} s`).toContain("ainda sendo gravada no aparelho. Não feche esta página");
      expect(html, `${second} s`).not.toMatch(RELOAD);
      expect(html, `${second} s`).not.toMatch(/Não foi possível ler|NÃO foi salva|Falha no envio|Salva no aparelho/);
      // Passados 10 s de espera, a leitura é declarada lenta, não falha.
      if (second >= 11) expect(html).toContain("O aparelho está ocupado gravando");
      expect(page.outbox.countPhotosInMemory(page.context)).toBe(1);
      expect(server.calls).toEqual([]);
    }

    await resume();
    const { id, saved } = await capturing;
    expect(saved).toBe(true);
    expect(onDisk()).toMatchObject([{ id, state: "stored" }]);
    expect(await onDisk()[0]!.blob.text()).toBe("bytes originais");
    expect(page.outbox.countPhotosInMemory(page.context)).toBe(0);
    const html = screen.render();
    expect(html).toContain("Salva no aparelho");
    expect(html).not.toMatch(/Gravando no aparelho|O aparelho está ocupado|ecarregue/);
    screen.close();
  });

  it("a cópia da memória só é dispensada com a gravação confirmada, e a foto não some da tela entre uma e outra", async () => {
    const { page, screen, capture, resume } = await slowDisk();
    const seen: Array<{ memory: number; disk: number; onScreen: boolean }> = [];
    page.outbox.onPhotoChange(() =>
      seen.push({ memory: page.outbox.countPhotosInMemory(page.context), disk: onDisk().length, onScreen: /Gravando no aparelho|Salva no aparelho/.test(screen.render()) }),
    );
    const capturing = capture();
    await vi.advanceTimersByTimeAsync(14_500);
    await resume();
    await capturing;
    expect(seen.length).toBeGreaterThanOrEqual(2);
    for (const moment of seen) {
      expect(moment.memory + moment.disk).toBeGreaterThan(0);
      expect(moment.onScreen).toBe(true);
    }
    screen.close();
  });

  it("falha real depois de 15 s: mensagem correta, sem dizer que foi salva, e o arquivo continua acessível", async () => {
    const { page, screen, capture, resume } = await slowDisk();
    const capturing = capture();
    await vi.advanceTimersByTimeAsync(15_000);
    idb.fail(true);
    await resume();
    expect((await capturing).saved).toBe(false);
    const html = screen.render();
    expect(html).toContain("Falha na gravação local — ação necessária");
    expect(html).toContain("1 foto NÃO foi salva no aparelho");
    expect(html).not.toMatch(/Salva no aparelho|Gravando no aparelho/);
    expect(html).not.toMatch(RELOAD);
    vi.useRealTimers();
    const [refused] = await page.list();
    expect(await page.local.originalPhotoFile(refused!.photo).text()).toBe("bytes originais");
    screen.close();
  });

  it("leitura lenta sem gravação avisa que é espera, e se resolve sozinha quando o disco responde", async () => {
    const { page, screen, capture, resume } = await slowDisk();
    const capturing = capture();
    await resume();
    await capturing;
    idb.hang();
    const reports: unknown[] = [];
    page.outbox.onPhotoChange((change) => reports.push(change));
    const reading = page.outbox.listLocalPhotos(page.context, { tenantId: TENANT, userId: USER });
    await vi.advanceTimersByTimeAsync(10_100);
    const report = await reading;
    expect(report).toEqual({ photos: [], disk: "waiting", inMemory: 0 });
    expect(page.local.describeDiskReading(report)).not.toMatch(RELOAD);
    expect(reports).toEqual([]);
    await resume();
    expect(reports).toContainEqual({});
    vi.useRealTimers();
    expect(await page.list()).toHaveLength(1);
    screen.close();
  });

  it("só orienta a recarregar quando a leitura falhou e nada se perderia com isso", async () => {
    const { local } = await openPage();
    const texts = (["ok", "waiting", "failed"] as const).flatMap((disk) => [0, 1].map((inMemory) => ({ disk, inMemory, text: local.describeDiskReading({ disk, inMemory }) })));
    expect(texts.filter(({ text }) => RELOAD.test(text ?? ""))).toMatchObject([{ disk: "failed", inMemory: 0 }]);
    // Laudo: sem saber o que há no aparelho, não emite.
    const nothing = { saving: 0, unprotected: 0, unsent: 0, failed: 0 };
    expect(local.photoEmissionBlocker(nothing, { disk: "waiting", inMemory: 0 })).not.toBeNull();
    expect(local.photoEmissionBlocker(nothing, { disk: "ok", inMemory: 0 })).toBeNull();
  });
});

describe("N2 — excluir rascunho só com a quantidade real confirmada", () => {
  async function withPhotos({ sent, pending }: { sent: number; pending: number }) {
    const page = await openPage();
    for (let index = 0; index < sent; index += 1) expect(await page.send((await page.capture("FRENTE", INSPECTION, `enviada ${index}`)).id)).toBe("confirmed");
    for (let index = 0; index < pending; index += 1) {
      server.fail("upload", "network");
      expect(await page.send((await page.capture("TRASEIRA", INSPECTION, `pendente ${index}`)).id)).toBe("failed");
    }
    // De outra vistoria: não pode entrar na conta nem ser atingida.
    expect(await page.send((await page.capture("FRENTE", OTHER_INSPECTION)).id)).toBe("confirmed");
    return page;
  }
  const filesOf = (inspectionId: string) => [...server.objects.keys()].filter((path) => path.includes(inspectionId)).length;
  const contents = async () => (await Promise.all(onDisk().map(({ blob }) => blob.text()))).sort();

  it.each([
    [{ sent: 2, pending: 0 }, true],
    [{ sent: 0, pending: 2 }, false],
    [{ sent: 3, pending: 1 }, false],
    [{ sent: 0, pending: 0 }, true],
  ])("%o: mostra a conta exata; consultar e cancelar não mudam nada", async (photos, canDelete) => {
    const page = await withPhotos(photos);
    const { describeDraftDeletion } = await import("@/modules/torres-vistoria/draft/lib/draft-deletion");
    const before = { files: [...server.objects.keys()], disk: await contents(), rows: server.rows().length };
    const found = await page.draftService.inspectDraftPhotos(INSPECTION);
    expect({ sent: found.sentIds.length, pending: found.pending }).toEqual(photos);
    const text = describeDraftDeletion(found);
    expect(text.canDelete).toBe(canDelete);
    if (photos.sent > 0) expect(`${text.title} ${text.description}`).toContain(`${photos.sent} fotos`);
    if (photos.pending > 0) expect(text.description).toContain(photos.pending === 1 ? "1 foto ainda não foi enviada" : `${photos.pending} fotos ainda não foram enviadas`);
    expect({ files: [...server.objects.keys()], disk: await contents(), rows: server.rows().length }).toEqual(before);
  });

  it("confirmar apaga exatamente as fotos mostradas; as da outra vistoria e as cópias do aparelho ficam íntegras", async () => {
    const page = await withPhotos({ sent: 2, pending: 0 });
    const disk = await contents();
    const { sentIds } = await page.draftService.inspectDraftPhotos(INSPECTION);
    expect(filesOf(INSPECTION)).toBe(sentIds.length * 2);
    await page.draftService.deleteDraft(INSPECTION, sentIds);
    expect(filesOf(INSPECTION)).toBe(0);
    expect(filesOf(OTHER_INSPECTION)).toBe(2);
    expect(server.calls).toContain(`delete:inspections:${INSPECTION}`);
    expect(await contents()).toEqual(disk);
  });

  it("com pendentes, nem confirmando: nada é apagado, no servidor ou no aparelho", async () => {
    const page = await withPhotos({ sent: 2, pending: 1 });
    const disk = await contents();
    const { sentIds } = await page.draftService.inspectDraftPhotos(INSPECTION);
    await expect(page.draftService.deleteDraft(INSPECTION, sentIds)).rejects.toThrow("1 foto ainda não enviada");
    expect(filesOf(INSPECTION)).toBe(4);
    expect(await contents()).toEqual(disk);
    expect(server.calls.filter((call) => call.startsWith("delete:"))).toEqual([]);
  });

  it("a conta mudou depois de mostrada (ou não foi confirmada): nada é apagado", async () => {
    const page = await withPhotos({ sent: 1, pending: 0 });
    const { sentIds } = await page.draftService.inspectDraftPhotos(INSPECTION);
    await page.send((await page.capture("CAPO")).id);
    await expect(page.draftService.deleteDraft(INSPECTION, sentIds)).rejects.toThrow("mudaram depois da sua confirmação");
    await expect(page.draftService.deleteDraft(INSPECTION)).rejects.toThrow("mudaram depois da sua confirmação");
    expect(filesOf(INSPECTION)).toBe(4);
    expect(server.calls.filter((call) => call.startsWith("delete:"))).toEqual([]);
  });

  it("sem conseguir contar, a exclusão nem é oferecida", async () => {
    const page = await withPhotos({ sent: 1, pending: 0 });
    server.offline(true);
    await expect(page.draftService.inspectDraftPhotos(INSPECTION)).rejects.toThrow();
    server.offline(false);
    idb.unavailable(true);
    await expect(page.draftService.inspectDraftPhotos(INSPECTION)).rejects.toThrow();
    expect(filesOf(INSPECTION)).toBe(2);
  });
});

describe("N7 — confirmação exige registro e arquivo comprovado", () => {
  /** O servidor gravou tudo, mas nem a resposta nem a conferência imediata chegaram. */
  async function unanswered() {
    const page = await openPage();
    const { id } = await page.capture("FRENTE", INSPECTION, "original bem maior que o comprimido");
    server.fail("insert", "lost");
    const from = server.db.storage.from;
    server.db.storage.from = () => ({ ...from(), list: async () => ({ data: null, error: { message: "Failed to fetch" } }) }) as never;
    expect(await page.send(id)).toBe("failed");
    server.db.storage.from = from;
    return { page, id, reconcile: () => page.outbox.reconcilePhotos(page.context, page.queue.photoBackendFor(page.context)) };
  }
  type Setup = Awaited<ReturnType<typeof unanswered>>;
  const answer = (list: () => Promise<unknown>) => {
    const from = server.db.storage.from;
    server.db.storage.from = () => ({ ...from(), list }) as never;
  };
  const patchRow = (id: string, values: Record<string, unknown>) => server.db.from("inspection_photos").update(values).eq("id", id);

  /** Continua pendente, com o original aqui, e fora do laudo. */
  async function expectUnproven({ page, id }: Setup) {
    expect(await page.list()).toMatchObject([{ state: "failed", photo: { id } }]);
    expect(await onDisk().find((row) => row.id === id)!.blob.text()).toBe("original bem maior que o comprimido");
    const rows = server.rows() as never[];
    const photos = await page.list();
    expect(page.local.provenPhotos(rows, photos)).toEqual([]);
    const summary = page.local.summarizePhotoSync(page.local.mergeInspectionPhotos(rows, photos));
    expect(page.local.photoEmissionBlocker(summary, { disk: "ok", inMemory: 0 })).toContain("1 foto ainda não foi enviada");
  }

  it("arquivo correto, com o tamanho registrado: confirma, sem reenviar", async () => {
    const setup = await unanswered();
    const uploads = server.calls.filter((call) => call === "upload").length;
    expect(server.rows()[0]!.file_size).toBe("webp comprimido".length);
    await setup.reconcile();
    expect(await setup.page.list()).toMatchObject([{ state: "confirmed" }]);
    expect(server.calls.filter((call) => call === "upload")).toHaveLength(uploads);
  });

  /** `repairs`: reenviar completa mesmo o que faltava, e aí o servidor comprova. */
  it.each<[string, (setup: Setup) => unknown, { repairs: boolean }?]>([
    ["tamanho ausente", () => server.describeFiles(() => ({ mimetype: "image/webp" }))],
    ["tamanho null", () => server.describeFiles(() => ({ size: null }))],
    ["tamanho zero", () => server.describeFiles(() => ({ size: 0 }))],
    ["tamanho como texto", () => server.describeFiles((size) => ({ size: String(size) }))],
    ["tamanho diferente do enviado", () => server.describeFiles((size) => ({ size: size - 1 }))],
    ["metadados nulos", () => server.describeFiles(() => null)],
    ["registro sem tamanho", ({ id }) => patchRow(id, { file_size: null })],
    ["registro e arquivo com tamanho zero", async ({ id }) => (await patchRow(id, { file_size: 0 }), server.describeFiles(() => ({ size: 0 })))],
    ["registro de outra vistoria", ({ id }) => patchRow(id, { inspection_id: OTHER_INSPECTION })],
    ["registro de outra empresa", ({ id }) => patchRow(id, { tenant_id: OTHER_TENANT })],
    ["caminho de outra vistoria", ({ id }) => patchRow(id, { storage_path: `${TENANT}/${OTHER_INSPECTION}/FRENTE/${id}-15.webp` })],
    ["arquivo não encontrado", () => server.objects.clear(), { repairs: true }],
    ["só um arquivo de nome parecido", ({ id }) => (server.objects.clear(), server.objects.set(`${TENANT}/${INSPECTION}/FRENTE/${id}-15.webp.webp`, webp("webp comprimido"))), { repairs: true }],
    ["erro na consulta do arquivo", () => answer(async () => ({ data: null, error: { message: "500" } }))],
    ["resposta incompleta (sem dados e sem erro)", () => answer(async () => ({ data: null, error: null }))],
    ["sem rede", () => server.offline(true)],
  ])("%s: continua pendente, com a cópia local e o laudo bloqueado", async (_name, spoil, { repairs } = { repairs: false }) => {
    const setup = await unanswered();
    await spoil(setup);
    await setup.reconcile();
    await expectUnproven(setup);
    // Repetir o envio inteiro também não a confirma enquanto o servidor não comprovar.
    expect(await setup.page.flush()).toEqual(repairs ? { synced: 1, failed: 0 } : { synced: 0, failed: 1 });
    if (!repairs) await expectUnproven(setup);
    expect(server.rows().filter(({ id }) => id === setup.id)).toHaveLength(1);
  });

  it("servidor volta a responder direito: a mesma foto é confirmada, sem duplicar", async () => {
    const setup = await unanswered();
    server.describeFiles(() => null);
    await setup.page.flush();
    await expectUnproven(setup);
    server.describeFiles((size) => ({ size }));
    expect(await setup.page.flush()).toEqual({ synced: 1, failed: 0 });
    expect(server.rows().map(({ id }) => id)).toEqual([setup.id]);
  });

  it("repetição que comprime diferente não reaproveita o arquivo anterior nem declara o tamanho errado", async () => {
    const page = await openPage();
    const { id } = await page.capture("FRENTE");
    server.fail("insert", "network");
    expect(await page.send(id)).toBe("failed");
    mocks.prepare = async () => webp("outra compressão, maior");
    expect(await page.flush()).toEqual({ synced: 1, failed: 0 });
    const [row] = server.rows();
    expect((server.objects.get(row!.storage_path as string) as File).size).toBe(row!.file_size);
    expect(await page.photoService.findUploaded({ photoId: id, tenantId: TENANT, inspectionId: INSPECTION })).toMatchObject({ id });
  });

  it("arquivo reaproveitado (409) sem comprovação não confirma o envio", async () => {
    const page = await openPage();
    const { id } = await page.capture("FRENTE");
    server.fail("insert", "network");
    expect(await page.send(id)).toBe("failed");
    server.describeFiles(() => null);
    expect(await page.flush()).toEqual({ synced: 0, failed: 1 });
    expect(await page.list()).toMatchObject([{ state: "failed", photo: { lastError: expect.stringContaining("não comprovou") } }]);
    expect(onDisk()).toHaveLength(1);
  });

  it("envio aceito sem corpo na resposta, ou compressão vazia, não confirma", async () => {
    const page = await openPage();
    const from = server.db.storage.from;
    server.db.storage.from = () => ({ ...from(), upload: async () => ({ data: null, error: null }) }) as never;
    expect(await page.send((await page.capture("FRENTE")).id)).toBe("failed");
    server.db.storage.from = from;
    mocks.prepare = async () => webp("");
    expect(await page.send((await page.capture("TRASEIRA")).id)).toBe("failed");
    expect(server.rows()).toEqual([]);
    expect(onDisk()).toHaveLength(2);
  });
});
