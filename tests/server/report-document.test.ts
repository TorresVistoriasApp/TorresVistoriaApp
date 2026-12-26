import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { PDFDocument } from "pdf-lib";
import sharp from "sharp";
import { describe, expect, it } from "vitest";
import { photoObjectKey } from "../../server/src/infra/storage/photo-storage.ts";
import { buildCategories, summaryOf } from "../../server/src/modules/vistoria/checklist/checklist-service.ts";
import type { InspectionView } from "../../server/src/modules/vistoria/inspections/inspection-repository.ts";
import {
  buildInspectionReportDefinition,
  formatDate,
  formatDateTime,
  formatMileage,
  formatTime,
  groupReportPhotos,
  NOT_INFORMED,
  pdfText,
  REPORT_DISCLAIMER,
  type InspectionReportData,
  type ReportImage,
} from "../../server/src/modules/vistoria/reports/report-document.ts";
import { REPORT_LOGO_SVG } from "../../server/src/modules/vistoria/reports/report-logo.ts";
import { prepareReportImage, REPORT_IMAGE_MAX_SIDE, renderReportPdf } from "../../server/src/modules/vistoria/reports/report-renderer.ts";

/**
 * P1.6.9 — relatório em PDF: a definição (pura) e a impressão real com o pdfmake no Node, sem banco nem
 * armazenamento. O fluxo pela API está em reports.test.ts e no PostgreSQL real em reports.integration.test.ts.
 */

const TENANT = randomUUID();
const ids = { inspection: randomUUID(), responsible: randomUUID(), type: randomUUID() };

function inspection(overrides: Partial<InspectionView> = {}): InspectionView {
  return {
    id: ids.inspection,
    number: 42,
    status: "COMPLETED",
    inspectionTypeId: ids.type,
    responsibleAccountId: ids.responsible,
    createdByAccountId: ids.responsible,
    inspectionDate: "2026-12-20",
    inspectionTime: "14:30:00",
    location: "Rua das Flores, 120 - São Paulo/SP",
    clientName: "Maria da Conceição",
    clientDocument: "123.456.789-09",
    clientPhone: "(11) 98765-4321",
    clientEmail: "maria@exemplo.test",
    plate: "ABC1D23",
    chassis: "9BWZZZ377VT004251",
    renavam: "12345678901",
    brand: "Volkswagen",
    model: "Gol",
    version: "1.0 MPI",
    color: "Prata",
    fuel: "Flex",
    manufactureYear: 2019,
    modelYear: 2020,
    mileage: 48210,
    situation: "PARTICULAR",
    rowVersion: 3,
    createdAt: "2026-12-20T17:30:00.000Z",
    updatedAt: "2026-12-22T18:00:00.000Z",
    ...overrides,
  };
}

const answered = buildCategories([
  { category: "ESTRUTURA", itemName: "Longarina dianteira", status: "CONFORME", notes: null, rowVersion: 1, updatedAt: "2026-12-22T12:00:00.000Z" },
  { category: "ESTRUTURA", itemName: "Longarina traseira", status: "NAO_CONFORME", notes: "Solda irregular 🚗🔧 no lado esquerdo", rowVersion: 1, updatedAt: "2026-12-22T12:00:00.000Z" },
  { category: "ESTRUTURA", itemName: "Coluna A (dianteira)", status: "NA", notes: null, rowVersion: 1, updatedAt: "2026-12-22T12:00:00.000Z" },
] as never);
const empty = buildCategories([]);

const photo = (category: string, minute: number) => ({ id: randomUUID(), category, createdAt: `2026-12-22T13:${String(minute).padStart(2, "0")}:00.000Z` });

function data(overrides: Partial<InspectionReportData> = {}): InspectionReportData {
  return {
    companyName: "Torres Vistorias Centro",
    inspection: inspection(),
    inspectionTypeName: "Vistoria Cautelar",
    checklist: { categories: answered, summary: summaryOf(answered) },
    photos: [],
    ...overrides,
  };
}

