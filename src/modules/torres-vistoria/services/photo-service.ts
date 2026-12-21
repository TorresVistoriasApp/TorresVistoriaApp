import { db } from "@/infra/supabase/client";
import { captureSession } from "@/infra/supabase/session-bound-fetch";
import { queries } from "@/infra/supabase/queries";
import { mutations } from "@/modules/torres-vistoria/repositories/vistoria-mutations";
import { STORAGE_BUCKET } from "@/infra/storage/buckets";
import { getDeviceInfo } from "@/shared/lib/image-file";
import {
  buildInspectionPhotoPath,
  buildInspectionPhotoThumbnailPath,
} from "@/infra/storage/paths";
import { runPhotoPrepare, runPhotoUpload } from "@/modules/torres-vistoria/domain/photos/upload-queue";
import { getPhotoCategory, normalizePhotoCategory } from "@/modules/torres-vistoria/domain/photos/photo-catalog";
import { insertInspectionPhoto } from "@/modules/torres-vistoria/domain/photos/photo-insert";
import {
  photoPathBelongsToInspection,
  assertPurgePhotoSetIsOwned,
  commitPhotoObjectsWithRollback,
  isBenignStorageRemoveError,
  resolvePhotoRemovalTargets,
} from "@/modules/torres-vistoria/domain/photos/photo-assets";
import { isWithinPhotoUploadLimit } from "@/modules/torres-vistoria/domain/photos/photo-size";
import type { PhotoCaptureMetadata, PhotoCaptureStatus } from "@/modules/torres-vistoria/domain/photos/types";
import { withFreshSession } from "@/core/auth/ensure-session";
import { extractStoragePath, getSignedUrls } from "@/infra/storage/signed-url";
import { AppError, getErrorMessage, throwIfError } from "@/core/errors/app-error";
import { formatUserFacingError } from "@/core/errors/user-facing-errors";
import { withDeadline } from "@/shared/lib/with-deadline";
import type { LocalPhotoState } from "@/modules/torres-vistoria/draft/lib/photo-outbox";

export type InspectionPhoto = {
  id: string;
  inspection_id: string;
  tenant_id: string;
  category: string;
  section_key: string | null;
  subcategory: string | null;
  display_name: string | null;
  sort_order: number | null;
  is_required: boolean | null;
  storage_path: string;
  public_url: string | null;
  thumbnail_url: string | null;
  file_size: number | null;
  mime_type: string;
  content_hash: string | null;
  width: number | null;
  height: number | null;
  resolution: string | null;
  latitude: number | null;
  longitude: number | null;
  gps_accuracy: number | null;
  captured_at: string | null;
  device_model: string | null;
  device_os: string | null;
  uploaded_by: string | null;
  status: PhotoCaptureStatus | string | null;
  damage_location: string | null;
  damage_category: string | null;
  damage_severity: string | null;
  complementary_name: string | null;
  complementary_category: string | null;
  ai_validation: Record<string, unknown> | null;
  watermark_applied: boolean;
  created_at: string;
  updated_at?: string;
  /** Só em fotos que vêm do aparelho; ausente = confirmada pelo servidor. */
  local?: { entryId: string; state: LocalPhotoState; lastError: string | null };
};

/** Decodificar e recodificar uma foto grande leva segundos; passado isto, travou. Vale por tentativa. */
const PREPARE_TIMEOUT_MS = 90_000;
const PREPARE_TIMEOUT_MESSAGE = "A preparação da imagem demorou demais. O arquivo original continua guardado neste aparelho.";
const PREPARE_FAILED_MESSAGE = "Não foi possível preparar esta imagem para envio. O arquivo original continua guardado neste aparelho.";
const UNPROVEN_MESSAGE = "O servidor não comprovou que recebeu o arquivo desta foto. Ela continua guardada neste aparelho e será conferida de novo.";
const CANCELLED_MESSAGE = "Envio cancelado.";
/** Uma conexão morta pode nunca responder. Passado isto, a vez passa à próxima foto e esta é repetida. */
const UPLOAD_TIMEOUT_MS = 120_000;
const UPLOAD_TIMEOUT_MESSAGE = "O envio demorou demais. A foto continua guardada e será enviada de novo.";

