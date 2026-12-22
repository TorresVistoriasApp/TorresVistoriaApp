import type { Content, ContentStack, ContentTable, TDocumentDefinitions, TableCell } from "pdfmake/interfaces.js";
import type { ChecklistSummary } from "../checklist/checklist-input.ts";
import type { ChecklistCategoryView } from "../checklist/checklist-service.ts";
import type { InspectionView } from "../inspections/inspection-repository.ts";
import { PHOTO_CATALOG, photoCategoryOf } from "../photos/photo-catalog.ts";

/**
 * Definição do relatório em PDF da vistoria (P1.6.9): função PURA (sem banco, rede ou relógio) que transforma os
 * dados lidos no escopo da sessão numa definição do pdfmake. O renderizador (report-renderer.ts) só a imprime.
 *
 * Regras:
 * - só o que está registrado: campo vazio aparece como "Não informado"; nada é deduzido;
 * - dados completos, como no laudo (política de PII do projeto: nível "completo" só no PDF);
 * - nenhum identificador interno (empresa, conta, vistoria, foto, chave do objeto) entra no documento;
 * - texto só com os caracteres da fonte padrão do PDF (WinAnsi): emojis e símbolos fora dela são removidos;
 * - relatório INFORMATIVO: o backend ainda não tem laudo oficial, e o rodapé diz isso.
 */

export const REPORT_COLOR = Object.freeze({
  navy: "#020f2f",
  orange: "#ea580c",
  text: "#0f172a",
  muted: "#64748b",
  border: "#e2e8f0",
  surface: "#f1f5f9",
  success: "#16a34a",
  danger: "#dc2626",
  warningSoft: "#fef3c7",
  warning: "#92400e",
});

export const REPORT_FONT = "Helvetica";
export const NOT_INFORMED = "Não informado";
export const REPORT_DISCLAIMER = "Relatório informativo gerado pelo Torres Vistorias. Não substitui o laudo oficial.";

export interface ReportImage {
  /** `data:image/jpeg;base64,...` preparado pela API (nunca caminho de arquivo ou URL). */
  dataUrl: string;
  width: number;
  height: number;
}

export interface ReportPhotoEntry {
  id: string;
  category: string;
  createdAt: string;
}

export interface InspectionReportData {
  companyName: string | null;
  inspection: InspectionView;
  inspectionTypeName: string | null;
  checklist: { categories: readonly ChecklistCategoryView[]; summary: ChecklistSummary };
  photos: readonly ReportPhotoEntry[];
  /** Avaliação técnica (P1.6.10). Ausente: a seção não aparece (relatório informativo da P1.6.9). */
  assessment?: { opinion: string | null; technicalNotes: string | null };
}

/** Identificação do laudo oficial (P1.6.10). Presente: o documento é o LAUDO, não o relatório informativo. */
export interface LaudoIdentity {
  laudoNumber: string;
  verificationCode: string;
  contentDigest: string;
  issuedAt: Date;
}

export const OPINION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  APROVADO: "Aprovado",
  APROVADO_COM_OBSERVACOES: "Aprovado com observações",
  REPROVADO: "Reprovado",
});
const OPINION_COLOR: Readonly<Record<string, string>> = { APROVADO: "#16a34a", APROVADO_COM_OBSERVACOES: "#92400e", REPROVADO: "#dc2626" };

export const STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({ DRAFT: "Rascunho", COMPLETED: "Concluída", ARCHIVED: "Arquivada" });
export const SITUATION_LABELS: Readonly<Record<string, string>> = Object.freeze({
  PARTICULAR: "Particular",
  LOJA: "Loja / revenda",
  LEILAO: "Leilão",
  RECUPERADO: "Recuperado",
  SINISTRADO: "Sinistrado",
  ALIENADO: "Alienado",
});
export const CHECKLIST_STATUS_LABELS: Readonly<Record<string, string>> = Object.freeze({
  PENDENTE: "Pendente",
  CONFORME: "Conforme",
  NAO_CONFORME: "Não conforme",
  NA: "Não se aplica",
});

