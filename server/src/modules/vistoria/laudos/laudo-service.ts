import { createHash, randomUUID } from "node:crypto";
import type { TDocumentDefinitions } from "pdfmake/interfaces.js";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseCommitUncertainError, type Database } from "../../../infra/database/postgres.ts";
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
import {
  findAssessment,
  findLaudo,
  insertAssessment,
  insertLaudo,
  insertLaudoEmission,
  isLaudoRecorded,
  lockLaudoEmission,
  readLaudoEmission,
  settleLaudoEmission,
  transactionNow,
  updateAssessment,
  type LaudoView,
  type StoredAssessment,
} from "./laudo-repository.ts";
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
 * Conclusão. Primeiro a EMISSÃO é gravada e confirmada (id do laudo e chave do PDF): dali em diante nenhum PDF fica
 * sem registro, mesmo que o processo caia. Depois, UMA transação, com a vistoria bloqueada do começo ao fim
 * (checklist, fotos e avaliação também passam por esse bloqueio para gravar, então nada muda enquanto o laudo é
 * montado) e a emissão também:
 * 1. vistoria no escopo (404), rascunho (409), versão esperada (409);
 * 2. requisitos (422 INSPECTION_INCOMPLETE, com a lista do que falta): campos obrigatórios, checklist completo,
 *    ao menos uma foto, parecer e observações técnicas;
 * 3. número (TV-AAAA-NNNNNN), código de verificação aleatório e digest do conteúdo;
 * 4. TODAS as fotos vêm do armazenamento, conferidas (sem foto faltando no laudo oficial: 503
 *    LAUDO_PHOTOS_UNAVAILABLE, nada concluído); o PDF é impresso;
 * 5. o PDF vai para o armazenamento privado (nunca sobrescreve);
 * 6. registro do laudo, DRAFT → COMPLETED (o gatilho do banco confere laudo, avaliação e foto), evento `completed` e
 *    emissão `confirmed`.
 * Sem armazenamento configurado, 503 antes de qualquer coisa. Falha depois do passo 5:
 * - antes do COMMIT, ou com ele recusado pelo servidor: não emitido. O arquivo só é removido depois de o BANCO
 *   confirmar que não há laudo (`discardEmission`); sem essa confirmação, fica para a conciliação;
 * - COMMIT sem resposta: resultado DESCONHECIDO. O arquivo nunca é removido aqui. A emissão é conferida: confirmada
 *   → a resposta normal; não confirmada ou ainda desconhecida → 503, e a conciliação (laudo-reconciliation.ts) apura.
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
/** O COMMIT ficou sem resposta e a conferência não concluiu: não afirma que nada foi emitido. */
export const laudoOutcomeUnknown = () =>
  new HttpError(503, "LAUDO_OUTCOME_UNKNOWN", "Não foi possível confirmar se o laudo foi emitido. Recarregue a vistoria antes de tentar novamente.");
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
  /** Esperas antes de cada conferência de um COMMIT sem resposta. */
  outcomeCheckDelaysMs?: readonly number[];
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
  const outcomeCheckDelays = options.outcomeCheckDelaysMs ?? [250, 1_000, 3_000];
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

  /** Vistoria em condições de emitir (404, 409, 422). Com `lock`, bloqueada até o fim da transação. */
  async function readyToIssue(tx: TenantTransaction, inspectionId: string, rowVersion: number, lock: boolean) {
    const inspection = lock ? (await lockInspection(tx, inspectionId))?.view : await findInspectionById(tx, inspectionId);
    if (!inspection) throw inspectionNotFound();
    if (inspection.status !== "DRAFT") throw inspectionInvalidState();
    if (inspection.rowVersion !== rowVersion) throw inspectionVersionConflict();
    const content = await snapshot(tx, inspection);
    if (content.missing.length > 0) throw inspectionIncomplete(content.missing);
    return { inspection, ...content };
  }

  /**
   * COMMIT sem resposta: confere a emissão. `pending` lida com o bloqueio prova que a transação terminou sem
   * confirmar. Banco fora do ar ou emissão ainda bloqueada: desconhecido.
   */
  async function commitOutcome(scope: TenantScope, laudoId: string): Promise<"confirmed" | "not_confirmed" | "unknown"> {
    for (const wait of outcomeCheckDelays) {
      await delay(wait);
      try {
        const state = await withTenantTransaction(db, scope, (tx) => readLaudoEmission(tx, laudoId));
        if (state !== null) return state === "confirmed" ? "confirmed" : "not_confirmed";
      } catch {
        // Banco ainda fora do ar: próxima espera.
      }
    }
    return "unknown";
  }

  /**
   * Emissão que falhou antes do COMMIT: remove o arquivo e encerra a emissão, numa transação só, com a emissão
   * BLOQUEADA do começo ao fim (nenhuma emissão ou conciliação a altera entre a consulta e a remoção):
   * 1. bloqueio, só se ainda pendente. Já apurada: nada é tocado;
   * 2. o banco confirma que não há laudo com este id nem com este arquivo;
   * 3. `discarded` gravado ANTES da remoção: o gatilho do banco confere o laudo mais uma vez;
   * 4. arquivo removido, e só então o COMMIT.
   * Qualquer falha até o passo 3 preserva o arquivo; dali em diante, desfaz o `discarded`. Em todas, a emissão
   * continua pendente e a conciliação apura.
   */
  async function discardEmission(scope: TenantScope, storage: PhotoStorage, laudoId: string, objectKey: string, stored: boolean): Promise<void> {
    try {
      const outcome = await withTenantTransaction(db, scope, async (tx) => {
        if (!(await lockLaudoEmission(tx, laudoId))) return "not_pending";
        if (await isLaudoRecorded(tx, laudoId, objectKey)) return "laudo_recorded";
        if (!(await settleLaudoEmission(tx, laudoId, "discarded"))) return "not_pending";
        if (stored) await storage.delete(objectKey);
        return "discarded";
      });
      if (outcome !== "discarded") logger.error({ code: "LAUDO_FILE_PRESERVED", laudoId, reason: outcome }, "PDF não removido: a emissão não está comprovadamente sem laudo");
    } catch {
      logger.warn({ code: "LAUDO_EMISSION_NOT_DISCARDED", laudoId }, "emissão interrompida não encerrada; fica para a conciliação");
    }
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
      const laudoId = randomUUID();
      const objectKey = laudoObjectKey(scope.tenantId, inspectionId, laudoId);
      let registered = false;
      let stored = false;
      /** O PUT foi tentado e falhou: o arquivo pode ter sido gravado mesmo assim. */
      let storeUncertain = false;
      const issued: { value?: CompletedInspection } = {};
      try {
        await withTenantTransaction(db, scope, async (tx) => {
          await readyToIssue(tx, inspectionId, rowVersion, false);
          await insertLaudoEmission(tx, { id: laudoId, inspectionId, objectKey });
        });
        registered = true;

        return await withTenantTransaction(db, scope, async (tx) => {
          const { inspection, categories, assessment, photos } = await readyToIssue(tx, inspectionId, rowVersion, true);
          if (!(await lockLaudoEmission(tx, laudoId))) throw laudoGenerationFailed(); // apurada pela conciliação: tarde demais

          const issuedAt = await transactionNow(tx, inspection.id);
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

          const sha256 = createHash("sha256").update(pdf).digest("hex");
          try {
            await storage.put(objectKey, pdf, "application/pdf", sha256);
          } catch (error) {
            storeUncertain = true;
            logger.warn({ code: "LAUDO_STORE_FAILED", laudoId, storage: error instanceof PhotoStorageError ? error.code : "unexpected" }, "PDF do laudo não gravado");
            throw laudoStorageUnavailable();
          }
          stored = true;

          const laudo = await insertLaudo(tx, { id: laudoId, inspectionId: inspection.id, laudoNumber, verificationCode: code, contentDigest, objectKey, sizeBytes: pdf.length, sha256 });
          const completed = await completeDraft(tx, inspection.id, rowVersion);
          if (!completed) throw inspectionVersionConflict(); // defensivo: a vistoria está bloqueada
          await insertInspectionEvent(tx, { inspectionId: inspection.id, event: "completed", fromStatus: "DRAFT", toStatus: "COMPLETED", changedFields: [], rowVersion: completed.rowVersion });
          if (!(await settleLaudoEmission(tx, laudoId, "confirmed"))) throw laudoGenerationFailed(); // defensivo: a emissão está bloqueada
          return (issued.value = { inspection: completed, laudo: laudo.laudo });
        });
      } catch (error) {
        if (registered && error instanceof DatabaseCommitUncertainError) {
          // Nunca remover o arquivo: o laudo pode ter sido confirmado.
          const outcome = await commitOutcome(scope, laudoId);
          logger.error({ code: "LAUDO_COMMIT_UNCERTAIN", laudoId, outcome }, "COMMIT da emissão sem resposta; arquivo preservado");
          if (outcome === "confirmed" && issued.value) return issued.value;
          throw outcome === "not_confirmed" ? laudoGenerationFailed() : laudoOutcomeUnknown();
        }
        // Gravação do arquivo sem resposta: ele ainda pode aparecer. A emissão continua pendente para a conciliação.
        if (registered && !storeUncertain) await discardEmission(scope, storage, laudoId, objectKey, stored);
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
