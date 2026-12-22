import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  buildPhotoSections,
  describePhotoError,
  isAmbiguousUploadError,
  photoContentQueryOptions,
  photosQueryOptions,
  sha256Hex,
  summarizePhotos,
  withoutPhoto,
  withPhoto,
} from "@/app/torres/torres-inspection-photos";
import { InspectionPhotosCard } from "@/app/torres/torres-inspection-photos-page";
import { TorresApiError, type TorresApiErrorKind, type TorresPhoto, type TorresPhotoList } from "@/infra/torres-api";
import { PHOTO_CAPTURE_SECTIONS } from "@/modules/torres-vistoria/domain/photos/photo-catalog";

/** P1.6.7 — lógica e resumo da tela de fotos (react-dom/server; o projeto não tem jsdom). */

const INSPECTION = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const photo = (id: string, category: string): TorresPhoto => ({
  id,
  category,
  mimeType: "image/webp",
  sizeBytes: 10,
  width: 4,
  height: 3,
  sha256: "a".repeat(64),
  createdByAccountId: "44444444-4444-4444-8444-444444444444",
  createdAt: "2026-12-23T12:00:00.000Z",
});
const list = (photos: TorresPhoto[], editable = true): TorresPhotoList => ({ inspectionId: INSPECTION, editable, maxPhotos: 200, photos });
const apiError = (kind: TorresApiErrorKind, code = `TESTE_${kind}`) => new TorresApiError({ kind, status: null, code, path: "/vistoria/inspections" });

describe("consultas", () => {
  it("chaves só com a vistoria e a foto (nunca a empresa); sinal repassado; sem repetição automática", async () => {
    const api = { listInspectionPhotos: vi.fn(async () => list([])), getInspectionPhotoContent: vi.fn(async () => new Blob()) };
    const options = photosQueryOptions(api, INSPECTION);
    expect(options.queryKey).toEqual(["torres", "vistoria", "photos", INSPECTION]);
    expect(options.retry).toBe(false);
    const signal = new AbortController().signal;
    await options.queryFn({ signal });
    expect(api.listInspectionPhotos).toHaveBeenCalledWith(INSPECTION, { signal });
    const content = photoContentQueryOptions(api, INSPECTION, "p1");
    expect(content.queryKey).toEqual(["torres", "vistoria", "photos", INSPECTION, "content", "p1"]);
    expect(content.staleTime).toBe(Number.POSITIVE_INFINITY);
  });
});

describe("seções do catálogo oficial", () => {
  it("todas as seções e categorias, na ordem; fotos na categoria certa; vaga conforme o máximo", () => {
    const sections = buildPhotoSections(list([photo("p1", "EXT_FRENTE_COMPLETA"), photo("p2", "AVARIA"), photo("p3", "AVARIA"), photo("p4", "FORA_DO_CATALOGO")]));
    expect(sections.map((section) => section.key)).toEqual(PHOTO_CAPTURE_SECTIONS.map((section) => section.key));
    expect(sections.flatMap((section) => section.categories)).toHaveLength(70);
    const frente = sections.flatMap((section) => section.categories).find((category) => category.key === "EXT_FRENTE_COMPLETA")!;
    expect(frente).toMatchObject({ required: true, maxCount: 1, open: false });
    expect(frente.photos.map((entry) => entry.id)).toEqual(["p1"]);
    const avaria = sections.flatMap((section) => section.categories).find((category) => category.key === "AVARIA")!;
    expect(avaria).toMatchObject({ required: false, maxCount: 50, open: true });
    expect(avaria.photos).toHaveLength(2);
    expect(JSON.stringify(sections)).not.toContain("FORA_DO_CATALOGO");
  });

  it("resumo: obrigatórias com foto e total", () => {
    const empty = summarizePhotos(buildPhotoSections(list([])));
    expect(empty.requiredDone).toBe(0);
    expect(empty.required).toBe(PHOTO_CAPTURE_SECTIONS.flatMap((section) => section.categories).filter((category) => category.required).length);
    expect(summarizePhotos(buildPhotoSections(list([photo("p1", "EXT_FRENTE_COMPLETA"), photo("p2", "AVARIA")])))).toMatchObject({ requiredDone: 1, photos: 2 });
  });

  it("lista atualizada sem repetir e sem a removida", () => {
    const one = list([photo("p1", "AVARIA")]);
    expect(withPhoto(one, photo("p1", "AVARIA")).photos).toHaveLength(1);
    expect(withPhoto(one, photo("p2", "AVARIA")).photos.map((entry) => entry.id)).toEqual(["p1", "p2"]);
    expect(withoutPhoto(one, "p1").photos).toEqual([]);
  });

  it("SHA-256 do arquivo (para reconhecer um envio sem resposta que chegou a ser gravado)", async () => {
    expect(await sha256Hex(new Blob(["abc"]))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("erros", () => {
  it("sem resposta conclusiva (pode ter sido gravada): rede, servidor, indisponível e resposta inválida", () => {
    for (const kind of ["network", "server", "unavailable", "invalid_response"] as const) expect(isAmbiguousUploadError(apiError(kind)), kind).toBe(true);
    for (const kind of ["validation", "not_found", "forbidden", "aborted", "http"] as const) expect(isAmbiguousUploadError(apiError(kind)), kind).toBe(false);
  });

  it("mensagens próprias por código, sem detalhe técnico", () => {
    expect(describePhotoError(apiError("http", "PHOTO_CATEGORY_FULL"))).toContain("já tem foto");
    expect(describePhotoError(apiError("unavailable", "PHOTO_STORAGE_UNAVAILABLE"))).toContain("armazenamento de fotos");
    expect(describePhotoError(apiError("http", "INSPECTION_INVALID_STATE"))).toContain("não é mais um rascunho");
    expect(describePhotoError(new RangeError("Use uma imagem JPEG, PNG ou WebP."))).toBe("Use uma imagem JPEG, PNG ou WebP.");
    for (const kind of ["server", "invalid_response", "http"] as const) expect(describePhotoError(apiError(kind))).not.toMatch(/TESTE_|HTTP|\d{3}/);
  });
});

describe("resumo no detalhe e na edição", () => {
  const render = (props: Partial<Parameters<typeof InspectionPhotosCard>[0]>) =>
    renderToStaticMarkup(createElement(MemoryRouter, null, createElement(InspectionPhotosCard, { inspectionId: INSPECTION, list: undefined, error: null, onRetry: vi.fn(), ...props })));

  it("carregando, erro com nova tentativa, rascunho (enviar) e só consulta (ver)", () => {
    expect(render({})).toContain("Carregando fotos…");
    const failed = render({ error: apiError("server") });
    expect(failed).toContain("Não foi possível carregar as fotos.");
    expect(failed).toContain("Tentar novamente");
    const draft = render({ list: list([photo("p1", "EXT_FRENTE_COMPLETA")]) });
    expect(draft).toMatch(/1 de \d+ fotos obrigatórias · 1 foto no total/);
    expect(draft).toContain("Tirar e enviar fotos");
    expect(draft).toContain(`href="/vistorias/${INSPECTION}/fotos"`);
    expect(render({ list: list([], false) })).toContain("Ver fotos");
  });
});
