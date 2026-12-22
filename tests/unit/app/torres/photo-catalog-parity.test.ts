import { describe, expect, it } from "vitest";
import { TORRES_PHOTO_MAX_BYTES, TORRES_PHOTO_MIME_TYPES } from "@/infra/torres-api";
import { PHOTO_CAPTURE_SECTIONS } from "@/modules/torres-vistoria/domain/photos/photo-catalog";
import { PHOTO_MAX_OUTPUT_BYTES } from "@/modules/torres-vistoria/domain/photos/photo-size";
import { PHOTO_CATALOG, PHOTO_CATEGORY_COUNT, photoCategoryOf } from "../../../../server/src/modules/vistoria/photos/photo-catalog";
import { PHOTO_MAX_BYTES, PHOTO_MIME_TYPES } from "../../../../server/src/modules/vistoria/photos/photo-input";

/** P1.6.7 — o catálogo mínimo do backend é o catálogo oficial do frontend; os limites são os mesmos nos três lados. */

describe("catálogo de fotos: backend = oficial do frontend", () => {
  it("mesmas seções, categorias, ordem, tipo e máximo (sem a seção LEGADO)", () => {
    const shape = (sections: ReadonlyArray<{ key: string; categories: ReadonlyArray<{ key: string; type: string; maxCount: number }> }>) =>
      sections.map((section) => ({ key: section.key, categories: section.categories.map(({ key, type, maxCount }) => ({ key, type, maxCount })) }));
    expect(shape(PHOTO_CATALOG)).toEqual(shape(PHOTO_CAPTURE_SECTIONS));
    expect(PHOTO_CATEGORY_COUNT).toBe(70);
    expect(photoCategoryOf("FOTO_LEGADA")).toBeUndefined();
    expect(Object.isFrozen(PHOTO_CATALOG) && Object.isFrozen(PHOTO_CATALOG[0]!.categories)).toBe(true);
  });

  it("mesmos nomes de seção e categoria (usados no relatório em PDF da API, P1.6.9)", () => {
    const names = (sections: ReadonlyArray<{ name: string; categories: ReadonlyArray<{ name: string }> }>) =>
      sections.map((section) => [section.name, section.categories.map((category) => category.name)]);
    expect(names(PHOTO_CATALOG)).toEqual(names(PHOTO_CAPTURE_SECTIONS));
  });

  it("limites e tipos iguais no backend, no cliente e na compressão do frontend", () => {
    expect(PHOTO_MAX_BYTES).toBe(PHOTO_MAX_OUTPUT_BYTES);
    expect(TORRES_PHOTO_MAX_BYTES).toBe(PHOTO_MAX_BYTES);
    expect(TORRES_PHOTO_MIME_TYPES).toEqual(PHOTO_MIME_TYPES);
  });
});
