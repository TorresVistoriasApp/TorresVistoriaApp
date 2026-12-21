import type { LocalPhoto, LocalPhotoState, LocalPhotosReport, PhotoChange } from "@/modules/torres-vistoria/draft/lib/photo-outbox";
import { format } from "date-fns";
import { getPhotoCategoryLabel } from "@/modules/torres-vistoria/domain/photos/photo-catalog";
import type { PendingPhotoUpload } from "@/modules/torres-vistoria/draft/lib/offline-store";
import type { InspectionPhoto } from "@/modules/torres-vistoria/services/photo-service";

/** Fotos do aparelho no formato das telas, e a lista única com as do servidor. Sem React. */

export const PHOTO_STATE_LABELS: Record<LocalPhotoState, string> = {
  saving: "Gravando no aparelho…",
  stored: "Salva no aparelho",
  sending: "Enviando",
  confirmed: "Enviada e confirmada",
  failed: "Falha no envio — aguardando nova tentativa",
  unprotected: "Falha na gravação local — ação necessária",
};

export interface PhotoPreview {
  full: string;
  thumbnail: string;
}

/** O prefixo `pending-` a exclui de toda contagem de fotos concluídas (`isPendingPhotoId`). */
export function toInspectionPhoto({ photo, state }: LocalPhoto, preview: PhotoPreview | null): InspectionPhoto {
  const { metadata = {} } = photo;
  return {
    id: `pending-${photo.photoId ?? photo.id}`,
    inspection_id: photo.inspectionId,
    tenant_id: photo.tenantId,
    category: photo.category,
    section_key: metadata.sectionKey ?? null,
    subcategory: metadata.subcategory ?? null,
    display_name: metadata.displayName ?? null,
    sort_order: metadata.sortOrder ?? photo.position ?? null,
    is_required: metadata.isRequired ?? null,
    storage_path: "",
    public_url: preview?.full ?? null,
    thumbnail_url: preview?.thumbnail ?? null,
    file_size: photo.blob?.size ?? null,
    mime_type: photo.mimeType,
    content_hash: null,
    width: null,
    height: null,
    resolution: null,
    latitude: photo.latitude ?? null,
    longitude: photo.longitude ?? null,
    gps_accuracy: photo.gpsAccuracy ?? null,
    captured_at: photo.createdAt,
    device_model: metadata.deviceModel ?? null,
    device_os: metadata.deviceOs ?? null,
    uploaded_by: photo.uploadedBy ?? null,
    status: state === "sending" ? "UPLOADING" : "CAPTURED",
    damage_location: metadata.damageLocation ?? null,
    damage_category: metadata.damageCategory ?? null,
    damage_severity: metadata.damageSeverity ?? null,
    complementary_name: metadata.complementaryName ?? null,
    complementary_category: metadata.complementaryCategory ?? null,
    ai_validation: null,
    watermark_applied: false,
    created_at: photo.createdAt,
    local: { entryId: photo.id, state, lastError: photo.lastError ?? null },
  };
}

/**
 * Lista única, na ordem da captura. A do servidor vence a cópia local da mesma foto.
 * `server` indefinido (sem rede, sem resposta): as cópias já confirmadas aparecem no lugar.
 * Com a lista do servidor em mãos, uma confirmada que não está nela foi removida lá.
 *
 * Foto que aqui ainda não foi confirmada aparece com o estado DAQUI, mesmo que o servidor já tenha
 * o registro: o registro sozinho não comprova o arquivo, e ela não pode contar como concluída.
 */
export function mergeInspectionPhotos(
  server: readonly InspectionPhoto[] | undefined,
  local: readonly LocalPhoto[],
  previewOf: (photo: LocalPhoto["photo"]) => PhotoPreview | null = () => null,
): InspectionPhoto[] {
  const own = local.filter(({ state }) => state !== "confirmed" || server === undefined);
  const listed = provenPhotos(server, local);
  if (own.length === 0) return listed;
  const time = (photo: InspectionPhoto) => Date.parse(photo.captured_at ?? photo.created_at) || 0;
  return [...listed, ...own.map((item) => toInspectionPhoto(item, previewOf(item.photo)))].sort((a, b) => time(a) - time(b));
}

/** As do servidor, menos as que este aparelho ainda não conseguiu confirmar. É o que pode entrar em laudo. */
export function provenPhotos(server: readonly InspectionPhoto[] | undefined, local: readonly LocalPhoto[]): InspectionPhoto[] {
  const unproven = new Set(local.filter(({ state }) => state !== "confirmed").map(({ photo }) => photo.photoId ?? photo.id));
  return (server ?? []).filter(({ id }) => !unproven.has(id));
}

/** A lista em tela com a mudança já aplicada, antes de o disco poder responder. */
export function applyLocalChange(current: LocalPhotosReport | undefined, { local, removedId, inMemory }: PhotoChange): LocalPhotosReport {
  const report = current ?? { photos: [], disk: "waiting" as const, inMemory: 0 };
  const changedId = local?.photo.id ?? removedId;
  const photos = report.photos.filter(({ photo }) => photo.id !== changedId);
  if (local) photos.push(local);
  photos.sort((a, b) => (a.photo.createdAt ?? "").localeCompare(b.photo.createdAt ?? ""));
  return { ...report, photos, inMemory: inMemory ?? report.inMemory };
}

/**
 * O que dizer quando o disco não respondeu. Só orienta a recarregar quando a leitura FALHOU e não há
 * nenhuma foto que se perderia com isso.
 */
