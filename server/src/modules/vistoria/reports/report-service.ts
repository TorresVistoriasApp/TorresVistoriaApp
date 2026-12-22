import { createHash } from "node:crypto";
import type { TDocumentDefinitions } from "pdfmake/interfaces.js";
import type { Database } from "../../../infra/database/postgres.ts";
import { photoObjectKey, PhotoStorageError, type PhotoStorage } from "../../../infra/storage/photo-storage.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import type { TenantScope } from "../../auth/tenant-scope.ts";
import { withTenantTransaction } from "../../auth/tenant-transaction.ts";
import { listChecklistItems } from "../checklist/checklist-repository.ts";
import { buildCategories, summaryOf } from "../checklist/checklist-service.ts";
import { findInspectionById } from "../inspections/inspection-repository.ts";
import { inspectionNotFound } from "../inspections/inspection-service.ts";
import { buildInspectionReportDefinition, type InspectionReportData, type ReportImage } from "./report-document.ts";
import { prepareReportImage, renderReportPdf } from "./report-renderer.ts";
import { findReportInspectionTypeName, findReportTenantName, listReportPhotos, type ReportPhoto } from "./report-repository.ts";

/**
 * Relatório em PDF da vistoria (P1.6.9), gerado sob demanda pela API, sempre no escopo da sessão (empresa;
 * responsável para quem não é SUPER_ADMIN). Nada é gravado: o PDF vai direto na resposta.
 *
 * 1. Uma transação no escopo, só com leituras: vistoria (fora do escopo, excluída ou inexistente → 404, como no
 *    detalhe), nome da empresa, nome do tipo, checklist (catálogo + respostas) e fotos armazenadas e vigentes.
 * 2. Fora da transação, as fotos vêm do armazenamento privado pela API, conferidas como na leitura de uma foto
 *    (chave da própria empresa/vistoria/foto, tamanho e SHA-256 iguais ao registro) e reduzidas para o PDF. Foto
 *    que não vier (armazenamento fora, ausente, corrompida, ilegível) vira "Imagem indisponível" no relatório; o
 *    log registra só o código, o motivo e o id da foto (que a higienização dos logs da API mascara).
 * 3. A definição é montada (report-document.ts) e impressa (report-renderer.ts). Falha aqui → 500
 *    REPORT_GENERATION_FAILED, sem detalhes.
 *
 * Proteção do processo: no máximo `maxConcurrent` gerações ao mesmo tempo e `maxQueued` na fila; além disso, 503
 * REPORT_BUSY. Tempo esgotado (sinal da requisição) interrompe a busca das fotos.
 */

export interface InspectionReportFile {
  fileName: string;
  pdf: Buffer;
  photos: { total: number; unavailable: number };
}

export interface InspectionReportService {
  generate(scope: TenantScope, inspectionId: string, options?: { signal?: AbortSignal }): Promise<InspectionReportFile>;
}

