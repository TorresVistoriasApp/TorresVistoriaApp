import { describeCatalogError } from "@/app/torres/torres-catalog";
import { torresErrorKind } from "@/core/auth/torres";
import { isTorresApiError, type TorresPhoto, type TorresPhotoList, type TorresVistoriaApi } from "@/infra/torres-api";
import { PHOTO_CAPTURE_SECTIONS } from "@/modules/torres-vistoria/domain/photos/photo-catalog";

/**
 * Fotos da vistoria no modo Torres (P1.6.7), sem React.
 *
 * - Catálogo: o OFICIAL do frontend (PHOTO_CAPTURE_SECTIONS: nomes, descrições, obrigatórias, quantidade). O backend
 *   tem a cópia mínima (chave, tipo, máximo) e recusa categoria fora dele; o teste de paridade mantém os dois iguais.
 * - Lista e arquivos no React Query do modo Torres, esvaziado a cada fronteira de sessão e de empresa. O arquivo de
 *   cada foto vem da API (nunca URL do armazenamento) e vira `blob:` só enquanto a tela está aberta. Nada vai para o
 *   armazenamento do navegador.
 * - A empresa e o responsável nunca são parâmetros: o backend usa os da sessão.
 */

export const TORRES_PHOTOS_QUERY_KEY = ["torres", "vistoria", "photos"] as const;

export function photosQueryOptions(api: Pick<TorresVistoriaApi, "listInspectionPhotos">, inspectionId: string) {
  return {
    queryKey: [...TORRES_PHOTOS_QUERY_KEY, inspectionId] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.listInspectionPhotos(inspectionId, { signal }),
    retry: false,
    staleTime: 30_000,
  };
}

/** Arquivo de uma foto: o conteúdo de um id nunca muda (imutável no banco), então não envelhece. */
export function photoContentQueryOptions(api: Pick<TorresVistoriaApi, "getInspectionPhotoContent">, inspectionId: string, photoId: string) {
  return {
    queryKey: [...TORRES_PHOTOS_QUERY_KEY, inspectionId, "content", photoId] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.getInspectionPhotoContent(inspectionId, photoId, { signal }),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    gcTime: 5 * 60_000,
  };
}

export interface PhotoCategoryView {
  key: string;
  name: string;
  description: string;
  required: boolean;
  maxCount: number;
  photos: TorresPhoto[];
  /** Ainda aceita foto (vaga). */
  open: boolean;
}

export interface PhotoSectionView {
  key: string;
  name: string;
  description: string;
  categories: PhotoCategoryView[];
}

export interface PhotoSummary {
  /** Categorias obrigatórias e quantas têm foto. */
  required: number;
  requiredDone: number;
  photos: number;
}

/** Catálogo oficial + fotos armazenadas, na ordem do catálogo. Fotos de categoria fora do catálogo não aparecem. */
export function buildPhotoSections(list: Pick<TorresPhotoList, "photos">): PhotoSectionView[] {
  const byCategory = new Map<string, TorresPhoto[]>();
  for (const photo of list.photos) byCategory.set(photo.category, [...(byCategory.get(photo.category) ?? []), photo]);
  return PHOTO_CAPTURE_SECTIONS.map((section) => ({
    key: section.key,
    name: section.name,
    description: section.description,
    categories: [...section.categories]
      .sort((a, b) => a.sortOrder - b.sortOrder)
      .map((category) => {
        const photos = byCategory.get(category.key) ?? [];
        return {
          key: category.key,
          name: category.name,
          description: category.description,
          required: category.required,
          maxCount: category.maxCount,
          photos,
          open: photos.length < category.maxCount,
        };
      }),
  }));
}

export function summarizePhotos(sections: readonly PhotoSectionView[]): PhotoSummary {
  const categories = sections.flatMap((section) => section.categories);
  const required = categories.filter((category) => category.required);
  return {
    required: required.length,
    requiredDone: required.filter((category) => category.photos.length > 0).length,
    photos: categories.reduce((sum, category) => sum + category.photos.length, 0),
  };
}

/** Lista com a foto nova (sem repetir), como a próxima consulta devolveria. */
export const withPhoto = (list: TorresPhotoList, photo: TorresPhoto): TorresPhotoList =>
  list.photos.some((entry) => entry.id === photo.id) ? list : { ...list, photos: [...list.photos, photo] };
export const withoutPhoto = (list: TorresPhotoList, photoId: string): TorresPhotoList => ({ ...list, photos: list.photos.filter((photo) => photo.id !== photoId) });

/** SHA-256 do arquivo, em hexadecimal: reconhece se um envio sem resposta chegou a ser gravado. */
export async function sha256Hex(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * O envio falhou SEM resposta conclusiva (rede, servidor, resposta fora do contrato): a foto pode ter sido gravada.
 * Nesses casos a tela recarrega a lista e procura o mesmo conteúdo antes de oferecer nova tentativa.
 */
export function isAmbiguousUploadError(error: unknown): boolean {
  return ["network", "server", "unavailable", "invalid_response"].includes(torresErrorKind(error) ?? "");
}

/** Mensagem do erro de envio, leitura ou exclusão (sem detalhe técnico). */
export function describePhotoError(error: unknown): string {
  if (error instanceof RangeError) return error.message;
  const code = isTorresApiError(error) ? error.code : null;
  switch (code) {
    case "PHOTO_CATEGORY_FULL":
      return "Esta categoria já tem foto. Remova a atual para enviar outra.";
    case "PHOTO_LIMIT_REACHED":
      return "A vistoria já tem o número máximo de fotos.";
    case "PHOTO_INVALID_CONTENT":
      return "O arquivo não é uma imagem válida. Tire outra foto ou escolha outra imagem.";
    case "PHOTO_TOO_LARGE":
      return "A foto passa de 2 MB. Tire outra foto ou escolha uma imagem menor.";
    case "PHOTO_STORAGE_UNAVAILABLE":
      return "O armazenamento de fotos está indisponível. Tente novamente em instantes.";
    case "INSPECTION_INVALID_STATE":
      return "A vistoria não é mais um rascunho: as fotos ficam só para consulta.";
    case "PHOTO_NOT_FOUND":
      return "A foto não existe mais. A lista foi atualizada.";
    case "INSPECTION_NOT_FOUND":
      return "A vistoria não foi encontrada ou não está mais disponível para a sua conta.";
    default:
      break;
  }
  switch (torresErrorKind(error)) {
    case "unauthorized":
    case "session_changed":
    case "network":
    case "unavailable":
    case "rate_limited":
      return describeCatalogError(error);
    case "forbidden":
      return "Seu acesso não permite alterar as fotos desta vistoria.";
    case "validation":
      return "A foto foi recusada. Tire outra foto ou escolha outra imagem.";
    default:
      return "Não foi possível concluir. Tente novamente.";
  }
}
