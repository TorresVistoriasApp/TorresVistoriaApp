import { createHash, randomUUID } from "node:crypto";
import type { TDocumentDefinitions } from "pdfmake/interfaces.js";
import type { Database } from "../../../infra/database/postgres.ts";
import { PhotoStorageError, type PhotoStorage } from "../../../infra/storage/photo-storage.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import type { TenantScope } from "../../auth/tenant-scope.ts";
import { withTenantTransaction, type TenantTransaction } from "../../auth/tenant-transaction.ts";
import { listChecklistItems } from "../checklist/checklist-repository.ts";
import { buildCategories, summaryOf } from "../checklist/checklist-service.ts";
import { completeDraft, findInspectionById, insertInspectionEvent, lockInspection, type InspectionView } from "../inspections/inspection-repository.ts";
import { inspectionInvalidState, inspectionNotFound, inspectionVersionConflict } from "../inspections/inspection-service.ts";
import { buildInspectionReportDefinition, type ReportImage } from "../reports/report-document.ts";
import { createGenerationGate, ImageLoadAbortedError, loadReportImages } from "../reports/report-images.ts";
import { prepareReportImage, renderReportPdf } from "../reports/report-renderer.ts";
import { findReportInspectionTypeName, findReportTenantName, listReportPhotos } from "../reports/report-repository.ts";
import type { SaveAssessmentInput } from "./assessment-input.ts";
import { findAssessment, findLaudo, insertAssessment, insertLaudo, transactionNow, updateAssessment, type LaudoView, type StoredAssessment } from "./laudo-repository.ts";
import {
  buildVerificationCode,
  completionRequirements,
  formatLaudoNumber,
  laudoContentDigest,
  laudoObjectKey,
  type CompletionRequirement,
} from "./laudo-requirements.ts";

/**
 * Laudo e conclusão da vistoria (P1.6.10), sempre no escopo da sessão (empresa; responsável para quem não é
 * SUPER_ADMIN). A política das rotas é a das vistorias: SUPER_ADMIN e o INSPECTOR responsável.
 *
 * Avaliação técnica: gravação com a vistoria bloqueada, só rascunho, versão própria (409 sem sobrescrever).
 *
 * Conclusão — UMA transação, com a vistoria bloqueada do começo ao fim (checklist, fotos e avaliação também passam
 * por esse bloqueio para gravar, então nada muda enquanto o laudo é montado):
 * 1. vistoria no escopo (404), rascunho (409), versão esperada (409);
 * 2. requisitos (422 INSPECTION_INCOMPLETE, com a lista do que falta): campos obrigatórios, checklist completo,
 *    ao menos uma foto, parecer e observações técnicas;
 * 3. número (TV-AAAA-NNNNNN), código de verificação aleatório e digest do conteúdo;
 * 4. TODAS as fotos vêm do armazenamento, conferidas (sem foto faltando no laudo oficial: 503
 *    LAUDO_PHOTOS_UNAVAILABLE, nada concluído); o PDF é impresso;
 * 5. o PDF vai para o armazenamento privado (nunca sobrescreve);
 * 6. registro do laudo, DRAFT → COMPLETED (o gatilho do banco confere laudo, avaliação e foto) e evento `completed`.
 * Falha depois do passo 5: a transação é desfeita e o arquivo removido (nenhuma conclusão parcial; sem
 * armazenamento configurado, 503 antes de qualquer coisa).
 *
 * Download: o PDF GRAVADO (não um novo), conferido (tamanho e SHA-256) contra o registro.
 * Logs: só códigos e ids aleatórios; nunca chave do objeto, conteúdo ou dados da vistoria.
 */

export const inspectionIncomplete = (missing: readonly CompletionRequirement[]) =>
  new HttpError(
    422,
    "INSPECTION_INCOMPLETE",
    "A vistoria ainda não pode ser concluída.",
    missing.map((item) => ({ location: "body" as const, path: "/", rule: item.code, message: item.message })),
  );
