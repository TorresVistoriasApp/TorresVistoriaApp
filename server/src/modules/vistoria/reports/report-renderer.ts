import PdfPrinter from "pdfmake";
import type { TDocumentDefinitions } from "pdfmake/interfaces.js";
import sharp from "sharp";
import type { ReportImage } from "./report-document.ts";

/**
 * Impressão do relatório (P1.6.9), no servidor.
 *
 * - pdfmake/pdfkit com as fontes PADRÃO do PDF (Helvetica): nada é lido do disco nem da rede, e o texto já chega
 *   filtrado para o WinAnsi (report-document.ts);
 * - imagens só como `data:image/jpeg;base64` preparadas aqui (nunca caminho ou URL: o pdfkit leria arquivos);
 * - fotos reduzidas (lado maior até 1000 px) e regravadas em JPEG: o pdfkit não embute WebP, e o PDF fica leve.
 *   A regravação também descarta qualquer metadado do arquivo original.
 */

const FONTS = Object.freeze({
  Helvetica: { normal: "Helvetica", bold: "Helvetica-Bold", italics: "Helvetica-Oblique", bolditalics: "Helvetica-BoldOblique" },
});

/** Lado maior da foto no PDF e qualidade do JPEG. */
export const REPORT_IMAGE_MAX_SIDE = 1000;
export const REPORT_IMAGE_QUALITY = 72;
/** Mesmo limite de dimensões aceito no envio (8192 × 8192). */
const MAX_INPUT_PIXELS = 8192 * 8192;

export function renderReportPdf(definition: TDocumentDefinitions): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    try {
      const document = new PdfPrinter(FONTS).createPdfKitDocument(definition);
      const chunks: Buffer[] = [];
      document.on("data", (chunk: Buffer) => chunks.push(chunk));
      document.on("end", () => resolve(Buffer.concat(chunks)));
      document.on("error", reject);
      document.end();
    } catch (error) {
      reject(error);
    }
  });
}

export async function prepareReportImage(bytes: Buffer): Promise<ReportImage> {
  const { data, info } = await sharp(bytes, { limitInputPixels: MAX_INPUT_PIXELS, failOn: "error" })
    .rotate()
    .resize({ width: REPORT_IMAGE_MAX_SIDE, height: REPORT_IMAGE_MAX_SIDE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: REPORT_IMAGE_QUALITY })
    .toBuffer({ resolveWithObject: true });
  return { dataUrl: `data:image/jpeg;base64,${data.toString("base64")}`, width: info.width, height: info.height };
}
