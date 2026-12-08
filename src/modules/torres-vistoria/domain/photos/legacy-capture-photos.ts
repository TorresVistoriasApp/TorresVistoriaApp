import {
  PHOTO_CAPTURE_SECTIONS,
  getPhotoCategoryLabel,
  photoMatchesCategory,
} from "@/modules/torres-vistoria/domain/photos/photo-catalog";
import { isPendingPhotoId } from "@/modules/torres-vistoria/domain/photos/photo-progress";

/**
 * Registros anteriores na tela de captura (somente leitura + remoção individual).
 *
 * Uma foto é "registro anterior" quando NENHUMA categoria do fluxo de captura a
 * aceita pelo mesmo critério usado pelos espaços (`photoMatchesCategory`). Assim o
 * quadro histórico é o complemento exato dos espaços atuais: nenhuma foto aparece
 * nos dois lugares. A visibilidade (ex.: Blindagem) é ignorada de propósito — fotos
 * de categorias atuais ocultas pelo contexto não são registros anteriores.
 *
 * Nada aqui altera a categoria gravada da foto nem a associa a um novo espaço.
 */

export const LEGACY_CAPTURE_SECTION_KEY = "REGISTROS_ANTERIORES";
export const LEGACY_CAPTURE_SECTION_TITLE = "Registros anteriores";

const CAPTURE_CATEGORY_KEYS: readonly string[] = PHOTO_CAPTURE_SECTIONS.flatMap((section) =>
  section.categories.map((category) => category.key),
);

type PhotoLike = { id: string; category: string };

export type LegacyCapturePhoto<T extends PhotoLike> = {
  photo: T;
  /** Nome original da categoria gravada (ou o identificador, se desconhecido). */
  label: string;
};

/** A foto é aceita por algum espaço do fluxo de captura atual. */
export function matchesCurrentCaptureCategory(photoCategory: string): boolean {
  return CAPTURE_CATEGORY_KEYS.some((key) => photoMatchesCategory(photoCategory, key));
}

/** Fotos confirmadas que não pertencem a nenhum espaço atual, na ordem recebida. */
export function selectLegacyCapturePhotos<T extends PhotoLike>(
  photos: readonly T[],
): LegacyCapturePhoto<T>[] {
  return photos
    .filter((photo) => !isPendingPhotoId(photo.id) && !matchesCurrentCaptureCategory(photo.category))
    .map((photo) => ({ photo, label: getPhotoCategoryLabel(photo.category) }));
}

// ─── Visualização e remoção com confirmação ───────────────────────────────────

/** Estado da visualização de um registro anterior (`null` = fechada). */
export type LegacyPhotoPreviewState<T extends PhotoLike> = {
  item: LegacyCapturePhoto<T>;
  confirmingRemoval: boolean;
} | null;

export function openLegacyPhotoPreview<T extends PhotoLike>(
  item: LegacyCapturePhoto<T>,
): LegacyPhotoPreviewState<T> {
  return { item, confirmingRemoval: false };
}

/** Primeiro passo: pede confirmação. Não exclui nada. */
export function requestLegacyPhotoRemoval<T extends PhotoLike>(
  state: LegacyPhotoPreviewState<T>,
): LegacyPhotoPreviewState<T> {
  return state ? { ...state, confirmingRemoval: true } : state;
}

/** Cancela a confirmação: volta à visualização, sem nenhuma alteração. */
export function cancelLegacyPhotoRemoval<T extends PhotoLike>(
  state: LegacyPhotoPreviewState<T>,
): LegacyPhotoPreviewState<T> {
  return state ? { ...state, confirmingRemoval: false } : state;
}

/**
 * Confirma: exclui SOMENTE a foto visualizada (pelo fluxo de exclusão existente,
 * recebido em `onDelete`) e fecha a visualização. Não há caminho para captura:
 * a categoria antiga nunca recebe nova foto. Sem confirmação prévia, não faz nada.
 */
export function confirmLegacyPhotoRemoval<T extends PhotoLike>(
  state: LegacyPhotoPreviewState<T>,
  onDelete: (photo: T) => void,
): LegacyPhotoPreviewState<T> {
  if (!state?.confirmingRemoval) return state;
  onDelete(state.item.photo);
  return null;
}