// ---------------------------------------------------------------------------
// Texto
// ---------------------------------------------------------------------------

/** Caracteres de 0x80 a 0x9F do WinAnsi (os demais são ASCII imprimível e Latin-1 de 0xA0 a 0xFF). */
const WIN_ANSI_EXTRA = new Set("€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ");

function isWinAnsi(char: string): boolean {
  const code = char.codePointAt(0)!;
  return (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff) || WIN_ANSI_EXTRA.has(char);
}

/**
 * Texto que a fonte padrão do PDF consegue mostrar. Quebras de linha ficam; outros controles viram espaço; letra
 * fora do WinAnsi perde o acento (ő → o) se der; o resto (emojis, símbolos, ideogramas) é removido.
 */
export function pdfText(value: string): string {
  let out = "";
  for (const char of value.normalize("NFC")) {
    if (char === "\n") out += "\n";
    else if (/[\p{Cc}\p{Zl}\p{Zp}]/u.test(char)) out += " ";
    else if (/\s/u.test(char) && char !== " ") out += " ";
    else if (isWinAnsi(char)) out += char;
    else {
      const base = char.normalize("NFD").replace(/\p{M}/gu, "");
      if (base !== "" && [...base].every(isWinAnsi)) out += base;
    }
  }
  return out
    .replace(/[^\S\n]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim();
}

/** Valor registrado ou "Não informado" (texto vazio também conta como ausente). */
export function shown(value: string | number | null | undefined, format: (value: string) => string = (text) => text): string {
  if (value === null || value === undefined) return NOT_INFORMED;
  const text = pdfText(format(String(value)));
  return text === "" ? NOT_INFORMED : text;
}

/** "1 foto" / "3 fotos". */
export function plural(count: number, singular: string, pluralForm: string): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

/** AAAA-MM-DD → DD/MM/AAAA (data civil: sem fuso). */
export function formatDate(value: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : value;
}

/** HH:MM[:SS] → HH:MM. */
export function formatTime(value: string): string {
  const match = /^(\d{2}):(\d{2})/.exec(value);
  return match ? `${match[1]}:${match[2]}` : value;
}

/** Instante → DD/MM/AAAA HH:MM no horário de Brasília. */
export function formatDateTime(value: string | Date): string {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
      .formatToParts(date)
      .map((part) => [part.type, part.value]),
  );
  return `${parts.day}/${parts.month}/${parts.year} ${parts.hour}:${parts.minute}`;
}

/** 12345 → "12.345 km". */
export function formatMileage(value: number): string {
  return `${String(Math.trunc(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ".")} km`;
}

// ---------------------------------------------------------------------------
// Blocos
// ---------------------------------------------------------------------------

function sectionTitle(text: string, options: { pageBreak?: "before" } = {}): Content {
  return {
    ...(options.pageBreak ? { pageBreak: options.pageBreak } : {}),
    margin: [0, 18, 0, 8],
    columns: [
      { width: 4, canvas: [{ type: "rect", x: 0, y: 1, w: 4, h: 13, color: REPORT_COLOR.orange }] },
      { width: "*", text: pdfText(text), style: "sectionTitle", margin: [6, 0, 0, 0] },
    ],
  } as Content;
}

const lightLayout = {
  hLineWidth: (index: number, node: { table: { body: unknown[] } }) => (index === 0 || index === node.table.body.length ? 0 : 0.5),
  vLineWidth: () => 0,
  hLineColor: () => REPORT_COLOR.border,
  paddingTop: () => 4,
  paddingBottom: () => 4,
  paddingLeft: () => 4,
  paddingRight: () => 4,
};

