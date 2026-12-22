// @vitest-environment node
import type { FastifyInstance } from "fastify";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../helpers/fake-browser-storage";
import { createInspectionsServer } from "../helpers/torres-inspections-server";

/**
 * P1.6.7 — fotos da vistoria no modo Torres com o servidor REAL sobre dados e armazenamento em memória e o cliente
 * HTTP, a identidade e o React Query REAIS. Uma "aba" por teste. O envio usa o `fetch` (Node não tem
 * XMLHttpRequest); o caminho com progresso real é coberto no Chrome (torres-inspection-photos.browser.test.ts).
 */

const ORIGIN = "http://localhost:3000";
const PATH = "/api/v1/vistoria/inspections";
const cleanups: Array<() => unknown> = [];

vi.setConfig({ testTimeout: 20_000 });

beforeEach(() => {
  vi.stubGlobal("indexedDB", fakeIndexedDb());
  vi.stubGlobal("localStorage", fakeLocalStorage(new Map()));
  vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Navegador: cookies e rede, com bytes e cabeçalhos da resposta preservados. */
function browser(app: FastifyInstance) {
  const jar = new Map<string, string>();
  const requests: Array<{ method: string; url: string; body: string | null }> = [];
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
    if (url.startsWith(PATH)) requests.push({ method: String(init.method), url, body: typeof init.body === "string" ? init.body : null });
    const headers = new Headers();
    for (const [name, value] of Object.entries(response.headers)) if (name !== "set-cookie" && value !== undefined) headers.set(name, String(value));
    return new Response(response.statusCode === 204 ? null : new Uint8Array(response.rawPayload), { status: response.statusCode, headers });
  });
  return { requests };
}

async function setup() {
  const server = await createInspectionsServer(ORIGIN);
  cleanups.push(() => server.app.close());
  const net = browser(server.app);
  vi.resetModules();
  const [{ createTorresAuthRuntime }, { createTorresAuthBindings }, api, photos] = await Promise.all([
    import("@/app/torres/torres-auth-runtime"),
    import("@/app/torres/torres-auth-session"),
    import("@/infra/torres-api"),
    import("@/app/torres/torres-inspection-photos"),
  ]);
  const runtime = createTorresAuthRuntime();
  cleanups.push(() => runtime.dispose());
  const { actions } = createTorresAuthBindings(runtime, api.createTorresAuthApi());
  const vistoria = api.createTorresVistoriaApi();
  const identify = async () => {
    const state = runtime.controller.getState();
    if (state.status === "authenticated") await actions.getIdentity(state.session);
  };
  return {
    server,
    net,
    runtime,
    actions,
    identify,
    vistoria,
    photos,
    login: async (email: string) => {
      await actions.login({ email, password: "x" });
      await identify();
    },
    /** Como a tela consulta. */
    list: (id: string) => runtime.queryClient.fetchQuery(photos.photosQueryOptions(vistoria, id)),
    content: (id: string, photoId: string) => runtime.queryClient.fetchQuery(photos.photoContentQueryOptions(vistoria, id, photoId)),
  };
}

const webp = (shade = "#336699") => sharp({ create: { width: 40, height: 30, channels: 3, background: shade } }).webp().toBuffer();
const fileOf = (bytes: Buffer, type = "image/webp") => new Blob([new Uint8Array(bytes)], { type });

