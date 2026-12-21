import { describeDraftDeletion, type DraftPhotos } from "@/modules/torres-vistoria/draft/lib/draft-deletion";
import { ConfirmDialog } from "@/shared/components/confirm-dialog";

interface DraftDeletionDialogProps {
  /** `null`: fechado. */
  photos: DraftPhotos | null;
  busy: boolean;
  onCancel: () => void;
  onContinueDraft: () => void;
  onConfirm: (confirmedPhotoIds: string[]) => void;
}

/** Segunda etapa de "Excluir rascunho": só o botão dela exclui. */
export function DraftDeletionDialog({ photos, busy, onCancel, onContinueDraft, onConfirm }: DraftDeletionDialogProps) {
  if (!photos) return null;
  const { title, description, canDelete } = describeDraftDeletion(photos);
  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onCancel();
      }}
      title={title}
      description={description}
      cancelLabel="Voltar sem excluir"
      confirmLabel={canDelete ? "Excluir definitivamente" : "Continuar vistoria"}
      destructive={canDelete}
      loading={busy}
      onConfirm={() => (canDelete ? onConfirm(photos.sentIds) : onContinueDraft())}
    />
  );
}