export const laudoStorageUnavailable = () =>
  new HttpError(503, "LAUDO_STORAGE_UNAVAILABLE", "O armazenamento do laudo está indisponível. Nada foi concluído; tente novamente em instantes.");
export const laudoPhotosUnavailable = () =>
  new HttpError(503, "LAUDO_PHOTOS_UNAVAILABLE", "Alguma foto da vistoria não pôde ser lida agora. Nada foi concluído; tente novamente em instantes.");
export const laudoBusy = () => new HttpError(503, "LAUDO_BUSY", "Muitos laudos sendo emitidos agora. Tente novamente em instantes.");
export const laudoGenerationFailed = () => new HttpError(500, "LAUDO_GENERATION_FAILED", "Não foi possível emitir o laudo. Nada foi concluído; tente novamente.");
export const laudoNotFound = () => new HttpError(404, "LAUDO_NOT_FOUND", "Esta vistoria não tem laudo emitido.");
export const assessmentVersionConflict = () =>
  new HttpError(409, "ASSESSMENT_VERSION_CONFLICT", "A avaliação técnica foi alterada por outra operação. Recarregue e tente novamente.");

export interface AssessmentView {
  opinion: StoredAssessment["opinion"];
  technicalNotes: string | null;
  /** 0 = ainda não gravada. */
  rowVersion: number;
  updatedAt: string | null;
}

export interface LaudoOverview {
  inspectionId: string;
  status: string;
  /** Só rascunho recebe a avaliação técnica e pode ser concluído. */
  editable: boolean;
  assessment: AssessmentView;
  laudo: LaudoView | null;
  /** Só para rascunho: o que falta para concluir (vazio = pode concluir). */
  requirements: { ready: boolean; missing: CompletionRequirement[] };
}

export interface CompletedInspection {
  inspection: InspectionView;
  laudo: LaudoView;
}

export interface LaudoService {
  overview(scope: TenantScope, inspectionId: string): Promise<LaudoOverview>;
  saveAssessment(scope: TenantScope, inspectionId: string, input: SaveAssessmentInput): Promise<LaudoOverview>;
  complete(scope: TenantScope, inspectionId: string, rowVersion: number, options?: { signal?: AbortSignal }): Promise<CompletedInspection>;
  content(scope: TenantScope, inspectionId: string): Promise<{ laudo: LaudoView; fileName: string; pdf: Buffer }>;
}

export interface LaudoServiceLogger {
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
}

export interface LaudoServiceOptions {
  db: Pick<Database, "transaction">;
  /** `null` sem armazenamento configurado: nenhuma conclusão (503) e nenhum download. */
  storage: PhotoStorage | null;
  logger?: LaudoServiceLogger;
  /** Substituíveis nos testes. */
  render?: (definition: TDocumentDefinitions) => Promise<Buffer>;
  prepareImage?: (bytes: Buffer) => Promise<ReportImage>;
  verificationCode?: () => string;
  limits?: Partial<{ maxConcurrent: number; maxQueued: number; imageConcurrency: number }>;
}

const toAssessmentView = (assessment: StoredAssessment): AssessmentView => ({ ...assessment });
const laudoFileName = (inspection: Pick<InspectionView, "number">) => `laudo-vistoria-${inspection.number}.pdf`;