describe("fotos pelo cliente real", () => {
  it("envia, lista, lê o mesmo conteúdo e remove; nenhuma requisição leva empresa, conta ou chave do objeto", async () => {
    const tab = await setup();
    const me = tab.server.person("vistoriador@x.test", { X: "INSPECTOR" });
    const own = tab.server.add("X", me, {});
    await tab.login("vistoriador@x.test");

    const bytes = await webp();
    const progress = vi.fn();
    const photo = await tab.vistoria.uploadInspectionPhoto(own.id, { category: "EXT_FRENTE_COMPLETA", file: fileOf(bytes) }, { onProgress: progress });
    expect(photo).toMatchObject({ category: "EXT_FRENTE_COMPLETA", mimeType: "image/webp", sizeBytes: bytes.length });
    expect(progress).toHaveBeenLastCalledWith(1);
    expect(photo.sha256).toBe(await tab.photos.sha256Hex(fileOf(bytes)));

    expect((await tab.list(own.id)).photos).toEqual([photo]);
    const blob = await tab.content(own.id, photo.id);
    expect(blob.type).toBe("image/webp");
    expect(Buffer.from(await blob.arrayBuffer()).equals(bytes)).toBe(true);

    await tab.vistoria.deleteInspectionPhoto(own.id, photo.id);
    expect((await tab.vistoria.listInspectionPhotos(own.id)).photos).toEqual([]);
    expect(tab.server.photoStorage.objects.size).toBe(0);

    const upload = tab.net.requests.find((request) => request.method === "POST")!;
    expect(Object.keys(JSON.parse(upload.body!) as object).sort()).toEqual(["category", "data", "mimeType"]);
    for (const request of tab.net.requests) {
      expect(request.url).not.toMatch(/tenant|account|responsible|object|key/i);
      expect(request.url).not.toContain(tab.server.tenants.X);
    }
  });

  it("isolamento: outra empresa e outro vistoriador não listam, leem nem removem (404); a foto fica intacta", async () => {
    const tab = await setup();
    const me = tab.server.person("vistoriador@x.test", { X: "INSPECTOR" });
    tab.server.person("outro@x.test", { X: "INSPECTOR" });
    tab.server.person("admin@y.test", { Y: "SUPER_ADMIN" });
    const own = tab.server.add("X", me, {});
    await tab.login("vistoriador@x.test");
    const photo = await tab.vistoria.uploadInspectionPhoto(own.id, { category: "EXT_FRENTE_COMPLETA", file: fileOf(await webp()) });

    for (const email of ["outro@x.test", "admin@y.test"]) {
      await tab.actions.logout();
      await tab.login(email);
      await expect(tab.vistoria.listInspectionPhotos(own.id), email).rejects.toMatchObject({ kind: "not_found" });
      await expect(tab.vistoria.getInspectionPhotoContent(own.id, photo.id), email).rejects.toMatchObject({ kind: "not_found" });
      await expect(tab.vistoria.deleteInspectionPhoto(own.id, photo.id), email).rejects.toMatchObject({ kind: "not_found" });
    }
    expect(tab.server.photos[0]).toMatchObject({ deleted_at: null });
    expect(tab.server.photoStorage.objects.size).toBe(1);
  });

  it("troca de empresa: lista e arquivos da anterior saem da memória da aba", async () => {
    const tab = await setup();
    const admin = tab.server.person("admin@xy.test", { X: "SUPER_ADMIN", Y: "SUPER_ADMIN" });
    const ofX = tab.server.add("X", admin, {});
    await tab.login("admin@xy.test");
    const photo = await tab.vistoria.uploadInspectionPhoto(ofX.id, { category: "EXT_FRENTE_COMPLETA", file: fileOf(await webp()) });
    await tab.list(ofX.id);
    await tab.content(ofX.id, photo.id);
    expect(tab.runtime.queryClient.getQueriesData({ queryKey: tab.photos.TORRES_PHOTOS_QUERY_KEY }).length).toBe(2);

    await tab.actions.switchTenant(tab.server.tenants.Y);
    await tab.identify();
    expect(tab.runtime.queryClient.getQueriesData({ queryKey: tab.photos.TORRES_PHOTOS_QUERY_KEY })).toEqual([]);
    await expect(tab.list(ofX.id)).rejects.toMatchObject({ kind: "not_found" });
  });

  it("falha do armazenamento: erro reconhecido, nada gravado, e a nova tentativa funciona", async () => {
    const tab = await setup();
    const me = tab.server.person("vistoriador@x.test", { X: "INSPECTOR" });
    const own = tab.server.add("X", me, {});
    await tab.login("vistoriador@x.test");
    tab.server.photoStorage.failNext("put", "unavailable");
    const file = fileOf(await webp());
    const error = await tab.vistoria.uploadInspectionPhoto(own.id, { category: "EXT_FRENTE_COMPLETA", file }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ kind: "unavailable", code: "PHOTO_STORAGE_UNAVAILABLE" });
    expect(tab.photos.describePhotoError(error)).toContain("armazenamento de fotos");
    expect((await tab.vistoria.listInspectionPhotos(own.id)).photos).toEqual([]);
    expect(await tab.vistoria.uploadInspectionPhoto(own.id, { category: "EXT_FRENTE_COMPLETA", file })).toMatchObject({ category: "EXT_FRENTE_COMPLETA" });
  });
});