/** Grade de campos: rótulo e valor, dois pares por linha. */
function fieldGrid(fields: ReadonlyArray<readonly [string, string]>): Content {
  const body: TableCell[][] = [];
  for (let index = 0; index < fields.length; index += 2) {
    const row: TableCell[] = [];
    for (const field of [fields[index], fields[index + 1]]) {
      if (field) {
        row.push({ text: pdfText(field[0]), style: "label" });
        row.push({ text: field[1], style: field[1] === NOT_INFORMED ? "missing" : "value" });
      } else {
        row.push({ text: "" }, { text: "" });
      }
    }
    body.push(row);
  }
  return { table: { widths: [95, "*", 95, "*"], body }, layout: lightLayout } as ContentTable;
}

function identificationFields(data: InspectionReportData): Array<[string, string]> {
  const { inspection } = data;
  return [
    ["Número", String(inspection.number)],
    ["Status", shown(STATUS_LABELS[inspection.status] ?? inspection.status)],
    ["Tipo de vistoria", inspection.inspectionTypeId === null ? NOT_INFORMED : shown(data.inspectionTypeName ?? "Tipo indisponível")],
    ["Situação do veículo", shown(inspection.situation, (value) => SITUATION_LABELS[value] ?? value)],
    ["Data da vistoria", shown(inspection.inspectionDate, formatDate)],
    ["Hora da vistoria", shown(inspection.inspectionTime, formatTime)],
    ["Local", shown(inspection.location)],
    ["Empresa", shown(data.companyName)],
    ["Criada em", formatDateTime(inspection.createdAt)],
    ["Atualizada em", formatDateTime(inspection.updatedAt)],
  ];
}

function vehicleFields(inspection: InspectionView): Array<[string, string]> {
  return [
    ["Placa", shown(inspection.plate)],
    ["Chassi", shown(inspection.chassis)],
    ["Renavam", shown(inspection.renavam)],
    ["Marca", shown(inspection.brand)],
    ["Modelo", shown(inspection.model)],
    ["Versão", shown(inspection.version)],
    ["Cor", shown(inspection.color)],
    ["Combustível", shown(inspection.fuel)],
    ["Ano de fabricação", shown(inspection.manufactureYear)],
    ["Ano do modelo", shown(inspection.modelYear)],
    ["Quilometragem", inspection.mileage === null ? NOT_INFORMED : formatMileage(inspection.mileage)],
  ];
}

function clientFields(inspection: InspectionView): Array<[string, string]> {
  return [
    ["Nome", shown(inspection.clientName)],
    ["CPF/CNPJ", shown(inspection.clientDocument)],
    ["Telefone", shown(inspection.clientPhone)],
    ["E-mail", shown(inspection.clientEmail)],
  ];
}

const STATUS_COLOR: Readonly<Record<string, string>> = { CONFORME: REPORT_COLOR.success, NAO_CONFORME: REPORT_COLOR.danger };

function checklistContent(checklist: InspectionReportData["checklist"]): Content[] {
  const { summary } = checklist;
  const answered = summary.total - summary.pending;
  const content: Content[] = [
    {
      text: [
        { text: `${summary.total} itens`, bold: true },
        `   Conformes: ${summary.conforme}   Não conformes: ${summary.naoConforme}   Não se aplica: ${summary.naoAplicavel}   Pendentes: ${summary.pending}`,
      ],
      style: "summary",
    },
  ];
  if (answered === 0) {
    content.push({ text: "Nenhum item do checklist foi respondido.", style: "missing", margin: [0, 6, 0, 0] });
    return content;
  }
  if (summary.missingNotes > 0) {
    content.push({ text: `${plural(summary.missingNotes, "item não conforme", "itens não conformes")} sem observação registrada.`, style: "note", margin: [0, 4, 0, 0] });
  }
  for (const category of checklist.categories) {
    const body: TableCell[][] = [
      [
        { text: "Item", style: "tableHeader" },
        { text: "Resultado", style: "tableHeader" },
        { text: "Observação", style: "tableHeader" },
      ],
      ...category.items.map((item): TableCell[] => [
        { text: pdfText(item.name), style: "cell" },
        { text: CHECKLIST_STATUS_LABELS[item.status] ?? pdfText(item.status), style: "cell", bold: item.status !== "PENDENTE", color: STATUS_COLOR[item.status] ?? REPORT_COLOR.muted },
        item.notes && pdfText(item.notes) !== "" ? { text: pdfText(item.notes), style: "cell" } : { text: "-", style: "cell", color: REPORT_COLOR.muted },
      ]),
    ];
    content.push({ text: pdfText(category.label), style: "subTitle", margin: [0, 10, 0, 4] });
    content.push({ table: { headerRows: 1, dontBreakRows: true, widths: ["*", 75, "*"], body }, layout: { ...lightLayout, fillColor: (row: number) => (row === 0 ? REPORT_COLOR.surface : null) } } as ContentTable);
  }
  return content;
}

