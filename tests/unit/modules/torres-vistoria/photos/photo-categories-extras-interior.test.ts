import { describe, expect, it } from "vitest";
import { InspectionOpinion } from "@/modules/torres-vistoria/domain/enums";
import type { LaudoPayload, LaudoPhoto } from "@/modules/torres-vistoria/domain/laudo/laudo-model";
import { buildLaudoDocDefinition } from "@/modules/torres-vistoria/domain/laudo/laudo-doc-definition";
import {
  PHOTO_CAPTURE_SECTIONS,
  PHOTO_CATEGORY_KEYS,
  getPhotoCategoryLabel,
} from "@/modules/torres-vistoria/domain/photos/photo-catalog";
import {
  FOTOS_EXTRAS_COMPLEMENTAR_KEY,
  FOTOS_EXTRAS_ITEM_KEYS,
  FOTOS_EXTRAS_RETIRED_ITEM_KEYS,
} from "@/modules/torres-vistoria/domain/photos/fotos-extras";
import { groupFotosExtrasCategories } from "@/modules/torres-vistoria/domain/photos/fotos-extras-ui";
import { groupPhotosBySection } from "@/modules/torres-vistoria/domain/photos/pdf-photo-layout";
import { photoUploadSchema } from "@/modules/torres-vistoria/schemas/photo";

const WHEEL_KEYS = ["ROD_DIANT_ESQ", "ROD_DIANT_DIR", "ROD_TRASEIRA_ESQ", "ROD_TRASEIRA_DIR"];

const EXPECTED_EXTRAS_LABELS = [
  "Roda dianteira esquerda",
  "Roda dianteira direita",
  "Roda traseira esquerda",
  "Roda traseira direita",
  "Estepe",
  "Documentação (manual do proprietário, chave principal e chave reserva)",
  "Equipamentos (chave de roda, macaco e triângulo)",
  "Foto complementar",
];

function captureSection(key: string) {
  const section = PHOTO_CAPTURE_SECTIONS.find((item) => item.key === key);
  if (!section) throw new Error(`Seção ${key} ausente`);
  return section;
}

function captureKeys(): string[] {
  return PHOTO_CAPTURE_SECTIONS.flatMap((section) => section.categories.map((c) => c.key));
}

function makePhoto(id: string, category: string, extras: Partial<LaudoPhoto> = {}): LaudoPhoto {
  return {
    id,
    inspection_id: "insp-1",
    tenant_id: "tenant-1",
    category,
    display_name: null,
    public_url: `https://example.com/${id}.jpg`,
    dataUrl: `data:image/jpeg;base64,${id}`,
    captured_at: "2026-12-01T10:00:00Z",
    ...extras,
  } as LaudoPhoto;
}

function makePayload(photos: LaudoPhoto[]): LaudoPayload {
  return {
    inspection: {
      id: "insp-1",
      tenant_id: "tenant-1",
      inspector_id: "inspetor-1",
      inspection_number: 1,
      inspection_date: "2026-12-01",
      inspection_time: "10:00:00",
      plate: "ABC1D23",
      brand: "MARCA",
      model: "MODELO",
      opinion: InspectionOpinion.APROVADO,
    } as LaudoPayload["inspection"],
    checklist: [],
    photos,
    laudoNumber: "TV-2026-000001",
    verificationCode: "TV-AAAA-BBBB-CCCC",
    integrityHash: "a".repeat(64),
    validationUrl: "https://app.torres.app/validar/TV-AAAA-BBBB-CCCC",
    generatedAt: new Date("2026-12-01T10:00:00"),
  };
}

