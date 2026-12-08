import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  PhotoLegacyGallery,
  PhotoLegacyPreview,
} from "@/modules/torres-vistoria/components/photos/photo-legacy-records";
import {
  cancelLegacyPhotoRemoval,
  confirmLegacyPhotoRemoval,
  openLegacyPhotoPreview,
  requestLegacyPhotoRemoval,
  selectLegacyCapturePhotos,
  type LegacyPhotoPreviewState,
} from "@/modules/torres-vistoria/domain/photos/legacy-capture-photos";
import { LEGACY_TO_NEW_CATEGORY } from "@/modules/torres-vistoria/domain/photos/legacy-category-map";
import {
  PHOTO_CAPTURE_SECTIONS,
  PHOTO_CATALOG,
  photoMatchesCategory,
} from "@/modules/torres-vistoria/domain/photos/photo-catalog";
import type { InspectionPhoto } from "@/modules/torres-vistoria/services/photo-service";

function photo(id: string, category: string, extras: Partial<InspectionPhoto> = {}): InspectionPhoto {
  return {
    id,
    inspection_id: "insp-1",
    tenant_id: "tenant-1",
    category,
    storage_path: `tenant-1/insp-1/${category}/${id}.webp`,
    public_url: `https://example.com/${id}.webp`,
    thumbnail_url: `https://example.com/${id}-thumb.webp`,
    created_at: "2026-11-01T10:00:00Z",
    ...extras,
  } as InspectionPhoto;
}

/** Mesmo critério dos espaços da tela (`getPhotosForCategory` em photo-slot-grid). */
function currentSlotsShowing(category: string): string[] {
  return PHOTO_CAPTURE_SECTIONS.flatMap((section) => section.categories)
    .filter((slot) => photoMatchesCategory(category, slot.key))
    .map((slot) => slot.key);
}

const ids = (photos: { photo: InspectionPhoto }[]) => photos.map((item) => item.photo.id);

describe("seleção dos registros anteriores", () => {
  it("seleciona fotos de categorias antigas com o nome original", () => {
    const selected = selectLegacyCapturePhotos([
      photo("1", "EXTRA_MACACO"),
      photo("2", "EXTRA_CHAVE_PRINCIPAL"),
      photo("3", "EXTRA_MANUAL_PROPRIETARIO"),
      photo("4", "EXTRA_RODAS"),
      photo("5", "SEG_TRIANGULO"),
      photo("6", "DOC_CRLV"),
      photo("7", "CATEGORIA_DESCONHECIDA"),
    ]);

    expect(selected.map((item) => [item.photo.id, item.label])).toEqual([
      ["1", "Macaco"],
      ["2", "Chave principal"],
      ["3", "Manual do proprietário"],
      ["4", "Rodas"],
      ["5", "Triângulo"],
      ["6", "CRLV"],
      ["7", "CATEGORIA DESCONHECIDA"],
    ]);
  });

  it("não seleciona fotos que já têm espaço atual (inclusive aliases antigos)", () => {
    const selected = selectLegacyCapturePhotos([
      photo("a", "ROD_DIANT_ESQ"),
      photo("b", "EXTRA_ESTEPE"),
      photo("c", "SEG_ESTEPE"),
      photo("d", "EXTRA_DOCUMENTACAO_CHAVES"),
      photo("e", "EXTRA_EQUIPAMENTOS"),
      photo("f", "INT_BANCOS_DIANTEIROS"),
      photo("g", "INTERIOR"),
      photo("h", "DOCUMENTOS"),
      photo("i", "EXTRAS"),
      photo("j", "DANOS"),
      photo("k", "AVARIA"),
      photo("l", "BLIND_VIDRO_DIANT_ESQ"),
      photo("m", "FRENTE_45_ESQUERDA"),
    ]);
    expect(selected).toEqual([]);
  });

  it("ignora fotos ainda em envio", () => {
    const selected = selectLegacyCapturePhotos([
      photo("pending-1", "EXTRA_MACACO"),
      photo("2", "EXTRA_MACACO"),
    ]);
    expect(ids(selected)).toEqual(["2"]);
  });

  it("preserva a ordem recebida e não altera a categoria gravada", () => {
    const input = [photo("z", "EXTRA_TRIANGULO"), photo("y", "EXTRA_CHAVE_RODA")];
    const selected = selectLegacyCapturePhotos(input);
    expect(ids(selected)).toEqual(["z", "y"]);
    expect(selected[0]!.photo).toBe(input[0]);
    expect(input.map((p) => p.category)).toEqual(["EXTRA_TRIANGULO", "EXTRA_CHAVE_RODA"]);
  });
});

describe("sem duplicidade entre espaços atuais e Registros anteriores", () => {
  const allKeys = [
    ...PHOTO_CATALOG.flatMap((section) => section.categories.map((c) => c.key)),
    ...Object.keys(LEGACY_TO_NEW_CATEGORY),
    "CATEGORIA_DESCONHECIDA",
  ];

  it.each(allKeys)("%s aparece em exatamente um lugar", (category) => {
    const p = photo(`id-${category}`, category);
    const inLegacy = selectLegacyCapturePhotos([p]).length === 1;
    const slots = currentSlotsShowing(category);

    expect(inLegacy || slots.length > 0).toBe(true);
    if (inLegacy) expect(slots).toEqual([]);
    else expect(slots.length).toBeGreaterThan(0);
  });
});