export function createLaudoService(options: LaudoServiceOptions): LaudoService {
  const { db } = options;
  const logger = options.logger ?? { warn: () => undefined, error: () => undefined };
  const render = options.render ?? renderReportPdf;
  const prepareImage = options.prepareImage ?? prepareReportImage;
  const verificationCode = options.verificationCode ?? (() => buildVerificationCode());
  const limits = { maxConcurrent: 2, maxQueued: 4, imageConcurrency: 4, ...options.limits };
  const gate = createGenerationGate(limits.maxConcurrent, limits.maxQueued, laudoBusy);

  /** Tudo o que a conclusão e a visão geral precisam, lido na transação do escopo. */
  async function snapshot(tx: TenantTransaction, inspection: InspectionView) {
    const categories = buildCategories(await listChecklistItems(tx, inspection.id));
    const assessment = await findAssessment(tx, inspection.id);
    const photos = await listReportPhotos(tx, inspection.id);
    const missing = completionRequirements({ inspection, assessment, checklist: summaryOf(categories), photoCount: photos.length });
    return { categories, assessment, photos, missing };
  }

  async function overviewIn(tx: TenantTransaction, inspection: InspectionView): Promise<LaudoOverview> {
    const stored = await findLaudo(tx, inspection.id);
    const editable = inspection.status === "DRAFT";
    const { assessment, missing } = await snapshot(tx, inspection);
    return {
      inspectionId: inspection.id,
      status: inspection.status,
      editable,
      assessment: toAssessmentView(assessment),
      laudo: stored?.laudo ?? null,
      requirements: editable ? { ready: missing.length === 0, missing } : { ready: false, missing: [] },
    };
  }

  return {
    overview(scope, inspectionId) {
      return withTenantTransaction(db, scope, async (tx) => {
        const inspection = await findInspectionById(tx, inspectionId);
        if (!inspection) throw inspectionNotFound();
        return overviewIn(tx, inspection);
      });
    },

    saveAssessment(scope, inspectionId, input) {
      return withTenantTransaction(db, scope, async (tx) => {
        const locked = await lockInspection(tx, inspectionId);
        if (!locked) throw inspectionNotFound();
        if (locked.view.status !== "DRAFT") throw inspectionInvalidState();
        const current = await findAssessment(tx, inspectionId);
        if (current.rowVersion !== input.rowVersion) throw assessmentVersionConflict();
        const unchanged = current.opinion === input.opinion && current.technicalNotes === input.technicalNotes;
        if (!unchanged) {
          const saved = current.rowVersion === 0 ? await insertAssessment(tx, inspectionId, input) : await updateAssessment(tx, inspectionId, input);
          if (!saved) throw assessmentVersionConflict(); // defensivo: a vistoria está bloqueada
        }
        return overviewIn(tx, locked.view);
      });
    },

    async complete(scope, inspectionId, rowVersion, { signal } = {}) {
      const storage = options.storage;
      if (!storage) throw laudoStorageUnavailable();
      await gate.enter();
      let storedKey: string | null = null;
      try {
        return await withTenantTransaction(db, scope, async (tx) => {
          const locked = await lockInspection(tx, inspectionId);
          if (!locked) throw inspectionNotFound();
          if (locked.view.status !== "DRAFT") throw inspectionInvalidState();
          if (locked.view.rowVersion !== rowVersion) throw inspectionVersionConflict();
          const inspection = locked.view;
          const { categories, assessment, photos, missing } = await snapshot(tx, inspection);
          if (missing.length > 0) throw inspectionIncomplete(missing);

          const issuedAt = await transactionNow(tx, inspection.id);
          const laudoId = randomUUID();
          const laudoNumber = formatLaudoNumber(inspection.number, issuedAt);
          const code = verificationCode();
          const inspectionTypeName = await findReportInspectionTypeName(tx, inspection.inspectionTypeId);
          const contentDigest = laudoContentDigest({ laudoNumber, verificationCode: code, inspectionTypeName, inspection, assessment, checklist: categories, photos });

          let failedPhotos = 0;
          let images: Map<string, ReportImage | null>;
          try {
            images = await loadReportImages({
              storage,
              tenantId: scope.tenantId,
              inspectionId: inspection.id,
              photos,
              prepareImage,
              concurrency: limits.imageConcurrency,
              ...(signal ? { signal } : {}),
              onUnavailable: (photo, reason) => {
                failedPhotos += 1;
                logger.warn({ code: "LAUDO_PHOTO_UNAVAILABLE", photoId: photo.id, reason }, "foto indisponível; laudo não emitido");
              },
            });
          } catch (error) {
            if (error instanceof ImageLoadAbortedError) throw new HttpError(503, "LAUDO_TIMEOUT", "A emissão do laudo demorou demais. Nada foi concluído; tente novamente.");
            throw error;
          }
          if (failedPhotos > 0) throw laudoPhotosUnavailable();

          let pdf: Buffer;
          try {
            pdf = await render(
              buildInspectionReportDefinition(
                {
                  companyName: await findReportTenantName(tx),
                  inspection: { ...inspection, status: "COMPLETED" },
                  inspectionTypeName,
                  checklist: { categories, summary: summaryOf(categories) },
                  photos: photos.map(({ id, category, createdAt }) => ({ id, category, createdAt })),
                  assessment,
                },
                images,
                issuedAt,
                { laudoNumber, verificationCode: code, contentDigest, issuedAt },
              ),
            );
          } catch {
            logger.error({ code: "LAUDO_RENDER_FAILED" }, "PDF do laudo não gerado");
            throw laudoGenerationFailed();
          }

          const objectKey = laudoObjectKey(scope.tenantId, inspection.id, laudoId);
          const sha256 = createHash("sha256").update(pdf).digest("hex");
          try {
            await storage.put(objectKey, pdf, "application/pdf", sha256);
          } catch (error) {
            logger.warn({ code: "LAUDO_STORE_FAILED", laudoId, storage: error instanceof PhotoStorageError ? error.code : "unexpected" }, "PDF do laudo não gravado");
            throw laudoStorageUnavailable();
          }
          storedKey = objectKey;

          const laudo = await insertLaudo(tx, { id: laudoId, inspectionId: inspection.id, laudoNumber, verificationCode: code, contentDigest, objectKey, sizeBytes: pdf.length, sha256 });
          const completed = await completeDraft(tx, inspection.id, rowVersion);
          if (!completed) throw inspectionVersionConflict(); // defensivo: a vistoria está bloqueada
          await insertInspectionEvent(tx, { inspectionId: inspection.id, event: "completed", fromStatus: "DRAFT", toStatus: "COMPLETED", changedFields: [], rowVersion: completed.rowVersion });
          return { inspection: completed, laudo: laudo.laudo };
        });
      } catch (error) {
        // A transação foi desfeita: o arquivo gravado não pode ficar sem registro.
        if (storedKey) {
          const key = storedKey;
          await storage.delete(key).catch(() => logger.error({ code: "LAUDO_ORPHAN_NOT_REMOVED" }, "PDF do laudo sem registro não removido"));
        }
        throw error;
      } finally {
        gate.leave();
      }
    },

    async content(scope, inspectionId) {
      const storage = options.storage;
      const found = await withTenantTransaction(db, scope, async (tx) => {
        const inspection = await findInspectionById(tx, inspectionId);
        if (!inspection) throw inspectionNotFound();
        const stored = await findLaudo(tx, inspection.id);
        if (!stored) throw laudoNotFound();
        return { inspection, stored };
      });
      if (!storage) throw laudoStorageUnavailable();
      let pdf: Buffer;
      try {
        pdf = await storage.get(found.stored.objectKey);
      } catch (error) {
        const code = error instanceof PhotoStorageError ? error.code : "unexpected";
        logger.error({ code: "LAUDO_READ_FAILED", laudoId: found.stored.laudo.id, storage: code }, "PDF do laudo indisponível");
        throw laudoStorageUnavailable();
      }
      if (pdf.length !== found.stored.laudo.sizeBytes || createHash("sha256").update(pdf).digest("hex") !== found.stored.laudo.sha256) {
        logger.error({ code: "LAUDO_INTEGRITY_MISMATCH", laudoId: found.stored.laudo.id }, "PDF do laudo diferente do registrado; não entregue");
        throw laudoStorageUnavailable();
      }
      return { laudo: found.stored.laudo, fileName: laudoFileName(found.inspection), pdf };
    },
  };
}
