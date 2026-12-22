import { createHash, randomUUID } from "node:crypto";
import type { Database } from "../../../infra/database/postgres.ts";
import { photoObjectKey, PhotoStorageError, type PhotoStorage } from "../../../infra/storage/photo-storage.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import type { TenantScope } from "../../auth/tenant-scope.ts";
import { withTenantTransaction } from "../../auth/tenant-transaction.ts";
import { findInspectionById, lockInspection } from "../inspections/inspection-repository.ts";
import { inspectionInvalidState, inspectionNotFound } from "../inspections/inspection-service.ts";
import { photoCategoryOf } from "./photo-catalog.ts";
import { PHOTO_INSPECTION_MAX, type PhotoUploadInput } from "./photo-input.ts";
import {
  countPhotosByCategory,
  findStoredPhoto,
  insertPendingPhoto,
  listStoredPhotos,
  markPhotoDeleted,
  markPhotoPurged,
  markPhotoStored,
  type StoredPhoto,
} from "./photo-repository.ts";

/**
 * Fotos da vistoria (P1.6.7), sempre no escopo da sessão (empresa; responsável para quem não é SUPER_ADMIN).
 *
 * Envio — registro primeiro, arquivo depois, confirmação por último:
 * 1. transação: vistoria bloqueada no escopo (404 fora dele), só rascunho (409), vaga na categoria e no total
 *    (409), registro PENDENTE com id aleatório e chave determinada por empresa, vistoria e foto;
 * 2. arquivo no armazenamento privado (nunca sobrescreve);
 * 3. transação: vistoria de novo bloqueada e ainda rascunho → foto confirmada (stored_at).
 * Falha em 2 ou 3: a foto é descartada (exclusão lógica), o arquivo é removido e a remoção registrada. Se até a
 * limpeza falhar, sobra um registro pendente ou excluído sem `purged_at` (nunca um arquivo sem registro), que a
 * limpeza periódica encontra pelo índice inspection_photos_cleanup_idx.
 *
 * Exclusão: exclusão lógica na transação (com a vistoria bloqueada, só rascunho); depois o arquivo é removido e
 * a remoção registrada. Falha ao remover o arquivo não desfaz a exclusão: fica registrada para nova tentativa.
 *
 * Leitura: lista de metadados no escopo; o conteúdo vem do armazenamento pela API, conferido (tamanho e SHA-256)
 * contra o registro. O navegador nunca recebe chave, URL ou credencial do armazenamento.
 *
 * Logs: só código e id da foto (aleatório). Nunca chave do objeto, conteúdo, URL ou credencial.
 */

export interface PhotoListView {
  inspectionId: string;
  /** Só rascunho recebe e exclui fotos. */
  editable: boolean;
  maxPhotos: number;
  photos: StoredPhoto[];
}

export interface PhotoContent {
  photo: StoredPhoto;
  bytes: Buffer;
}

export interface PhotoService {
  list(scope: TenantScope, inspectionId: string): Promise<PhotoListView>;
  upload(scope: TenantScope, inspectionId: string, input: PhotoUploadInput): Promise<StoredPhoto>;
  content(scope: TenantScope, inspectionId: string, photoId: string): Promise<PhotoContent>;
  remove(scope: TenantScope, inspectionId: string, photoId: string): Promise<void>;
}

export interface PhotoServiceLogger {
  warn(object: Record<string, unknown>, message: string): void;
}

export const photoNotFound = () => new HttpError(404, "PHOTO_NOT_FOUND", "Foto não encontrada.");
export const photoCategoryFull = () =>
  new HttpError(409, "PHOTO_CATEGORY_FULL", "Esta categoria já tem o número máximo de fotos. Remova uma antes de enviar outra.");
export const photoLimitReached = () =>
  new HttpError(409, "PHOTO_LIMIT_REACHED", `A vistoria já tem o máximo de ${PHOTO_INSPECTION_MAX} fotos.`);
export const photoStorageUnavailable = () =>
  new HttpError(503, "PHOTO_STORAGE_UNAVAILABLE", "O armazenamento de fotos está indisponível. Tente novamente em instantes.");