/** Todo texto da definição (conteúdo, cabeçalho e rodapé), na ordem. */
function texts(definition: ReturnType<typeof buildInspectionReportDefinition>): string[] {
  const out: string[] = [];
  const walk = (node: unknown): void => {
    if (typeof node === "string") out.push(node);
    else if (Array.isArray(node)) node.forEach(walk);
    else if (node && typeof node === "object") {
      for (const [key, value] of Object.entries(node)) {
        if (key === "image") continue;
        if (key === "text" || key === "stack" || key === "columns" || key === "table" || key === "body") walk(value);
      }
    }
  };
  walk(definition.content);
  walk((definition.header as (page: number, count: number) => unknown)(1, 3));
  walk((definition.footer as (page: number, count: number) => unknown)(2, 3));
  return out;
}

const jpeg = async (shade: string): Promise<ReportImage> => prepareReportImage(await sharp({ create: { width: 1600, height: 1200, channels: 3, background: shade } }).webp().toBuffer());

describe("texto do PDF", () => {
  it("mantém acentos do português e quebras de linha; tira emojis, controles e o que a fonte padrão não mostra", () => {
    expect(pdfText("Ação, coração e pé de moleque — 1ª vistoria nº 3 (45°)")).toBe("Ação, coração e pé de moleque — 1ª vistoria nº 3 (45°)");
    expect(pdfText("Carro 🚗 batido 💥!")).toBe("Carro batido !");
    expect(pdfText("👨‍👩‍👧 família")).toBe("família");
    expect(pdfText("linha 1\r\nlinha 2\u0000fim\ttab")).toBe("linha 1\nlinha 2 fim tab");
    expect(pdfText("Łódź")).toBe("ódz");
    expect(pdfText("Ő ő ğ")).toBe("O o g");
    expect(pdfText("漢字")).toBe("");
    for (const char of pdfText("Tudo: 😀 ✓ → € “aspas” ‘simples’ • ™")) {
      const code = char.codePointAt(0)!;
      expect(code <= 0xff || "€“”‘’•™".includes(char), char).toBe(true);
    }
  });

  it("datas, horas e quilometragem em pt-BR, no horário de Brasília", () => {
    expect(formatDate("2026-01-05")).toBe("05/01/2026");
    expect(formatTime("08:05:00")).toBe("08:05");
    expect(formatDateTime("2026-12-22T02:30:00.000Z")).toBe("21/12/2026 23:30");
    expect(formatMileage(48210)).toBe("48.210 km");
    expect(formatMileage(1234567)).toBe("1.234.567 km");
    expect(formatMileage(0)).toBe("0 km");
  });
});