export interface InspectionReportLogger {
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export const reportBusy = () => new HttpError(503, "REPORT_BUSY", "Muitos relatórios sendo gerados agora. Tente novamente em instantes.");
export const reportGenerationFailed = () => new HttpError(500, "REPORT_GENERATION_FAILED", "Não foi possível gerar o relatório. Tente novamente.");

export interface ReportLimits {
  /** Gerações ao mesmo tempo no processo. */
  maxConcurrent: number;
  /** Gerações esperando vaga; além disso, 503 REPORT_BUSY. */
  maxQueued: number;
  /** Fotos buscadas e reduzidas ao mesmo tempo numa geração. */
  imageConcurrency: number;
}

export const REPORT_LIMITS: Readonly<ReportLimits> = Object.freeze({ maxConcurrent: 2, maxQueued: 4, imageConcurrency: 4 });

export interface InspectionReportServiceOptions {
  db: Pick<Database, "transaction">;
  /** `null` sem armazenamento configurado: o relatório sai com as fotos marcadas como indisponíveis. */
  storage: PhotoStorage | null;
  logger?: InspectionReportLogger;
  now?: () => Date;
  /** Substituíveis nos testes. */
  render?: (definition: TDocumentDefinitions) => Promise<Buffer>;
  prepareImage?: (bytes: Buffer) => Promise<ReportImage>;
  limits?: Partial<ReportLimits>;
}

class AbortedError extends Error {}

/** Fila simples por processo: `maxConcurrent` em execução, `maxQueued` esperando. */
function createGate(maxConcurrent: number, maxQueued: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return {
    async enter(): Promise<void> {
      if (active < maxConcurrent) {
        active += 1;
        return;
      }
      if (waiting.length >= maxQueued) throw reportBusy();
      await new Promise<void>((resolve) => waiting.push(resolve));
    },
    leave(): void {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    },
  };
}

export function createInspectionReportService(options: InspectionReportServiceOptions): InspectionReportService {
  const logger = options.logger ?? { warn: () => undefined, error: () => undefined };
  const now = options.now ?? (() => new Date());
  const render = options.render ?? renderReportPdf;
  const prepareImage = options.prepareImage ?? prepareReportImage;
  const limits = { ...REPORT_LIMITS, ...options.limits };
  const gate = createGate(limits.maxConcurrent, limits.maxQueued);

  async function loadImage(scope: TenantScope, inspectionId: string, photo: ReportPhoto): Promise<ReportImage | null> {
    const unavailable = (reason: string) => {
      logger.warn({ code: "REPORT_PHOTO_UNAVAILABLE", photoId: photo.id, reason }, "foto fora do relatório");
      return null;
    };
    if (!options.storage) return unavailable("storage_not_configured");
    // Defensivo (o banco já garante): só a chave da própria empresa, vistoria e foto.
    if (photo.objectKey !== photoObjectKey(scope.tenantId, inspectionId, photo.id)) return unavailable("invalid_key");
    let bytes: Buffer;
    try {
      bytes = await options.storage.get(photo.objectKey);
    } catch (error) {
      return unavailable(error instanceof PhotoStorageError ? error.code : "unexpected");
    }
    if (bytes.length !== photo.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== photo.sha256) return unavailable("integrity");
    try {
      return await prepareImage(bytes);
    } catch {
      return unavailable("unreadable");
    }
  }

  async function loadImages(scope: TenantScope, inspectionId: string, photos: readonly ReportPhoto[], signal?: AbortSignal) {
    const images = new Map<string, ReportImage | null>();
    let next = 0;
    const worker = async () => {
      while (next < photos.length) {
        if (signal?.aborted) throw new AbortedError();
        const photo = photos[next]!;
        next += 1;
        images.set(photo.id, await loadImage(scope, inspectionId, photo));
      }
    };
    await Promise.all(Array.from({ length: Math.min(limits.imageConcurrency, photos.length) }, worker));
    return images;
  }

  return {
    async generate(scope, inspectionId, { signal } = {}) {
      await gate.enter();
      try {
        const loaded = await withTenantTransaction(options.db, scope, async (tx) => {
          const inspection = await findInspectionById(tx, inspectionId);
          if (!inspection) throw inspectionNotFound();
          const categories = buildCategories(await listChecklistItems(tx, inspection.id));
          return {
            inspection,
            companyName: await findReportTenantName(tx),
            inspectionTypeName: await findReportInspectionTypeName(tx, inspection.inspectionTypeId),
            checklist: { categories, summary: summaryOf(categories) },
            photos: await listReportPhotos(tx, inspection.id),
          };
        });
        let images: Map<string, ReportImage | null>;
        try {
          images = await loadImages(scope, loaded.inspection.id, loaded.photos, signal);
        } catch (error) {
          if (error instanceof AbortedError) throw new HttpError(503, "REPORT_TIMEOUT", "O relatório demorou demais para ser gerado. Tente novamente.");
          throw error;
        }
        const data: InspectionReportData = {
          companyName: loaded.companyName,
          inspection: loaded.inspection,
          inspectionTypeName: loaded.inspectionTypeName,
          checklist: loaded.checklist,
          photos: loaded.photos.map(({ id, category, createdAt }) => ({ id, category, createdAt })),
        };
        let pdf: Buffer;
        try {
          pdf = await render(buildInspectionReportDefinition(data, images, now()));
        } catch {
          logger.error({ code: "REPORT_RENDER_FAILED" }, "relatório da vistoria não gerado");
          throw reportGenerationFailed();
        }
        const unavailable = loaded.photos.filter((photo) => !images.get(photo.id)).length;
        return { fileName: `relatorio-vistoria-${loaded.inspection.number}.pdf`, pdf, photos: { total: loaded.photos.length, unavailable } };
      } finally {
        gate.leave();
      }
    },
  };
}