export function createPhotoService(options: { db: Pick<Database, "transaction">; storage: PhotoStorage; logger?: PhotoServiceLogger }): PhotoService {
  const { db, storage } = options;
  const logger = options.logger ?? { warn: () => undefined };
  const storageCode = (error: unknown) => (error instanceof PhotoStorageError ? error.code : "unexpected");

  /** Remove o arquivo e registra a remoção. Nunca lança: falha fica registrada (purged_at NULL) e no log. */
  async function purge(scope: TenantScope, photoId: string, objectKey: string): Promise<void> {
    try {
      await storage.delete(objectKey);
    } catch (error) {
      logger.warn({ code: "PHOTO_PURGE_FAILED", photoId, storage: storageCode(error) }, "arquivo de foto excluída não removido; fica para a limpeza");
      return;
    }
    try {
      await withTenantTransaction(db, scope, (tx) => markPhotoPurged(tx, photoId));
    } catch {
      logger.warn({ code: "PHOTO_PURGE_MARK_FAILED", photoId }, "arquivo removido, mas a remoção não foi registrada");
    }
  }

  /** Envio que não terminou: exclusão lógica do registro pendente e remoção do arquivo (se chegou a existir). */
  async function discard(scope: TenantScope, inspectionId: string, photoId: string, objectKey: string): Promise<void> {
    try {
      await withTenantTransaction(db, scope, (tx) => markPhotoDeleted(tx, inspectionId, photoId));
    } catch {
      logger.warn({ code: "PHOTO_DISCARD_FAILED", photoId }, "envio de foto não concluído e não descartado; fica para a limpeza");
      return;
    }
    await purge(scope, photoId, objectKey);
  }

  return {
    list(scope, inspectionId) {
      return withTenantTransaction(db, scope, async (tx) => {
        const inspection = await findInspectionById(tx, inspectionId);
        if (!inspection) throw inspectionNotFound();
        return { inspectionId: inspection.id, editable: inspection.status === "DRAFT", maxPhotos: PHOTO_INSPECTION_MAX, photos: await listStoredPhotos(tx, inspectionId) };
      });
    },

    async upload(scope, inspectionId, input) {
      const category = photoCategoryOf(input.category);
      if (!category) throw photoNotFound(); // defensivo: a entrada já foi validada
      const photoId = randomUUID();
      const objectKey = photoObjectKey(scope.tenantId, inspectionId, photoId);

      await withTenantTransaction(db, scope, async (tx) => {
        const locked = await lockInspection(tx, inspectionId);
        if (!locked) throw inspectionNotFound();
        if (locked.view.status !== "DRAFT") throw inspectionInvalidState();
        const counts = await countPhotosByCategory(tx, inspectionId);
        if ((counts.get(category.key) ?? 0) >= category.maxCount) throw photoCategoryFull();
        if ([...counts.values()].reduce((sum, value) => sum + value, 0) >= PHOTO_INSPECTION_MAX) throw photoLimitReached();
        await insertPendingPhoto(tx, {
          id: photoId,
          inspectionId,
          category: category.key,
          objectKey,
          mimeType: input.mimeType,
          sizeBytes: input.bytes.length,
          width: input.width,
          height: input.height,
          sha256: input.sha256,
        });
      });

      try {
        await storage.put(objectKey, input.bytes, input.mimeType, input.sha256);
      } catch (error) {
        logger.warn({ code: "PHOTO_STORE_FAILED", photoId, storage: storageCode(error) }, "arquivo da foto não gravado; envio descartado");
        await discard(scope, inspectionId, photoId, objectKey);
        throw photoStorageUnavailable();
      }

      let outcome: { photo: StoredPhoto } | { error: HttpError };
      try {
        outcome = await withTenantTransaction(db, scope, async (tx) => {
          const locked = await lockInspection(tx, inspectionId);
          if (!locked) return { error: inspectionNotFound() };
          if (locked.view.status !== "DRAFT") return { error: inspectionInvalidState() };
          const photo = await markPhotoStored(tx, inspectionId, photoId);
          return photo ? { photo } : { error: inspectionInvalidState() };
        });
      } catch (error) {
        logger.warn({ code: "PHOTO_CONFIRM_FAILED", photoId }, "arquivo gravado, mas o envio não foi confirmado; envio descartado");
        await discard(scope, inspectionId, photoId, objectKey);
        throw error;
      }
      if ("error" in outcome) {
        // A vistoria saiu do escopo ou do rascunho enquanto o arquivo era gravado.
        await discard(scope, inspectionId, photoId, objectKey);
        throw outcome.error;
      }
      return outcome.photo;
    },

    async content(scope, inspectionId, photoId) {
      const found = await withTenantTransaction(db, scope, async (tx) => {
        if (!(await findInspectionById(tx, inspectionId))) throw inspectionNotFound();
        const stored = await findStoredPhoto(tx, inspectionId, photoId);
        if (!stored) throw photoNotFound();
        return stored;
      });
      let bytes: Buffer;
      try {
        bytes = await storage.get(found.objectKey);
      } catch (error) {
        const code = storageCode(error);
        logger.warn({ code: code === "not_found" ? "PHOTO_OBJECT_MISSING" : "PHOTO_READ_FAILED", photoId, storage: code }, "conteúdo da foto indisponível");
        throw code === "not_found" ? photoNotFound() : photoStorageUnavailable();
      }
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      if (bytes.length !== found.photo.sizeBytes || sha256 !== found.photo.sha256) {
        logger.warn({ code: "PHOTO_INTEGRITY_MISMATCH", photoId }, "conteúdo da foto diferente do registrado; não entregue");
        throw photoStorageUnavailable();
      }
      return { photo: found.photo, bytes };
    },

    async remove(scope, inspectionId, photoId) {
      const removed = await withTenantTransaction(db, scope, async (tx) => {
        const locked = await lockInspection(tx, inspectionId);
        if (!locked) throw inspectionNotFound();
        if (!(await findStoredPhoto(tx, inspectionId, photoId))) throw photoNotFound();
        if (locked.view.status !== "DRAFT") throw inspectionInvalidState();
        const deleted = await markPhotoDeleted(tx, inspectionId, photoId);
        if (!deleted) throw photoNotFound(); // defensivo: a vistoria está bloqueada
        return deleted;
      });
      await purge(scope, removed.id, removed.objectKey);
    },
  };
}