export type PhotoUploadParams = {
  /** UUID da foto, criado na captura: define a linha e o arquivo, então repetir o envio não duplica. */
  photoId?: string;
  tenantId: string;
  inspectionId: string;
  category: string;
  latitude?: number | null;
  longitude?: number | null;
  gpsAccuracy?: number | null;
  uploadedBy?: string | null;
  metadata?: Partial<PhotoCaptureMetadata>;
  /** Chamado antes de cada envio; lança se a sessão não é mais a que iniciou o upload. */
  assertSession?: () => Promise<void>;
  /** Cancelado: o preparo para na hora e nenhuma etapa de envio nova começa. */
  signal?: AbortSignal;
};

function resolveCategoryMeta(category: string) {
  const normalized = normalizePhotoCategory(category);
  const def = getPhotoCategory(normalized);
  return {
    normalizedCategory: normalized,
    sectionKey: def?.sectionKey ?? null,
    displayName: def?.name ?? null,
    isRequired: def?.required ?? true,
    sortOrder: def?.sortOrder ?? 0,
  };
}

async function removeStorageObjectsBestEffort(paths: string[]): Promise<void> {
  if (paths.length === 0) return;
  const { error } = await db.storage.from(STORAGE_BUCKET).remove(paths);
  if (error && !isBenignStorageRemoveError(error)) {
    throw error;
  }
}

/** O arquivo deste caminho já está lá: um envio anterior desta foto chegou, e só a resposta se perdeu. */
function isAlreadyStoredError(error: unknown): boolean {
  const { statusCode, error: code, message } = error as { statusCode?: string | number; error?: string; message?: string };
  return String(statusCode) === "409" || code === "Duplicate" || /already exists/i.test(message ?? "");
}

/** `reused`: o arquivo já estava lá, e esta chamada não o gravou. Falta o servidor comprovar o que ele é. */
async function uploadPhotoObject(path: string, file: File, repeatable: boolean): Promise<"stored" | "reused"> {
  if (file.size === 0) throw new AppError(PREPARE_FAILED_MESSAGE);
  const { data, error } = await db.storage.from(STORAGE_BUCKET).upload(path, file, { contentType: "image/webp", upsert: false });
  if (!error && !data) throw new AppError(UNPROVEN_MESSAGE);
  if (!error) return "stored";
  if (repeatable && isAlreadyStoredError(error)) return "reused";
  const refusal = describeRefusal(error);
  throw refusal ? new AppError(refusal) : error;
}

/**
 * A foto deste UUID está COMPLETA no servidor? Exige o registro, nesta vistoria e empresa, e o
 * arquivo dele com o tamanho registrado. `null`: falta algo, ou o servidor não o comprovou.
 * Lança se não houver resposta.
 */
async function findUploadedPhoto(photoId: string, expected: { tenantId: string; inspectionId: string }): Promise<InspectionPhoto | null> {
  const { data, error } = await queries.photos.byId(photoId);
  if (error) throw error;
  const row = data as InspectionPhoto | null;
  if (!row || row.tenant_id !== expected.tenantId || row.inspection_id !== expected.inspectionId) return null;
  if (!photoPathBelongsToInspection(row.storage_path, expected.tenantId, expected.inspectionId)) return null;

  return (await isStoredFileProven(row)) ? row : null;
}

/**
 * O arquivo do registro existe e está inteiro? O Storage informa `metadata.size`, que pode vir
 * nulo; o registro guarda em `file_size` o tamanho do WebP enviado (o original é maior e nunca é
 * enviado). Só vale com os dois conhecidos e iguais: aparecer na listagem não comprova nada.
 */
async function isStoredFileProven({ storage_path: path, file_size: expected }: Pick<InspectionPhoto, "storage_path" | "file_size">): Promise<boolean> {
  if (typeof expected !== "number" || expected <= 0) return false;
  const slash = path.lastIndexOf("/");
  const fileName = path.slice(slash + 1);
  const { data, error } = await db.storage.from(STORAGE_BUCKET).list(path.slice(0, slash), { search: fileName, limit: 10 });
  if (error) throw error;
  const size: unknown = data?.find(({ name }) => name === fileName)?.metadata?.size;
  return typeof size === "number" && size === expected;
}

/** Recusas definitivas do servidor, em palavras: repetir o envio não resolve. */
function describeRefusal(error: unknown): string | null {
  const { code, message } = error as { code?: string; message?: string };
  if (/conclu[ií]da/i.test(message ?? "")) return "A vistoria já foi concluída e não aceita novas fotos.";
  if (code === "42501" || code === "23503" || /row-level security/i.test(message ?? "")) {
    return "A vistoria não está disponível no servidor: pode ter sido excluída, ou sua conta não tem mais acesso a ela.";
  }
  return null;
}