export function describeDiskReading({ disk, inMemory }: Pick<LocalPhotosReport, "disk" | "inMemory">): string | null {
  if (disk === "ok") return null;
  if (disk === "waiting") {
    return inMemory > 0
      ? "O aparelho está ocupado gravando. Aguarde e mantenha esta página aberta; as demais fotos guardadas aparecem em seguida."
      : "O aparelho está demorando para mostrar as fotos guardadas. Aguarde e mantenha esta página aberta.";
  }
  return inMemory > 0
    ? "Não foi possível ler as fotos já guardadas neste aparelho. Mantenha esta página aberta: há foto que só existe nela. Em “Fotos no aparelho”, no topo da tela, salve o arquivo."
    : "Não foi possível ler as fotos guardadas neste aparelho. Recarregue a página; não limpe os dados do navegador.";
}

/** Foto a mostrar num espaço que só comporta uma: primeiro a que pede atenção. */
export function pickSlotPhoto(photos: readonly InspectionPhoto[]): InspectionPhoto | undefined {
  const urgency: LocalPhotoState[] = ["unprotected", "failed", "saving", "stored", "sending"];
  for (const state of urgency) {
    const found = photos.filter((photo) => photo.local?.state === state).at(-1);
    if (found) return found;
  }
  return photos.at(-1);
}

/** Como a vistoria é identificada sem consultar o servidor, que pode não tê-la mais. */
export function describeInspection({ inspectionLabel, inspectionId }: Pick<PendingPhotoUpload, "inspectionLabel" | "inspectionId">): string {
  return `Vistoria ${inspectionLabel ?? `(código ${inspectionId.slice(0, 8)})`}`;
}

const EXTENSIONS: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "image/heic": "heic", "image/heif": "heif" };

/** O arquivo ORIGINAL, byte a byte, com um nome que diz de onde veio. */
export function originalPhotoFile(photo: PendingPhotoUpload): File {
  const slug = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase();
  const extension = /\.([a-z0-9]{2,5})$/i.exec(photo.fileName)?.[1]?.toLowerCase() ?? EXTENSIONS[photo.mimeType] ?? "jpg";
  const taken = format(new Date(photo.createdAt), "yyyyMMdd-HHmmss");
  // O começo do UUID evita que duas fotos do mesmo segundo se sobrescrevam.
  const name = [describeInspection(photo), getPhotoCategoryLabel(photo.category), taken, photo.id.slice(0, 8)].map(slug).join("_");
  return new File([photo.blob], `${name}.${extension}`, { type: photo.mimeType });
}

export interface PhotoSyncSummary {
  /** A gravação no aparelho ainda não terminou. */
  saving: number;
  unprotected: number;
  /** Guardadas neste aparelho e ainda não confirmadas pelo servidor. */
  unsent: number;
  failed: number;
}

export function summarizePhotoSync(photos: readonly InspectionPhoto[]): PhotoSyncSummary {
  const count = (...states: LocalPhotoState[]) => photos.filter((photo) => photo.local && states.includes(photo.local.state)).length;
  return { saving: count("saving"), unprotected: count("unprotected"), unsent: count("stored", "sending", "failed"), failed: count("failed") };
}

const photosText = (count: number) => (count === 1 ? "1 foto" : `${count} fotos`);

/** O que o aviso do rascunho pode afirmar sobre as fotos. `null`: nenhuma depende deste aparelho. */
export function describePhotoSync({ saving, unprotected, unsent, failed }: PhotoSyncSummary, reading: Pick<LocalPhotosReport, "disk" | "inMemory">): { text: string; urgent: boolean } | null {
  if (unprotected > 0) {
    return { urgent: true, text: `${photosText(unprotected)} NÃO ${unprotected === 1 ? "foi salva" : "foram salvas"} no aparelho. Ação necessária: não feche esta página.` };
  }
  if (saving > 0) return { urgent: false, text: `${photosText(saving)} ainda sendo ${saving === 1 ? "gravada" : "gravadas"} no aparelho. Não feche esta página.` };
  const problem = describeDiskReading(reading);
  if (problem) return { urgent: reading.disk === "failed", text: problem };
  if (unsent === 0) return null;
  const failure = failed > 0 ? ` (${failed} com falha no envio, aguardando nova tentativa)` : "";
  return {
    urgent: failed > 0,
    text: `${photosText(unsent)} ${unsent === 1 ? "salva" : "salvas"} só neste aparelho, ainda sem confirmação do servidor${failure}. Não saia da conta nem limpe os dados do navegador.`,
  };
}

/** Por que o laudo não pode ser emitido agora. O servidor recusa fotos depois da emissão: as pendentes se perderiam. */
export function photoEmissionBlocker({ saving, unprotected, unsent }: PhotoSyncSummary, reading: Pick<LocalPhotosReport, "disk" | "inMemory">): string | null {
  const problem = describeDiskReading(reading);
  if (problem) return `O laudo não pode ser emitido agora. ${problem}`;
  const count = saving + unprotected + unsent;
  if (count === 0) return null;
  return `${count === 1 ? "1 foto ainda não foi enviada" : `${count} fotos ainda não foram enviadas`}. Em “Fotos no aparelho”, no topo da tela, envie-as, ou salve o arquivo e remova-as, antes de emitir o laudo: depois da emissão o servidor não aceita mais fotos.`;
}
