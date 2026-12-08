import { History, Trash2, X } from "lucide-react";
import { Button } from "@/shared/ui/button";
import type { LegacyCapturePhoto } from "@/modules/torres-vistoria/domain/photos/legacy-capture-photos";
import type { InspectionPhoto } from "@/modules/torres-vistoria/services/photo-service";

type LegacyItem = LegacyCapturePhoto<InspectionPhoto>;

export const LEGACY_RECORD_BADGE = "Registro anterior";
export const LEGACY_RECORDS_GUIDANCE =
  "Fotos registradas em categorias de versões anteriores. Podem ser visualizadas ou removidas; não recebem novas fotos.";

interface PhotoLegacyGalleryProps {
  items: LegacyItem[];
  onView: (item: LegacyItem) => void;
}

/** Miniaturas dos registros anteriores. Sem botão de captura. */
export function PhotoLegacyGallery({ items, onView }: PhotoLegacyGalleryProps) {
  return (
    <ul className="grid grid-cols-2 gap-2 sm:grid-cols-3 sm:gap-2.5 lg:grid-cols-4">
      {items.map((item) => {
        const imageUrl = item.photo.thumbnail_url || item.photo.public_url || undefined;
        return (
          <li key={item.photo.id}>
            <button
              type="button"
              onClick={() => item.photo.public_url && onView(item)}
              disabled={!item.photo.public_url}
              aria-label={`Visualizar ${item.label} (${LEGACY_RECORD_BADGE.toLowerCase()})`}
              className="relative w-full overflow-hidden rounded-xl border border-border bg-card text-left shadow-soft transition-shadow duration-150 hover:shadow-elevated disabled:opacity-70"
            >
              <span className="relative block aspect-[4/3] w-full bg-muted">
                {imageUrl ? (
                  <img src={imageUrl} alt={item.label} className="h-full w-full object-cover" loading="lazy" />
                ) : (
                  <span className="flex h-full items-center justify-center text-[10px] text-muted-foreground">
                    Imagem indisponível
                  </span>
                )}
                <span className="absolute left-1 top-1 inline-flex items-center gap-1 rounded-full bg-canvas/90 px-1.5 py-0.5 text-[10px] font-semibold text-muted-foreground shadow-soft">
                  <History className="size-3" aria-hidden />
                  {LEGACY_RECORD_BADGE}
                </span>
              </span>
              <span className="block border-t border-border px-1.5 py-1.5 text-[11px] font-semibold leading-tight text-foreground sm:text-xs">
                {item.label}
              </span>
            </button>
          </li>
        );
      })}
    </ul>
  );
}

interface PhotoLegacyPreviewProps {
  item: LegacyItem;
  confirmingRemoval: boolean;
  canRemove: boolean;
  onClose: () => void;
  onRequestRemoval: () => void;
  onCancelRemoval: () => void;
  onConfirmRemoval: () => void;
}

/**
 * Visualização de um registro anterior. "Remover" só pede confirmação; a exclusão
 * acontece em "Confirmar remoção". Não existe ação de captura nesta tela.
 */
export function PhotoLegacyPreview({
  item,
  confirmingRemoval,
  canRemove,
  onClose,
  onRequestRemoval,
  onCancelRemoval,
  onConfirmRemoval,
}: PhotoLegacyPreviewProps) {
  return (
    <div
      className="fixed inset-0 z-[60] flex flex-col items-center justify-center bg-black/85 p-4"
      role="dialog"
      aria-modal="true"
      aria-label={`${item.label} — ${LEGACY_RECORD_BADGE.toLowerCase()}`}
    >
      <button type="button" className="absolute inset-0" aria-label="Fechar visualização" onClick={onClose} />
      <Button
        variant="ghost"
        size="icon"
        className="absolute right-4 top-4 z-10 text-white hover:bg-white/20"
        aria-label="Fechar visualização"
        onClick={onClose}
      >
        <X className="size-5" aria-hidden />
      </Button>
      <figure className="relative z-10 flex max-h-[75vh] w-full max-w-lg flex-col items-center">
        {item.photo.public_url ? (
          <img src={item.photo.public_url} alt={item.label} className="max-h-[65vh] w-full rounded-lg object-contain" />
        ) : null}
        <figcaption className="mt-3 space-y-1 text-center text-sm text-white">
          <p className="font-semibold">{item.label}</p>
          <p className="text-xs text-white/80">{LEGACY_RECORD_BADGE}</p>
        </figcaption>

        {canRemove && !confirmingRemoval && (
          <Button
            type="button"
            variant="outline"
            className="mt-4 touch-target border-white/30 bg-white/10 text-white hover:bg-white/20"
            onClick={onRequestRemoval}
          >
            <Trash2 className="mr-2 size-4" aria-hidden />
            Remover
          </Button>
        )}

        {canRemove && confirmingRemoval && (
          <div role="alertdialog" aria-label="Confirmar remoção" className="mt-4 w-full rounded-lg bg-white/10 p-3 text-center text-white">
            <p className="text-sm">
              Remover esta foto ({item.label})? Ela será excluída deste registro e não poderá ser recapturada nesta
              categoria.
            </p>
            <div className="mt-3 flex justify-center gap-2">
              <Button
                type="button"
                variant="outline"
                className="touch-target border-white/30 bg-white/10 text-white hover:bg-white/20"
                onClick={onCancelRemoval}
              >
                Cancelar
              </Button>
              <Button type="button" variant="destructive" className="touch-target" onClick={onConfirmRemoval}>
                Confirmar remoção
              </Button>
            </div>
          </div>
        )}
      </figure>
    </div>
  );
}