describe("visualização e remoção de registro anterior", () => {
  const [macaco, chave] = selectLegacyCapturePhotos([
    photo("m", "EXTRA_MACACO"),
    photo("k", "EXTRA_CHAVE_PRINCIPAL"),
  ]);

  it("abre sem confirmação pendente", () => {
    expect(openLegacyPhotoPreview(macaco!)).toEqual({ item: macaco, confirmingRemoval: false });
  });

  it("pedir remoção apenas solicita confirmação, sem excluir", () => {
    const onDelete = vi.fn();
    const state = requestLegacyPhotoRemoval(openLegacyPhotoPreview(macaco!));
    expect(state?.confirmingRemoval).toBe(true);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("cancelar não exclui e mantém a visualização aberta", () => {
    const onDelete = vi.fn();
    const requested = requestLegacyPhotoRemoval(openLegacyPhotoPreview(macaco!));
    const cancelled = cancelLegacyPhotoRemoval(requested);

    expect(cancelled).toEqual({ item: macaco, confirmingRemoval: false });
    expect(confirmLegacyPhotoRemoval(cancelled, onDelete)).toBe(cancelled);
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("confirmar sem ter pedido a remoção não faz nada", () => {
    const onDelete = vi.fn();
    const opened = openLegacyPhotoPreview(macaco!);
    expect(confirmLegacyPhotoRemoval(opened, onDelete)).toBe(opened);
    expect(confirmLegacyPhotoRemoval(null, onDelete)).toBeNull();
    expect(onDelete).not.toHaveBeenCalled();
  });

  it("confirmar exclui somente a foto visualizada e fecha a visualização", () => {
    const onDelete = vi.fn();
    const requested = requestLegacyPhotoRemoval(openLegacyPhotoPreview(macaco!));
    const next = confirmLegacyPhotoRemoval(requested, onDelete);

    expect(next).toBeNull();
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(onDelete).toHaveBeenCalledWith(macaco!.photo);
    expect(onDelete.mock.calls[0]![0]).not.toBe(chave!.photo);
  });

  it("preserva as demais fotos após a exclusão", () => {
    const all = [
      photo("m", "EXTRA_MACACO"),
      photo("k", "EXTRA_CHAVE_PRINCIPAL"),
      photo("cur", "EXTRA_EQUIPAMENTOS"),
    ];
    const deleted: string[] = [];
    const legacy = selectLegacyCapturePhotos(all);
    let state: LegacyPhotoPreviewState<InspectionPhoto> = openLegacyPhotoPreview(legacy[0]!);
    state = requestLegacyPhotoRemoval(state);
    state = confirmLegacyPhotoRemoval(state, (p) => deleted.push(p.id));
    expect(state).toBeNull();

    const remaining = all.filter((p) => !deleted.includes(p.id));
    expect(deleted).toEqual(["m"]);
    expect(ids(selectLegacyCapturePhotos(remaining))).toEqual(["k"]);
    expect(currentSlotsShowing("EXTRA_EQUIPAMENTOS")).toEqual(["EXTRA_EQUIPAMENTOS"]);
    expect(remaining.map((p) => p.id)).toEqual(["k", "cur"]);
  });
});

describe("marcação do quadro e da visualização", () => {
  const [item] = selectLegacyCapturePhotos([photo("m", "EXTRA_MACACO")]);
  const noop = () => undefined;
  const render = (props: { confirmingRemoval: boolean; canRemove: boolean }) =>
    renderToStaticMarkup(
      createElement(PhotoLegacyPreview, {
        item: item!,
        ...props,
        onClose: noop,
        onRequestRemoval: noop,
        onCancelRemoval: noop,
        onConfirmRemoval: noop,
      }),
    );

  it("galeria mostra miniatura, nome original e selo, sem ação de captura", () => {
    const html = renderToStaticMarkup(createElement(PhotoLegacyGallery, { items: [item!], onView: noop }));
    expect(html).toContain("m-thumb.webp");
    expect(html).toContain("Macaco");
    expect(html).toContain("Registro anterior");
    expect(html).not.toMatch(/Tirar foto|Galeria|Registrar|Capturar|Adicionar/i);
  });

  it("visualização oferece só Remover antes da confirmação", () => {
    const html = render({ confirmingRemoval: false, canRemove: true });
    expect(html).toContain("Remover");
    expect(html).not.toContain("Confirmar remoção");
    expect(html).not.toMatch(/Tirar foto|Capturar|Refazer/i);
  });

  it("pede confirmação explícita com Cancelar e Confirmar remoção", () => {
    const html = render({ confirmingRemoval: true, canRemove: true });
    expect(html).toContain("Confirmar remoção");
    expect(html).toContain("Cancelar");
    expect(html).toContain("alertdialog");
  });

  it("sem permissão de exclusão, não mostra ações de remoção", () => {
    const html = render({ confirmingRemoval: false, canRemove: false });
    expect(html).not.toContain("Remover");
    expect(html).not.toContain("Confirmar remoção");
  });
});

describe("integração no grid de captura", () => {
  const source = readFileSync(
    path.resolve(__dirname, "../../../../../src/modules/torres-vistoria/components/photos/photo-slot-grid.tsx"),
    "utf8",
  );

  it("renderiza o quadro depois das seções atuais (Avarias é a última) e começa recolhido", () => {
    expect(source).toContain("const [legacyOpen, setLegacyOpen] = useState(false);");
    expect(source.indexOf("{legacyPhotos.length > 0 && (")).toBeGreaterThan(
      source.indexOf("{visibleSections.map((section) => {"),
    );
    expect(PHOTO_CAPTURE_SECTIONS.at(-1)?.key).toBe("AVARIAS");
  });

  it("a remoção confirmada não reabre a captura", () => {
    const start = source.indexOf("onConfirmRemoval={() => {");
    const block = source.slice(start, source.indexOf("}}", start));
    expect(block).toContain("confirmLegacyPhotoRemoval(legacyPreview, onDelete)");
    expect(block).not.toMatch(/openPhotoActions|setPhotoAction|handleRetakeFromPreview/);
  });
});