const PHOTO_BOX = Object.freeze({ width: 245, height: 175 });

function photoCell(entry: ReportPhotoEntry, caption: string, image: ReportImage | null | undefined): ContentStack {
  const picture: Content = image
    ? { image: image.dataUrl, fit: [PHOTO_BOX.width, PHOTO_BOX.height], alignment: "left" }
    : {
        table: { widths: [Math.round((PHOTO_BOX.height * 4) / 3) - 10], heights: [PHOTO_BOX.height - 10], body: [[{ text: "Imagem indisponível no momento da geração", style: "missing", alignment: "center", margin: [0, PHOTO_BOX.height / 2 - 14, 0, 0] }]] },
        layout: { hLineColor: () => REPORT_COLOR.border, vLineColor: () => REPORT_COLOR.border, fillColor: () => REPORT_COLOR.surface },
      };
  return {
    stack: [picture, { text: pdfText(caption), style: "caption", margin: [0, 4, 0, 0] }, { text: `Registrada em ${formatDateTime(entry.createdAt)}`, style: "small" }],
    margin: [0, 0, 0, 12],
  } as ContentStack;
}

/** Fotos na ordem do catálogo (seção, categoria) e, dentro da categoria, na ordem de envio. */
export function groupReportPhotos(photos: readonly ReportPhotoEntry[]): Array<{ title: string; items: Array<{ entry: ReportPhotoEntry; caption: string }> }> {
  const groups: Array<{ title: string; items: Array<{ entry: ReportPhotoEntry; caption: string }> }> = [];
  for (const section of PHOTO_CATALOG) {
    const items: Array<{ entry: ReportPhotoEntry; caption: string }> = [];
    for (const category of section.categories) {
      const own = photos.filter((photo) => photo.category === category.key);
      own.forEach((entry, index) => items.push({ entry, caption: own.length > 1 ? `${category.name} (${index + 1} de ${own.length})` : category.name }));
    }
    if (items.length > 0) groups.push({ title: section.name, items });
  }
  const others = photos.filter((photo) => !photoCategoryOf(photo.category));
  if (others.length > 0) groups.push({ title: "Outros registros", items: others.map((entry) => ({ entry, caption: "Registro sem categoria do catálogo" })) });
  return groups;
}

function photosContent(photos: readonly ReportPhotoEntry[], images: ReadonlyMap<string, ReportImage | null>): Content[] {
  if (photos.length === 0) return [{ text: "Nenhuma fotografia registrada nesta vistoria.", style: "missing" }];
  const unavailable = photos.filter((photo) => !images.get(photo.id)).length;
  const content: Content[] = [
    {
      text: `${plural(photos.length, "fotografia registrada", "fotografias registradas")}${unavailable > 0 ? `; ${plural(unavailable, "indisponível", "indisponíveis")} no momento da geração deste relatório` : ""}.`,
      style: "summary",
      margin: [0, 0, 0, 6],
    },
  ];
  for (const group of groupReportPhotos(photos)) {
    for (let index = 0; index < group.items.length; index += 2) {
      const pair = group.items.slice(index, index + 2);
      const row = { columns: pair.map(({ entry, caption }) => ({ width: PHOTO_BOX.width, ...photoCell(entry, caption, images.get(entry.id)) })), columnGap: 25 };
      // O título da seção vai junto com a primeira linha de fotos (nunca sozinho no pé da página).
      content.push({
        unbreakable: true,
        stack: index === 0 ? [{ text: pdfText(group.title), style: "subTitle", margin: [0, 8, 0, 6] }, row] : [row],
      } as Content);
    }
  }
  return content;
}

