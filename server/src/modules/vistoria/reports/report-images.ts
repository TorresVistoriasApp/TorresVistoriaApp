import { createHash } from "node:crypto";
import { photoObjectKey, PhotoStorageError, type PhotoStorage } from "../../../infra/storage/photo-storage.ts";
import type { ReportImage } from "./report-document.ts";
import type { ReportPhoto } from "./report-repository.ts";

/**
 * Peças comuns ao relatório (P1.6.9) e ao laudo (P1.6.10): a busca das fotos no armazenamento privado e a fila de
 * gerações por processo.
 *
 * Cada foto é conferida como na leitura de uma foto: chave da própria empresa/vistoria/foto (defensivo: o banco já
 * garante), tamanho e SHA-256 iguais ao registro; depois é reduzida para o PDF. Foto que não vier volta `null`, com
 * o motivo para quem chamou decidir (o relatório mostra o aviso; o laudo não é emitido).
 */

export type ImageUnavailableReason = "storage_not_configured" | "invalid_key" | "integrity" | "unreadable" | PhotoStorageError["code"] | "unexpected";

export class ImageLoadAbortedError extends Error {}

export interface LoadReportImagesOptions {
  storage: PhotoStorage | null;
  tenantId: string;
  inspectionId: string;
  photos: readonly ReportPhoto[];
  prepareImage: (bytes: Buffer) => Promise<ReportImage>;
  concurrency: number;
  signal?: AbortSignal;
  onUnavailable: (photo: ReportPhoto, reason: ImageUnavailableReason) => void;
}

export async function loadReportImages(options: LoadReportImagesOptions): Promise<Map<string, ReportImage | null>> {
  const { storage, photos } = options;

  async function loadOne(photo: ReportPhoto): Promise<ReportImage | null> {
    const unavailable = (reason: ImageUnavailableReason) => {
      options.onUnavailable(photo, reason);
      return null;
    };
    if (!storage) return unavailable("storage_not_configured");
    if (photo.objectKey !== photoObjectKey(options.tenantId, options.inspectionId, photo.id)) return unavailable("invalid_key");
    let bytes: Buffer;
    try {
      bytes = await storage.get(photo.objectKey);
    } catch (error) {
      return unavailable(error instanceof PhotoStorageError ? error.code : "unexpected");
    }
    if (bytes.length !== photo.sizeBytes || createHash("sha256").update(bytes).digest("hex") !== photo.sha256) return unavailable("integrity");
    try {
      return await options.prepareImage(bytes);
    } catch {
      return unavailable("unreadable");
    }
  }

  const images = new Map<string, ReportImage | null>();
  let next = 0;
  const worker = async () => {
    while (next < photos.length) {
      if (options.signal?.aborted) throw new ImageLoadAbortedError();
      const photo = photos[next]!;
      next += 1;
      images.set(photo.id, await loadOne(photo));
    }
  };
  await Promise.all(Array.from({ length: Math.min(options.concurrency, photos.length) }, worker));
  return images;
}

/** Fila simples por processo: `maxConcurrent` em execução, `maxQueued` esperando; além disso, `busy()`. */
export function createGenerationGate(maxConcurrent: number, maxQueued: number, busy: () => Error) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return {
    async enter(): Promise<void> {
      if (active < maxConcurrent) {
        active += 1;
        return;
      }
      if (waiting.length >= maxQueued) throw busy();
      await new Promise<void>((resolve) => waiting.push(resolve));
    },
    leave(): void {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    },
  };
}
