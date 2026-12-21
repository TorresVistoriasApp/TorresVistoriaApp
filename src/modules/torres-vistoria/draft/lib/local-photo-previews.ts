import { createLimiter } from "@/modules/torres-vistoria/domain/photos/upload-queue";
import type { PhotoPreview } from "@/modules/torres-vistoria/draft/lib/local-photos";
import type { PendingPhotoUpload } from "@/modules/torres-vistoria/draft/lib/offline-store";
import { createPreviewObjectUrl } from "@/shared/lib/image-file";
import { registerSessionMemory } from "@/shared/lib/session-memory";
import { withDeadline } from "@/shared/lib/with-deadline";

/**
 * Imagens das fotos do aparelho, a partir do arquivo guardado. São só uma VISTA: perdê-las
 * (recarregar a página) não perde nada, elas são refeitas do IndexedDB.
 */
const previews = new Map<string, PhotoPreview | "loading">();
const listeners = new Set<() => void>();
let version = 0;

/** Uma por vez: decodificar dezenas de fotos de câmera juntas trava o celular. */
const runPreview = createLimiter(1);

const PREVIEW_TIMEOUT_MS = 20_000;

const publish = () => {
  version += 1;
  listeners.forEach((listener) => listener());
};
const revoke = (preview: PhotoPreview | "loading" | undefined) => {
  if (!preview || preview === "loading") return;
  URL.revokeObjectURL(preview.full);
  URL.revokeObjectURL(preview.thumbnail);
};

registerSessionMemory(() => {
  previews.forEach(revoke);
  previews.clear();
});

export const previewVersion = () => version;
export function onPreviewChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

export function previewOf({ id }: Pick<PendingPhotoUpload, "id">): PhotoPreview | null {
  const preview = previews.get(id);
  return preview && preview !== "loading" ? preview : null;
}

export function preparePreviews(photos: readonly PendingPhotoUpload[]): void {
  for (const photo of photos) {
    if (previews.has(photo.id) || !photo.blob) continue;
    previews.set(photo.id, "loading");
    void runPreview(async () => {
      if (!previews.has(photo.id)) return;
      const file = new File([photo.blob], photo.fileName, { type: photo.mimeType });
      // Decodificação travada: mostra o arquivo inteiro, sem segurar a vez das outras imagens.
      const thumbnail = await withDeadline(PREVIEW_TIMEOUT_MS, () => createPreviewObjectUrl(file)).catch(() => URL.createObjectURL(photo.blob));
      const preview = { thumbnail, full: URL.createObjectURL(photo.blob) };
      // A sessão acabou, ou a foto foi removida, enquanto a imagem era gerada.
      if (!previews.has(photo.id)) return revoke(preview);
      previews.set(photo.id, preview);
      publish();
    }).catch(() => void previews.delete(photo.id));
  }
}

export function releasePreview(id: string): void {
  revoke(previews.get(id));
  previews.delete(id);
}