/** Comprime dentro de um prazo. Vencido ou cancelado, interrompe o trabalho e devolve a vez à próxima foto. */
async function prepareWithinDeadline(file: File, signal?: AbortSignal): Promise<File> {
  const cancel = new AbortController();
  const stop = () => cancel.abort();
  if (signal?.aborted) throw new AppError(CANCELLED_MESSAGE);
  signal?.addEventListener("abort", stop, { once: true });
  // Nem todo preparo obedece ao sinal (HEIC, decodificação nativa): a espera acaba mesmo assim.
  const cancelled = new Promise<never>((_resolve, reject) => {
    cancel.signal.addEventListener("abort", () => reject(new AppError(CANCELLED_MESSAGE)), { once: true });
  });
  cancelled.catch(() => undefined);
  const prepare = async () => (await import("@/shared/lib/compress-image")).preparePhotoForUpload(file, { signal: cancel.signal });
  try {
    return await withDeadline(PREPARE_TIMEOUT_MS, () => Promise.race([prepare(), cancelled]), PREPARE_TIMEOUT_MESSAGE);
  } catch (error) {
    // Erro interno da biblioteca ou do navegador não diz nada ao vistoriador. Falta de rede (o módulo
    // de compressão ainda não carregado) tem mensagem própria.
    const message = getErrorMessage(error);
    if (formatUserFacingError(message) === message || /fetch|import|module/i.test(message)) throw error;
    throw new AppError(PREPARE_FAILED_MESSAGE);
  } finally {
    signal?.removeEventListener("abort", stop);
    stop();
  }
}

/**
 * O bucket de fotos é privado, então public_url gravada no banco não abre.
 * Toda leitura reescreve as URLs a partir do storage_path (e do path do thumb) com assinatura.
 */
export async function withSignedPhotoUrls<T extends Pick<InspectionPhoto, "storage_path" | "public_url" | "thumbnail_url">>(
  photos: T[],
): Promise<T[]> {
  if (photos.length === 0) return photos;

  const thumbPaths = photos.map(
    (photo) =>
      extractStoragePath(photo.thumbnail_url, STORAGE_BUCKET) ??
      buildInspectionPhotoThumbnailPath(photo.storage_path),
  );

  const signed = await getSignedUrls(STORAGE_BUCKET, [
    ...photos.map((photo) => photo.storage_path),
    ...thumbPaths,
  ]);

  return photos.map((photo, index) => {
    const fullUrl = signed.get(photo.storage_path) ?? null;
    const thumbPath = thumbPaths[index];
    const thumbUrl = signed.get(thumbPath) ?? fullUrl;
    return { ...photo, public_url: fullUrl, thumbnail_url: thumbUrl };
  });
}