describe("definição do relatório", () => {
  it("todos os dados registrados: vistoria, veículo, cliente, tipo, datas, checklist; cabeçalho e rodapé com paginação", () => {
    const all = texts(buildInspectionReportDefinition(data(), new Map(), new Date("2026-12-22T18:45:00.000Z"))).join("\n");
    for (const expected of [
      "Relatório de vistoria",
      "Relatório de vistoria nº 42",
      "Torres Vistorias Centro",
      "Concluída",
      "Vistoria Cautelar",
      "Particular",
      "20/12/2026",
      "14:30",
      "Rua das Flores, 120 - São Paulo/SP",
      "20/12/2026 14:30",
      "22/12/2026 15:00",
      "ABC1D23",
      "9BWZZZ377VT004251",
      "12345678901",
      "Volkswagen",
      "Gol",
      "1.0 MPI",
      "Prata",
      "Flex",
      "2019",
      "2020",
      "48.210 km",
      "Maria da Conceição",
      "123.456.789-09",
      "(11) 98765-4321",
      "maria@exemplo.test",
      "Estrutura e Longarinas",
      "Longarina dianteira",
      "Conforme",
      "Não conforme",
      "Não se aplica",
      "Pendente",
      "Solda irregular no lado esquerdo",
      "Gerado em 22/12/2026 15:45 (horário de Brasília)",
      REPORT_DISCLAIMER,
      "Página 2 de 3",
      "Nenhuma fotografia registrada nesta vistoria.",
    ]) {
      expect(all, expected).toContain(expected);
    }
    // Concluída: sem a faixa de rascunho.
    expect(all).not.toContain("Vistoria em rascunho");
  });

  it("logo da Torres Vistoria no cabeçalho, idêntica ao arquivo oficial em public", async () => {
    const official = await readFile("public/images/favicon/logo/A-laranja-e-preto/torres-vistorias-empilhada.svg", "utf8");
    expect(REPORT_LOGO_SVG).toBe(official.trim());
    const definition = buildInspectionReportDefinition(data(), new Map(), new Date());
    const header = (definition.header as (page: number, count: number) => unknown)(1, 1);
    expect(JSON.stringify(header)).toContain(JSON.stringify(REPORT_LOGO_SVG));
  });

  it("nenhum identificador interno nem emoji no documento", () => {
    const photos = [photo("DOC_VEICULO", 1), photo("AVARIA", 2)];
    const definition = buildInspectionReportDefinition(data({ photos }), new Map(), new Date());
    const serialized = JSON.stringify({ ...definition, header: texts(definition) });
    for (const value of [TENANT, ids.inspection, ids.responsible, ids.type, ...photos.map((entry) => entry.id), photoObjectKey(TENANT, ids.inspection, photos[0]!.id), "tenants/"]) {
      expect(serialized).not.toContain(value);
    }
    expect(serialized).not.toMatch(/\p{Extended_Pictographic}/u);
    expect(definition.info).toMatchObject({ title: "Relatório de vistoria nº 42", author: "Torres Vistoria" });
    expect(JSON.stringify(definition.info)).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}/);
  });

  it("campos opcionais ausentes aparecem como 'Não informado'; nada é inventado", () => {
    const blank = inspection({
      status: "DRAFT",
      inspectionTypeId: null,
      inspectionDate: null,
      inspectionTime: null,
      location: null,
      clientName: null,
      clientDocument: null,
      clientPhone: null,
      clientEmail: "   ",
      plate: null,
      chassis: null,
      renavam: null,
      brand: null,
      model: null,
      version: null,
      color: null,
      fuel: null,
      manufactureYear: null,
      modelYear: null,
      mileage: null,
      situation: null,
    });
    const all = texts(buildInspectionReportDefinition(data({ inspection: blank, companyName: null, inspectionTypeName: null, checklist: { categories: empty, summary: summaryOf(empty) } }), new Map(), new Date()));
    const joined = all.join("\n");
    expect(joined).toContain("Vistoria em rascunho: os dados podem mudar até a conclusão.");
    expect(joined).toContain("Rascunho");
    expect(joined).toContain("Nenhum item do checklist foi respondido.");
    expect(joined).not.toContain("Placa ");
    expect(all.filter((text) => text === NOT_INFORMED).length).toBe(21);
  });

  it("fotos na ordem do catálogo, legenda com o nome da categoria e a posição quando há várias; indisponível vira aviso", async () => {
    const photos = [photo("AVARIA", 5), photo("COMPLEMENTAR", 4), photo("AVARIA", 6), photo("EXT_FRENTE_COMPLETA", 3), photo("DOC_VEICULO", 2), photo("EXT_FRENTE_45_DIR", 1)];
    const groups = groupReportPhotos(photos);
    expect(groups.map((group) => [group.title, group.items.map((item) => item.caption)])).toEqual([
      ["Documentação", ["Documento do veículo"]],
      ["Parte frontal", ["Frente 45° direita", "Frente inteira"]],
      ["Fotos extras", ["Foto complementar"]],
      ["Avarias", ["Registro de avaria (1 de 2)", "Registro de avaria (2 de 2)"]],
    ]);
    const image = await jpeg("#335577");
    const images = new Map(photos.map((entry, index) => [entry.id, index === 0 ? null : image] as const));
    const definition = buildInspectionReportDefinition(data({ photos }), images, new Date());
    const all = texts(definition).join("\n");
    expect(all).toContain("6 fotografias registradas; 1 indisponível no momento da geração deste relatório.");
    expect(all).toContain("Imagem indisponível no momento da geração");
    expect(all).toContain("Registrada em 22/12/2026 10:05");
    expect(JSON.stringify(definition.content).match(/data:image\/jpeg;base64,/g)).toHaveLength(5);
  });

  it("categoria fora do catálogo (registro antigo) vai para 'Outros registros', sem mostrar a chave", () => {
    const groups = groupReportPhotos([photo("FOTO_LEGADA", 1)]);
    expect(groups).toEqual([{ title: "Outros registros", items: [expect.objectContaining({ caption: "Registro sem categoria do catálogo" })] }]);
  });
});