function collectTexts(node: unknown): string[] {
  const texts: string[] = [];
  const walk = (value: unknown) => {
    if (value == null || typeof value === "function") return;
    if (typeof value === "string") {
      texts.push(value);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (typeof value === "object") {
      const record = value as Record<string, unknown>;
      if (typeof record.text === "string") texts.push(record.text);
      else if (Array.isArray(record.text)) walk(record.text);
      for (const [key, nested] of Object.entries(record)) {
        if (key !== "text") walk(nested);
      }
    }
  };
  walk(node);
  return texts;
}

function pdfText(photos: LaudoPhoto[]): string {
  return collectTexts(buildLaudoDocDefinition(makePayload(photos))).join(" | ").toUpperCase();
}

describe("captura — Fotos extras", () => {
  const extras = captureSection("FOTOS_EXTRAS");
  const itens = extras.subsections!.find((s) => s.key === "EXTRAS_ITENS")!;

  it("lista as categorias finais na ordem esperada", () => {
    expect(itens.categories.map((c) => c.name)).toEqual(EXPECTED_EXTRAS_LABELS);
    expect(itens.categories.map((c) => c.key)).toEqual([
      ...FOTOS_EXTRAS_ITEM_KEYS,
      FOTOS_EXTRAS_COMPLEMENTAR_KEY,
    ]);
  });

  it("tem as quatro rodas como espaços individuais de uma foto cada", () => {
    for (const key of WHEEL_KEYS) {
      const category = itens.categories.find((c) => c.key === key);
      expect(category, key).toBeDefined();
      expect(category!.type).toBe("SINGLE");
      expect(category!.maxCount).toBe(1);
    }
    expect(new Set(WHEEL_KEYS.map((key) => getPhotoCategoryLabel(key))).size).toBe(4);
  });

  it("mantém o estepe como fotografia independente", () => {
    const estepe = itens.categories.find((c) => c.key === "EXTRA_ESTEPE");
    expect(estepe?.name).toBe("Estepe");
    expect(estepe?.maxCount).toBe(1);
  });

  it("tem um único espaço para manual do proprietário e chaves", () => {
    const docs = itens.categories.filter((c) =>
      /documenta|manual|chave principal|chave reserva/i.test(c.name),
    );
    expect(docs).toHaveLength(1);
    expect(docs[0]).toMatchObject({
      key: "EXTRA_DOCUMENTACAO_CHAVES",
      name: "Documentação (manual do proprietário, chave principal e chave reserva)",
      type: "SINGLE",
      maxCount: 1,
    });

    const allCapture = PHOTO_CAPTURE_SECTIONS.flatMap((s) => s.categories);
    expect(allCapture.filter((c) => c.key === "EXTRA_DOCUMENTACAO_CHAVES")).toHaveLength(1);
    expect(allCapture.filter((c) => /manual do propriet/i.test(c.name))).toHaveLength(1);
  });

  it("preserva o documento do veículo da etapa 1 como categoria independente", () => {
    const documentacao = captureSection("DOCUMENTACAO");
    expect(documentacao.categories.map((c) => [c.key, c.name])).toEqual([
      ["DOC_VEICULO", "Documento do veículo"],
    ]);
  });

  it("tem um único espaço para os três equipamentos", () => {
    const equipamentos = itens.categories.filter((c) =>
      /equipamento|chave de roda|macaco|tri[aâ]ngulo/i.test(c.name),
    );
    expect(equipamentos).toHaveLength(1);
    expect(equipamentos[0]).toMatchObject({
      key: "EXTRA_EQUIPAMENTOS",
      name: "Equipamentos (chave de roda, macaco e triângulo)",
      type: "SINGLE",
      maxCount: 1,
    });
  });

  it("preserva a foto complementar como categoria independente de múltiplas fotos", () => {
    const complementar = itens.categories.find((c) => c.key === "COMPLEMENTAR");
    expect(complementar).toMatchObject({ type: "COMPLEMENTARY", name: "Foto complementar" });
    expect(complementar!.maxCount).toBeGreaterThan(1);
  });

  it("não oferece mais os itens antigos na captura", () => {
    const keys = captureKeys();
    for (const retired of FOTOS_EXTRAS_RETIRED_ITEM_KEYS) {
      expect(keys).not.toContain(retired);
    }
  });

  it("agrupa os espaços na tela sem perder categorias", () => {
    const groups = groupFotosExtrasCategories(itens.categories, false);
    expect(groups.map(({ group, categories }) => [group.title, categories.map((c) => c.key)])).toEqual([
      ["Rodas e estepe", [...WHEEL_KEYS, "EXTRA_ESTEPE"]],
      ["Documentação", ["EXTRA_DOCUMENTACAO_CHAVES"]],
      ["Equipamentos", ["EXTRA_EQUIPAMENTOS", "COMPLEMENTAR"]],
    ]);
  });
});

describe("captura — Interior", () => {
  it("mantém uma única seção Interior", () => {
    expect(PHOTO_CAPTURE_SECTIONS.filter((s) => s.key === "INTERIOR")).toHaveLength(1);
    expect(PHOTO_CAPTURE_SECTIONS.filter((s) => s.name === "Interior")).toHaveLength(1);
  });

  it("preserva os registros existentes e adiciona apenas os bancos dianteiros ao final", () => {
    const interior = captureSection("INTERIOR");
    expect(interior.categories.map((c) => [c.key, c.name])).toEqual([
      ["INT_HODOMETRO", "Hodômetro"],
      ["INT_QUILOMETRAGEM_REGISTRADA", "Quilometragem registrada"],
      ["INT_PAINEL_BANCO_TRASEIRO", "Painel de instrumentos (foto do banco traseiro)"],
      ["INT_BANCOS_DIANTEIROS", "Bancos dianteiros"],
    ]);
  });

  it("segue o mesmo padrão funcional das demais fotos do Interior", () => {
    const interior = captureSection("INTERIOR");
    const bancos = interior.categories.find((c) => c.key === "INT_BANCOS_DIANTEIROS")!;
    const hodometro = interior.categories.find((c) => c.key === "INT_HODOMETRO")!;
    expect(bancos.type).toBe(hodometro.type);
    expect(bancos.required).toBe(hodometro.required);
    expect(bancos.maxCount).toBe(hodometro.maxCount);
    expect(bancos.sectionKey).toBe("INTERIOR");
  });
});

describe("PDF — Fotos extras e Interior", () => {
  const photos = [
    makePhoto("w1", "ROD_DIANT_ESQ"),
    makePhoto("w2", "ROD_DIANT_DIR"),
    makePhoto("w3", "ROD_TRASEIRA_ESQ"),
    makePhoto("w4", "ROD_TRASEIRA_DIR"),
    makePhoto("e1", "EXTRA_ESTEPE"),
    makePhoto("d1", "EXTRA_DOCUMENTACAO_CHAVES"),
    makePhoto("q1", "EXTRA_EQUIPAMENTOS"),
    makePhoto("c1", "COMPLEMENTAR", { complementary_name: "Rack de teto" } as Partial<LaudoPhoto>),
    makePhoto("i1", "INT_HODOMETRO"),
    makePhoto("i2", "INT_PAINEL_BANCO_TRASEIRO"),
    makePhoto("i3", "INT_BANCOS_DIANTEIROS"),
  ];

  it("agrupa as fotos nas seções esperadas e na ordem da captura", () => {
    const grouped = groupPhotosBySection(photos);
    expect(grouped.get("FOTOS_EXTRAS")?.map((p) => p.id)).toEqual([
      "w1", "w2", "w3", "w4", "e1", "d1", "q1", "c1",
    ]);
    expect(grouped.get("INTERIOR")?.map((p) => p.id)).toEqual(["i1", "i2", "i3"]);
    expect(grouped.has("LEGADO")).toBe(false);
  });

  it("identifica cada roda, estepe, documentação, equipamentos, complementar e bancos", () => {
    const text = pdfText(photos);
    for (const label of [...EXPECTED_EXTRAS_LABELS.slice(0, 7), "Bancos dianteiros", "Hodômetro"]) {
      expect(text, label).toContain(label.toUpperCase());
    }
    expect(text).toContain("RACK DE TETO");
  });

  it("apresenta os bancos dentro do agrupamento Interior, não em um grupo próprio", () => {
    const text = pdfText(photos);
    const interiorAt = text.indexOf("INTERIOR");
    const bancosAt = text.indexOf("BANCOS DIANTEIROS");
    const extrasAt = text.indexOf("FOTOS EXTRAS");
    expect(interiorAt).toBeGreaterThan(-1);
    expect(bancosAt).toBeGreaterThan(interiorAt);
    expect(bancosAt).toBeLessThan(extrasAt);
    expect(text).not.toContain("REGISTROS ANTERIORES");
  });
});

describe("compatibilidade com vistorias antigas", () => {
  it("continua aceitando as chaves antigas no schema de foto", () => {
    for (const key of FOTOS_EXTRAS_RETIRED_ITEM_KEYS) {
      expect(PHOTO_CATEGORY_KEYS, key).toContain(key);
    }
  });

  it("valida registros antigos e novos pelo schema existente", () => {
    for (const category of [...FOTOS_EXTRAS_RETIRED_ITEM_KEYS, ...FOTOS_EXTRAS_ITEM_KEYS, "INT_BANCOS_DIANTEIROS"]) {
      const parsed = photoUploadSchema.safeParse({
        inspection_id: "00000000-0000-0000-0000-000000000001",
        category,
      });
      const categoryIssue = parsed.success
        ? undefined
        : parsed.error.issues.find((issue) => issue.path[0] === "category");
      expect(categoryIssue, category).toBeUndefined();
    }
  });

  it("mantém os rótulos originais das categorias antigas", () => {
    expect(getPhotoCategoryLabel("EXTRA_RODAS")).toBe("Rodas");
    expect(getPhotoCategoryLabel("EXTRA_CHAVE_PRINCIPAL")).toBe("Chave principal");
    expect(getPhotoCategoryLabel("EXTRA_MACACO")).toBe("Macaco");
    expect(getPhotoCategoryLabel("SEG_TRIANGULO")).toBe("Triângulo");
  });

  it("exibe fotos antigas no PDF sem reclassificá-las nos novos espaços agrupados", () => {
    const legacyPhotos = [
      makePhoto("r", "EXTRA_RODAS"),
      makePhoto("p", "EXTRA_PNEUS_ESTADO"),
      makePhoto("k1", "EXTRA_CHAVE_PRINCIPAL"),
      makePhoto("k2", "EXTRA_CHAVE_RESERVA"),
      makePhoto("m", "EXTRA_MANUAL_PROPRIETARIO"),
      makePhoto("cr", "EXTRA_CHAVE_RODA"),
      makePhoto("mc", "EXTRA_MACACO"),
      makePhoto("tr", "EXTRA_TRIANGULO"),
      makePhoto("seg", "SEG_ESTEPE"),
    ];
    const grouped = groupPhotosBySection(legacyPhotos);

    expect(grouped.get("FOTOS_EXTRAS")?.map((p) => p.id)).toEqual(["seg"]);
    expect(grouped.get("LEGADO")?.map((p) => p.id).sort()).toEqual(
      ["cr", "k1", "k2", "m", "mc", "p", "r", "tr"].sort(),
    );
    const total = [...grouped.values()].reduce((sum, list) => sum + list.length, 0);
    expect(total).toBe(legacyPhotos.length);

    const text = pdfText(legacyPhotos);
    for (const label of ["Rodas", "Chave principal", "Chave reserva", "Manual do proprietário", "Chave de roda", "Macaco", "Triângulo"]) {
      expect(text, label).toContain(label.toUpperCase());
    }
    expect(text).not.toContain("EQUIPAMENTOS (CHAVE DE RODA");
    expect(text).not.toContain("DOCUMENTAÇÃO (MANUAL DO PROPRIETÁRIO");
  });

  it("fotos antigas de rodas por posição passam a ocupar o espaço da roda correspondente", () => {
    const grouped = groupPhotosBySection([makePhoto("old", "ROD_TRASEIRA_DIR")]);
    expect(grouped.get("FOTOS_EXTRAS")?.map((p) => p.id)).toEqual(["old"]);
  });

  it("gera PDF quando as novas categorias não têm foto (fotos ausentes)", () => {
    const text = pdfText([makePhoto("only", "EXT_FRENTE_45_ESQ")]);
    expect(text).not.toContain("FOTOS EXTRAS");
    expect(text).not.toContain("BANCOS DIANTEIROS");
  });
});