// ---------------------------------------------------------------------------
// Documento
// ---------------------------------------------------------------------------

function assessmentContent(assessment: NonNullable<InspectionReportData["assessment"]>): Content[] {
  const opinion = assessment.opinion ? (OPINION_LABELS[assessment.opinion] ?? pdfText(assessment.opinion)) : NOT_INFORMED;
  const notes = assessment.technicalNotes ? pdfText(assessment.technicalNotes) : "";
  return [
    {
      table: {
        widths: [95, "*"],
        body: [
          [{ text: "Parecer técnico", style: "label" }, { text: opinion, style: opinion === NOT_INFORMED ? "missing" : "value", color: (assessment.opinion && OPINION_COLOR[assessment.opinion]) || undefined }],
          [{ text: "Observações técnicas", style: "label" }, notes ? { text: notes, style: "cell" } : { text: NOT_INFORMED, style: "missing" }],
        ],
      },
      layout: lightLayout,
    } as ContentTable,
  ];
}

function authenticityContent(laudo: LaudoIdentity): Content[] {
  return [
    fieldGrid([
      ["Número do laudo", pdfText(laudo.laudoNumber)],
      ["Código de verificação", pdfText(laudo.verificationCode)],
      ["Emitido em", `${formatDateTime(laudo.issuedAt)} (horário de Brasília)`],
    ]),
    { text: "Digest do conteúdo (SHA-256)", style: "label", margin: [4, 6, 0, 0] },
    { text: laudo.contentDigest, style: "cell", margin: [4, 1, 0, 0] },
    {
      text: "O código de verificação e o digest identificam este laudo e o conteúdo da vistoria registrado no Torres Vistorias no momento da emissão.",
      style: "small",
      margin: [4, 8, 0, 0],
    },
  ];
}