export const photoService = {
  async listByInspection(inspectionId: string): Promise<InspectionPhoto[]> {
    try {
      const { data, error } = await queries.photos.byInspection(inspectionId);
      if (error) throw error;
      return withSignedPhotoUrls((data ?? []) as InspectionPhoto[]);
    } catch (error) {
      throw new AppError(getErrorMessage(error));
    }
  },

  async upload(file: File, params: PhotoUploadParams): Promise<InspectionPhoto> {
    // Antes da compressão: ela demora, e a conta pode mudar enquanto isso.
    const sameSession = captureSession();
    let timedOut = () => false;
    const assertStep = async () => {
      await params.assertSession?.();
      sameSession();
      if (timedOut()) throw new AppError(UPLOAD_TIMEOUT_MESSAGE);
      if (params.signal?.aborted) throw new AppError(CANCELLED_MESSAGE);
    };
    const { photoId } = params;
    try {
      const webp = await runPhotoPrepare(() => prepareWithinDeadline(file, params.signal));
      if (!isWithinPhotoUploadLimit(webp.size)) {
        throw new AppError(
          "A foto continua acima de 2 MB após a compressão. Tire outra foto ou escolha uma imagem menor.",
        );
      }

      // O prazo fica DENTRO da vez: um envio travado não pode segurar as outras fotos.
      return await runPhotoUpload(() => withDeadline(UPLOAD_TIMEOUT_MS, (expired) => {
        timedOut = expired;
        return withFreshSession(async () => {
          const device = getDeviceInfo();
          const categoryMeta = resolveCategoryMeta(params.category);
          // O tamanho no nome: se uma repetição comprimir diferente, ela não reaproveita (409) um arquivo
          // que não é o que o registro vai declarar.
          const fileName = `${photoId ? `${photoId}-${webp.size}` : `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`}.webp`;
          let reused = false;
          const storagePath = buildInspectionPhotoPath(
            params.tenantId,
            params.inspectionId,
            categoryMeta.normalizedCategory,
            fileName,
          );
          if (!storagePath.startsWith(`${params.tenantId}/${params.inspectionId}/`)) {
            throw new AppError("Caminho de armazenamento inválido.");
          }
          const thumbPath = buildInspectionPhotoThumbnailPath(storagePath);
          const { prepareUploadAssets } = await import("@/shared/lib/compress-image");
          const { thumbnail, metadata: imageMeta } = await prepareUploadAssets(webp);

          const row = await commitPhotoObjectsWithRollback({
            fullPath: storagePath,
            thumbPath,
            uploadFull: async () => {
              await assertStep();
              reused = (await uploadPhotoObject(storagePath, webp, photoId !== undefined)) === "reused";
            },
            uploadThumb: async () => {
              await assertStep();
              await uploadPhotoObject(thumbPath, thumbnail, photoId !== undefined);
            },
            insert: async () => {
              await assertStep();
              const now = new Date().toISOString();
              const insertResult = await insertInspectionPhoto({
                ...(photoId ? { id: photoId } : {}),
                tenant_id: params.tenantId,
                inspection_id: params.inspectionId,
                category: categoryMeta.normalizedCategory,
                section_key: params.metadata?.sectionKey ?? categoryMeta.sectionKey,
                subcategory: params.metadata?.subcategory ?? null,
                display_name: params.metadata?.displayName ?? categoryMeta.displayName,
                sort_order: params.metadata?.sortOrder ?? categoryMeta.sortOrder,
                is_required: params.metadata?.isRequired ?? categoryMeta.isRequired,
                storage_path: storagePath,
                public_url: storagePath,
                thumbnail_url: thumbPath,
                file_size: webp.size,
                mime_type: "image/webp",
                content_hash: imageMeta.contentHash,
                width: imageMeta.width,
                height: imageMeta.height,
                resolution: imageMeta.resolution,
                latitude: params.latitude ?? null,
                longitude: params.longitude ?? null,
                gps_accuracy: params.gpsAccuracy ?? null,
                captured_at: params.metadata?.capturedAt ?? now,
                device_model: params.metadata?.deviceModel ?? device.deviceModel,
                device_os: params.metadata?.deviceOs ?? device.deviceOs,
                uploaded_by: params.uploadedBy ?? null,
                status: params.metadata?.status ?? "CAPTURED",
                damage_location: params.metadata?.damageLocation ?? null,
                damage_category: params.metadata?.damageCategory ?? null,
                damage_severity: params.metadata?.damageSeverity ?? null,
                complementary_name: params.metadata?.complementaryName ?? null,
                complementary_category: params.metadata?.complementaryCategory ?? null,
                ai_validation: params.metadata?.aiValidation ?? {},
              });
              if (photoId && insertResult.error) {
                // Repetido (23505), concluída depois de receber a foto, ou só a resposta perdida: o que
                // vale é o que está no servidor.
                const uploaded = await findUploadedPhoto(photoId, params).catch(() => null);
                if (uploaded) return uploaded;
                const refusal = describeRefusal(insertResult.error);
                if (refusal) throw new AppError(refusal);
                if (insertResult.error.code === "23505") {
                  throw new AppError("O servidor já tem um registro com este identificador, mas ele não corresponde a esta foto. A foto continua guardada neste aparelho.");
                }
              }
              const inserted = throwIfError(insertResult, "Erro ao registrar foto") as InspectionPhoto;
              if (photoId && (inserted.id !== photoId || inserted.storage_path !== storagePath || (reused && !(await isStoredFileProven(inserted))))) {
                throw new AppError(UNPROVEN_MESSAGE);
              }
              return inserted;
            },
            rollback: async (createdPaths) => {
              // O erro pode ser só a resposta perdida de um registro JÁ gravado: apagar os arquivos o
              // deixaria sem imagem. Com UUID estável o próximo envio os reaproveita.
              if (photoId) return;
              // Com outra conta na sessão, os arquivos não podem ser removidos em nome dela.
              try {
                await assertStep();
              } catch {
                return;
              }
              await removeStorageObjectsBestEffort(createdPaths);
            },
          });

          sameSession();
          // Os caminhos são os do registro: ele pode ser de um envio anterior.
          const rowThumb = buildInspectionPhotoThumbnailPath(row.storage_path);
          const signed = await getSignedUrls(STORAGE_BUCKET, [row.storage_path, rowThumb]);
          const signedUrl = signed.get(row.storage_path) ?? null;
          const signedThumb = signed.get(rowThumb) ?? signedUrl;
          return {
            ...row,
            public_url: signedUrl,
            thumbnail_url: signedThumb,
          };
        });
      }, UPLOAD_TIMEOUT_MESSAGE));
    } catch (error) {
      throw new AppError(formatUserFacingError(getErrorMessage(error)));
    }
  },

  async remove(id: string, storagePath?: string | null): Promise<void> {
    try {
      const sameSession = captureSession();
      await withFreshSession(async () => {
        const { data, error } = await queries.photos.byId(id);
        if (error) throw error;
        const row = data as {
          id: string;
          tenant_id: string;
          inspection_id: string;
          storage_path: string;
          deleted_at?: string | null;
        } | null;
        const targets = resolvePhotoRemovalTargets(row, storagePath);
        if (targets.skip) return;
        sameSession();
        await removeStorageObjectsBestEffort(targets.paths);
        sameSession();
        const { error: deleteError } = await mutations.photos.softDelete(id);
        if (deleteError) throw deleteError;
      });
    } catch (error) {
      throw new AppError(formatUserFacingError(getErrorMessage(error)));
    }
  },

  /**
   * Consulta pelo UUID se um envio anterior desta foto foi concluído, sem reenviar nada.
   * `null`: não foi (ou o arquivo falta). Lança sem resposta do servidor.
   */
  async findUploaded({ photoId, tenantId, inspectionId }: { photoId: string; tenantId: string; inspectionId: string }): Promise<InspectionPhoto | null> {
    const sameSession = captureSession();
    try {
      const row = await findUploadedPhoto(photoId, { tenantId, inspectionId });
      sameSession();
      return row && ((await withSignedPhotoUrls([row]))[0] ?? null);
    } catch (error) {
      throw new AppError(formatUserFacingError(getErrorMessage(error)));
    }
  },

  /** `findUploaded` para um registro do aparelho (sem UUID nunca houve envio). */
  async reconcile({ photoId, tenantId, inspectionId }: { photoId?: string; tenantId: string; inspectionId: string }): Promise<InspectionPhoto | null> {
    return photoId ? photoService.findUploaded({ photoId, tenantId, inspectionId }) : null;
  },

  /** Desfaz o que envios de uma foto removida pelo usuário possam ter deixado no servidor. */
  async discardUpload({ photoId, tenantId, inspectionId, category }: { photoId: string; tenantId: string; inspectionId: string; category: string }): Promise<void> {
    const sameSession = captureSession();
    const { data, error } = await queries.photos.byId(photoId);
    if (error) throw new AppError(formatUserFacingError(getErrorMessage(error)));
    sameSession();
    if (data) return this.remove(photoId);
    // Sem registro: no máximo arquivos soltos, cujo nome começa pelo UUID.
    const folder = buildInspectionPhotoPath(tenantId, inspectionId, normalizePhotoCategory(category), "");
    const loose: string[] = [];
    for (const prefix of [folder, `${folder}thumbs/`]) {
      const listed = await db.storage.from(STORAGE_BUCKET).list(prefix.slice(0, -1), { search: photoId, limit: 100 });
      if (listed.error) throw new AppError(formatUserFacingError(getErrorMessage(listed.error)));
      loose.push(...(listed.data ?? []).filter(({ name }) => name.startsWith(photoId)).map(({ name }) => prefix + name));
    }
    sameSession();
    await removeStorageObjectsBestEffort(loose);
  },

  /**
   * `confirmedIds`: as fotos cuja exclusão o usuário confirmou. Se a lista já não é essa, nada é
   * apagado. Omitido: quem chama tem a própria confirmação.
   */
  async purgeInspectionPhotoObjects(inspectionId: string, confirmedIds?: readonly string[]): Promise<void> {
    const sameSession = captureSession();
    const { data, error } = await queries.photos.byInspection(inspectionId);
    if (error) throw error;
    const photos = (data ?? []) as Array<{
      id: string;
      storage_path: string;
      tenant_id: string;
      inspection_id: string;
    }>;
    if (confirmedIds && (photos.length !== confirmedIds.length || photos.some(({ id }) => !confirmedIds.includes(id)))) {
      throw new AppError("As fotos deste rascunho mudaram depois da sua confirmação. Nada foi excluído. Confira de novo.");
    }
    const { paths } = assertPurgePhotoSetIsOwned(photos, inspectionId);
    sameSession();
    await removeStorageObjectsBestEffort(paths);
  },
};