describe("impressão (pdfmake no servidor)", () => {
  it("PDF válido, com metadados, várias páginas e uma imagem por foto disponível", async () => {
    const photos = [photo("DOC_VEICULO", 1), photo("EXT_FRENTE_COMPLETA", 2), photo("AVARIA", 3), photo("AVARIA", 4)];
    const image = await jpeg("#884422");
    const images = new Map(photos.map((entry, index) => [entry.id, index === 3 ? null : image] as const));
    const pdf = await renderReportPdf(buildInspectionReportDefinition(data({ photos }), images, new Date("2026-12-22T18:45:00.000Z")));
    expect(pdf.subarray(0, 5).toString()).toBe("%PDF-");
    expect(pdf.subarray(-6).toString()).toMatch(/%%EOF/);
    const document = await PDFDocument.load(pdf);
    expect(document.getPageCount()).toBeGreaterThanOrEqual(3);
    expect(document.getTitle()).toBe("Relatório de vistoria nº 42");
    expect(document.getAuthor()).toBe("Torres Vistoria");
    expect(pdf.toString("latin1").match(/\/Subtype \/Image/g)).toHaveLength(3); // uma por foto disponível; a indisponível vira aviso
    expect(pdf.toString("latin1")).not.toContain(ids.inspection);
  });

  it("vistoria sem fotos e sem respostas: PDF menor, sem imagens", async () => {
    const pdf = await renderReportPdf(
      buildInspectionReportDefinition(data({ checklist: { categories: empty, summary: summaryOf(empty) }, inspection: inspection({ status: "DRAFT" }) }), new Map(), new Date()),
    );
    const document = await PDFDocument.load(pdf);
    expect(document.getPageCount()).toBe(1);
    expect(pdf.toString("latin1")).not.toContain("/Subtype /Image");
  });

  it("muitas fotos: uma imagem embutida por foto, paginação crescente", async () => {
    const photos = Array.from({ length: 12 }, (_, index) => photo("AVARIA", index));
    const images = new Map(await Promise.all(photos.map(async (entry, index) => [entry.id, await jpeg(`#${(index * 20 + 16).toString(16).padStart(2, "0")}4466`)] as const)));
    const pdf = await renderReportPdf(buildInspectionReportDefinition(data({ photos }), images, new Date()));
    expect(pdf.toString("latin1").match(/\/Subtype \/Image/g)).toHaveLength(12);
    expect((await PDFDocument.load(pdf)).getPageCount()).toBeGreaterThanOrEqual(4);
  });

  it("imagens: WebP vira JPEG reduzido (lado maior até 1000 px); arquivo ilegível é recusado", async () => {
    const prepared = await prepareReportImage(await sharp({ create: { width: 3000, height: 1500, channels: 4, background: "#00000000" } }).webp().toBuffer());
    expect(prepared.dataUrl.startsWith("data:image/jpeg;base64,")).toBe(true);
    expect([prepared.width, prepared.height]).toEqual([REPORT_IMAGE_MAX_SIDE, 500]);
    const small = await prepareReportImage(await sharp({ create: { width: 40, height: 30, channels: 3, background: "#123456" } }).png().toBuffer());
    expect([small.width, small.height]).toEqual([40, 30]);
    await expect(prepareReportImage(Buffer.from("não é imagem"))).rejects.toThrow();
  });
});