export function buildInspectionReportDefinition(
  data: InspectionReportData,
  images: ReadonlyMap<string, ReportImage | null>,
  generatedAt: Date,
  laudo?: LaudoIdentity,
): TDocumentDefinitions {
  const { inspection } = data;
  const kind = laudo ? "Laudo de vistoria" : "Relatório de vistoria";
  const title = laudo ? `Laudo nº ${pdfText(laudo.laudoNumber)}` : `Relatório de vistoria nº ${inspection.number}`;
  const generated = formatDateTime(laudo ? laudo.issuedAt : generatedAt);
  const status = STATUS_LABELS[inspection.status] ?? pdfText(inspection.status);
  const content: Content[] = [
    { text: kind, style: "title" },
    {
      text: `${laudo ? `Laudo nº ${pdfText(laudo.laudoNumber)}  |  ` : ""}Vistoria nº ${inspection.number}  |  ${status}${inspection.plate ? `  |  Placa ${pdfText(inspection.plate)}` : ""}`,
      style: "subtitle",
      margin: [0, 2, 0, 0],
    },
  ];
  if (inspection.status === "DRAFT" && !laudo) {
    content.push({
      table: { widths: ["*"], body: [[{ text: "Vistoria em rascunho: os dados podem mudar até a conclusão.", style: "banner" }]] },
      layout: { hLineWidth: () => 0, vLineWidth: () => 0, fillColor: () => REPORT_COLOR.warningSoft, paddingTop: () => 6, paddingBottom: () => 6, paddingLeft: () => 8 },
      margin: [0, 10, 0, 0],
    } as ContentTable);
  }
  content.push(sectionTitle("Identificação da vistoria"), fieldGrid(identificationFields(data)));
  content.push(sectionTitle("Veículo"), fieldGrid(vehicleFields(inspection)));
  content.push(sectionTitle("Cliente"), fieldGrid(clientFields(inspection)));
  content.push(sectionTitle("Checklist"), ...checklistContent(data.checklist));
  if (data.assessment) content.push(sectionTitle("Avaliação técnica"), ...assessmentContent(data.assessment));
  content.push(sectionTitle("Registros fotográficos", data.photos.length > 0 ? { pageBreak: "before" } : {}), ...photosContent(data.photos, images));
  if (laudo) content.push(sectionTitle("Autenticidade"), ...authenticityContent(laudo));

  const company = data.companyName ? pdfText(data.companyName) : "";
  return {
    pageSize: "A4",
    pageMargins: [40, 78, 40, 58],
    info: {
      title: laudo ? `Laudo de vistoria nº ${inspection.number}` : title,
      author: "Torres Vistorias",
      subject: kind,
      creator: "Torres Vistorias",
      producer: "Torres Vistorias",
      creationDate: generatedAt,
    },
    header: () =>
      ({
        margin: [40, 24, 40, 0],
        stack: [
          {
            columns: [
              { width: "*", stack: [{ text: "TORRES VISTORIAS", style: "brand" }, ...(company ? [{ text: company, style: "small" }] : [])] },
              { width: "auto", stack: [{ text: title, style: "headerTitle", alignment: "right" }, { text: inspection.plate ? `Placa ${pdfText(inspection.plate)}` : " ", style: "small", alignment: "right" }] },
            ],
          },
          { canvas: [{ type: "line", x1: 0, y1: 6, x2: 515, y2: 6, lineWidth: 1.5, lineColor: REPORT_COLOR.orange }] },
        ],
      }) as Content,
    footer: (currentPage: number, pageCount: number) =>
      ({
        margin: [40, 14, 40, 0],
        columns: [
          {
            width: "*",
            stack: laudo
              ? [{ text: `Emitido em ${generated} (horário de Brasília)`, style: "small" }, { text: `Código de verificação: ${pdfText(laudo.verificationCode)}`, style: "small" }]
              : [{ text: `Gerado em ${generated} (horário de Brasília)`, style: "small" }, { text: REPORT_DISCLAIMER, style: "small" }],
          },
          { width: "auto", text: `Página ${currentPage} de ${pageCount}`, style: "small", alignment: "right" },
        ],
      }) as Content,
    content,
    defaultStyle: { font: REPORT_FONT, fontSize: 9, color: REPORT_COLOR.text, lineHeight: 1.15 },
    styles: {
      brand: { fontSize: 11, bold: true, color: REPORT_COLOR.navy, characterSpacing: 1 },
      headerTitle: { fontSize: 10, bold: true, color: REPORT_COLOR.navy },
      title: { fontSize: 20, bold: true, color: REPORT_COLOR.navy },
      subtitle: { fontSize: 11, color: REPORT_COLOR.muted },
      sectionTitle: { fontSize: 12, bold: true, color: REPORT_COLOR.navy },
      subTitle: { fontSize: 10, bold: true, color: REPORT_COLOR.navy },
      label: { fontSize: 8, color: REPORT_COLOR.muted },
      value: { fontSize: 9, bold: true },
      missing: { fontSize: 9, italics: true, color: REPORT_COLOR.muted },
      summary: { fontSize: 9, color: REPORT_COLOR.text },
      note: { fontSize: 8.5, color: REPORT_COLOR.danger },
      tableHeader: { fontSize: 8, bold: true, color: REPORT_COLOR.muted },
      cell: { fontSize: 8.5 },
      caption: { fontSize: 8.5, bold: true },
      small: { fontSize: 7.5, color: REPORT_COLOR.muted },
      banner: { fontSize: 9, bold: true, color: REPORT_COLOR.warning },
    },
  };
}
