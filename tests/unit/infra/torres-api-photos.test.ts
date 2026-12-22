import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTorresApiClient, createXhrUpload, type FetchLike, type UploadTransport } from "@/infra/torres-api/http-client";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresVistoriaApi, TORRES_PHOTO_MAX_BYTES } from "@/infra/torres-api/vistoria-api";

/** P1.6.7 — cliente das fotos (contrato do backend), com `fetch` e XMLHttpRequest simulados. */

const INSPECTION = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const PHOTO = {
  id: "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c",
  category: "EXT_FRENTE_COMPLETA",
  mimeType: "image/webp",
  sizeBytes: 4,
  width: 40,
  height: 30,
  sha256: "a".repeat(64),
  createdByAccountId: "44444444-4444-4444-8444-444444444444",
  createdAt: "2026-12-23T12:00:00.000Z",
};
const LIST = { inspectionId: INSPECTION, editable: true, maxPhotos: 200, photos: [PHOTO] };
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function setup(respond: (url: string, init: RequestInit) => Response, upload: UploadTransport | null = null) {
  const fetch = vi.fn<FetchLike>(async (url, init) => respond(url, init));
  const client = createTorresApiClient({ baseUrl: "", fetch, upload, session: () => ({ id: "44444444-4444-4444-8444-444444444444", isCurrent: () => true }) });
  return { api: createTorresVistoriaApi(client), fetch };
}

describe("lista e conteúdo", () => {
  it("lista: GET sem empresa nem corpo; resposta de outra vistoria ou com foto repetida → invalid_response", async () => {
    const { api, fetch } = setup(() => json(LIST));
    expect(await api.listInspectionPhotos(INSPECTION)).toEqual(LIST);
    expect(fetch.mock.calls[0]![0]).toBe(`/api/v1/vistoria/inspections/${INSPECTION}/photos`);
    expect(fetch.mock.calls[0]![1].method).toBe("GET");
    for (const body of [{ ...LIST, inspectionId: PHOTO.id }, { ...LIST, photos: [PHOTO, PHOTO] }, { ...LIST, photos: [{ ...PHOTO, objectKey: "x", mimeType: "image/gif" }] }]) {
      await expect(setup(() => json(body)).api.listInspectionPhotos(INSPECTION)).rejects.toMatchObject({ kind: "invalid_response" });
    }
  });

  it("conteúdo: imagem como Blob; HTML, JSON ou vazio no lugar da imagem → invalid_response", async () => {
    const bytes = new Uint8Array([1, 2, 3, 4]);
    const { api, fetch } = setup(() => new Response(bytes, { status: 200, headers: { "content-type": "image/webp" } }));
    const blob = await api.getInspectionPhotoContent(INSPECTION, PHOTO.id);
    expect(blob.type).toBe("image/webp");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    expect(fetch.mock.calls[0]![0]).toBe(`/api/v1/vistoria/inspections/${INSPECTION}/photos/${PHOTO.id}/content`);
    expect((fetch.mock.calls[0]![1].headers as Record<string, string>).Accept).toBe("image/jpeg, image/png, image/webp");
    for (const response of [
      () => new Response("<html>", { headers: { "content-type": "text/html" } }),
      () => json(LIST),
      () => new Response(new Uint8Array(), { headers: { "content-type": "image/webp" } }),
      () => new Response(bytes, { headers: { "content-type": "image/svg+xml" } }),
    ]) {
      await expect(setup(response).api.getInspectionPhotoContent(INSPECTION, PHOTO.id)).rejects.toMatchObject({ kind: "invalid_response" });
    }
  });

  it("erro da API mantém o código (404 e 503 do armazenamento)", async () => {
    const error = (code: string, status: number) => () => json({ error: { code, message: "x", requestId: "r" } }, status);
    await expect(setup(error("PHOTO_NOT_FOUND", 404)).api.getInspectionPhotoContent(INSPECTION, PHOTO.id)).rejects.toMatchObject({ kind: "not_found", code: "PHOTO_NOT_FOUND" });
    await expect(setup(error("PHOTO_STORAGE_UNAVAILABLE", 503)).api.listInspectionPhotos(INSPECTION)).rejects.toMatchObject({ kind: "unavailable" });
  });

  it("ids inválidos não saem do aparelho", async () => {
    const { api, fetch } = setup(() => json(LIST));
    await expect(api.getInspectionPhotoContent(INSPECTION, "../x")).rejects.toBeInstanceOf(TorresApiError);
    await expect(api.deleteInspectionPhoto("1", PHOTO.id)).rejects.toBeInstanceOf(TorresApiError);
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe("envio e exclusão", () => {
  it("envio: só categoria, tipo e base64 no corpo, com CSRF e sessão; progresso chega a 1 sem XHR", async () => {
    const { api, fetch } = setup(() => json(PHOTO, 201));
    const file = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/webp" });
    const progress = vi.fn();
    expect(await api.uploadInspectionPhoto(INSPECTION, { category: "EXT_FRENTE_COMPLETA", file }, { onProgress: progress })).toEqual(PHOTO);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`/api/v1/vistoria/inspections/${INSPECTION}/photos`);
    expect(init).toMatchObject({ method: "POST", credentials: "include", redirect: "error" });
    expect(init.headers).toMatchObject({ "Content-Type": "application/json", "X-Torres-Request": "1" });
    expect(JSON.parse(init.body as string)).toEqual({ category: "EXT_FRENTE_COMPLETA", mimeType: "image/webp", data: "AQIDBA==" });
    expect(progress).toHaveBeenLastCalledWith(1);
  });

  it("resposta de outra categoria ou tamanho → invalid_response (pode ter sido gravada: a tela confere)", async () => {
    const file = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/webp" });
    for (const body of [{ ...PHOTO, category: "EXT_LATERAL_ESQ" }, { ...PHOTO, sizeBytes: 5 }]) {
      await expect(setup(() => json(body, 201)).api.uploadInspectionPhoto(INSPECTION, { category: "EXT_FRENTE_COMPLETA", file })).rejects.toMatchObject({ kind: "invalid_response" });
    }
  });

  it.each([
    [{ category: "ext frente", file: new Blob([new Uint8Array([1])], { type: "image/webp" }) }],
    [{ category: "EXT_FRENTE_COMPLETA", file: new Blob([new Uint8Array([1])], { type: "image/gif" }) }],
    [{ category: "EXT_FRENTE_COMPLETA", file: new Blob([], { type: "image/webp" }) }],
    [{ category: "EXT_FRENTE_COMPLETA", file: new Blob([new Uint8Array(TORRES_PHOTO_MAX_BYTES + 1)], { type: "image/webp" }) }],
  ])("fora do contrato → RangeError sem requisição", async (input) => {
    const { api, fetch } = setup(() => json(PHOTO, 201));
    await expect(api.uploadInspectionPhoto(INSPECTION, input)).rejects.toBeInstanceOf(RangeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("exclusão: DELETE com corpo {} (CSRF), 204", async () => {
    const { api, fetch } = setup(() => new Response(null, { status: 204 }));
    await api.deleteInspectionPhoto(INSPECTION, PHOTO.id);
    expect(fetch.mock.calls[0]![0]).toBe(`/api/v1/vistoria/inspections/${INSPECTION}/photos/${PHOTO.id}`);
    expect(fetch.mock.calls[0]![1]).toMatchObject({ method: "DELETE", body: "{}" });
  });
});

/** XMLHttpRequest simulado: registra o que a página faria e responde quando o teste mandar. */
class FakeXhr {
  static last: FakeXhr | null = null;
  method = "";
  url = "";
  withCredentials = false;
  responseType = "";
  headers: Record<string, string> = {};
  body: unknown = null;
  status = 0;
  response: Blob | null = null;
  responseURL = "";
  upload: { onprogress: ((event: { lengthComputable: boolean; loaded: number; total: number }) => void) | null } = { onprogress: null };
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  aborted = false;
  responseHeaders = "content-type: application/json\r\nx-request-id: r1";
  constructor() {
    FakeXhr.last = this;
  }
  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name] = value;
  }
  getAllResponseHeaders() {
    return this.responseHeaders;
  }
  send(body: unknown) {
    this.body = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  respond(status: number, body: unknown, responseURL = this.url) {
    this.status = status;
    this.responseURL = responseURL;
    this.response = new Blob([JSON.stringify(body)], { type: "application/json" });
    this.onload?.();
  }
}

describe("envio com progresso (XMLHttpRequest)", () => {
  const transport = createXhrUpload(FakeXhr as unknown as new () => XMLHttpRequest);
  const file = new Blob([new Uint8Array([1, 2, 3, 4])], { type: "image/webp" });
  beforeEach(() => {
    FakeXhr.last = null;
  });

  it("mesmos cabeçalhos, cookie e corpo do fetch; progresso real; resposta lida pelo cliente", async () => {
    const { api, fetch } = setup(() => json({}), transport);
    const progress = vi.fn();
    const pending = api.uploadInspectionPhoto(INSPECTION, { category: "EXT_FRENTE_COMPLETA", file }, { onProgress: progress });
    await vi.waitFor(() => expect(FakeXhr.last?.body ?? null).not.toBeNull());
    const xhr = FakeXhr.last!;
    expect(xhr).toMatchObject({ method: "POST", url: `/api/v1/vistoria/inspections/${INSPECTION}/photos`, withCredentials: true });
    expect(xhr.headers).toMatchObject({ "Content-Type": "application/json", "X-Torres-Request": "1", "X-Torres-Session": "44444444-4444-4444-8444-444444444444" });
    xhr.upload.onprogress!({ lengthComputable: true, loaded: 50, total: 100 });
    expect(progress).toHaveBeenLastCalledWith(0.5);
    xhr.respond(201, PHOTO, new URL(xhr.url, "http://localhost/").href);
    expect(await pending).toEqual(PHOTO);
    expect(progress).toHaveBeenLastCalledWith(1);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("erro da API pelo XHR vira o mesmo TorresApiError; redirecionamento e cancelamento não viram sucesso", async () => {
    const { api } = setup(() => json({}), transport);
    const failing = api.uploadInspectionPhoto(INSPECTION, { category: "EXT_FRENTE_COMPLETA", file }, { onProgress: () => undefined });
    await vi.waitFor(() => expect(FakeXhr.last?.body ?? null).not.toBeNull());
    FakeXhr.last!.respond(409, { error: { code: "PHOTO_CATEGORY_FULL", message: "cheia", requestId: "r" } }, new URL(FakeXhr.last!.url, "http://localhost/").href);
    await expect(failing).rejects.toMatchObject({ status: 409, code: "PHOTO_CATEGORY_FULL" });

    FakeXhr.last = null;
    const redirected = api.uploadInspectionPhoto(INSPECTION, { category: "EXT_FRENTE_COMPLETA", file }, { onProgress: () => undefined });
    await vi.waitFor(() => expect(FakeXhr.last?.body ?? null).not.toBeNull());
    FakeXhr.last!.respond(201, PHOTO, "https://outro.example/x");
    await expect(redirected).rejects.toMatchObject({ kind: "network" });

    FakeXhr.last = null;
    const controller = new AbortController();
    const aborted = api.uploadInspectionPhoto(INSPECTION, { category: "EXT_FRENTE_COMPLETA", file }, { onProgress: () => undefined, signal: controller.signal });
    await vi.waitFor(() => expect(FakeXhr.last?.body ?? null).not.toBeNull());
    controller.abort();
    await expect(aborted).rejects.toMatchObject({ kind: "aborted" });
    expect(FakeXhr.last!.aborted).toBe(true);
  });
});
