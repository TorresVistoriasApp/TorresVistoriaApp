import { useEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router-dom";
import { DraftDeletionDialog } from "@/modules/torres-vistoria/draft/components/draft-deletion-dialog";
import type { DraftPhotos } from "@/modules/torres-vistoria/draft/lib/draft-deletion";
import { DraftRecoveryModal } from "@/modules/torres-vistoria/draft/components/draft-recovery-modal";
import {
  useActiveDraft,
  useDeleteDraft,
  useDraftCleanup,
  useDraftRecoveryActions,
} from "@/modules/torres-vistoria/draft/hooks/use-draft-recovery";
import { useOfflineSyncEngine } from "@/modules/torres-vistoria/draft/hooks/use-offline-sync";
import { useAuth } from "@/core/auth/use-auth";
import { useToast } from "@/shared/hooks/use-toast";
import { ROUTE_SLUGS } from "@/config/routes";
import { draftService } from "@/modules/torres-vistoria/draft/services/draft-service";

export function DraftSystemProvider({ children }: { children: React.ReactNode }) {
  const { user } = useAuth();
  const location = useLocation();
  const { toast } = useToast();
  const { data: activeDraft, isLoading } = useActiveDraft();
  const deleteDraft = useDeleteDraft();
  const cleanup = useDraftCleanup();
  const { continueDraft, startAnother } = useDraftRecoveryActions();
  const [dismissed, setDismissed] = useState(false);
  const [inspecting, setInspecting] = useState(false);
  const [deletion, setDeletion] = useState<DraftPhotos | null>(null);
  const cleanupRanRef = useRef(false);

  useOfflineSyncEngine();

  useEffect(() => {
    if (!user || cleanupRanRef.current) return;
    cleanupRanRef.current = true;
    cleanup.mutate();
    // Executa limpeza de rascunhos expirados apenas uma vez por sessão.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user]);

  const shouldOpenModal = useMemo(() => {
    if (isLoading || !activeDraft || dismissed) return false;

    const onWizardRoute =
      location.pathname.includes(`/${ROUTE_SLUGS.inspections}/`) &&
      (location.pathname.includes(`/${ROUTE_SLUGS.edit}`) ||
        location.pathname.includes(`/${ROUTE_SLUGS.photos}`) ||
        location.pathname.includes(`/${ROUTE_SLUGS.checklist}`) ||
        location.pathname.includes(`/${ROUTE_SLUGS.report}`) ||
        location.pathname.endsWith(`/${ROUTE_SLUGS.new}`));

    if (onWizardRoute && location.pathname.includes(activeDraft.id)) {
      return false;
    }

    return true;
  }, [activeDraft, dismissed, isLoading, location.pathname]);

  useEffect(() => {
    setDismissed(false);
    setDeletion(null);
  }, [activeDraft?.id]);

  /** Primeira etapa: só consulta. Sem saber o que seria apagado, a exclusão não é oferecida. */
  const askDelete = async () => {
    if (!activeDraft) return;
    setInspecting(true);
    try {
      setDeletion(await draftService.inspectDraftPhotos(activeDraft.id));
    } catch {
      toast({
        title: "Não foi possível verificar as fotos deste rascunho",
        description: "Nada foi excluído. Confira a conexão e tente novamente.",
        type: "error",
      });
    } finally {
      setInspecting(false);
    }
  };

  const confirmDelete = async (confirmedPhotoIds: string[]) => {
    if (!activeDraft) return;
    try {
      await deleteDraft.mutateAsync({ id: activeDraft.id, confirmedPhotoIds });
      setDismissed(true);
      toast("Rascunho excluído.");
    } catch (error) {
      toast(error instanceof Error ? error.message : "Erro ao excluir rascunho");
    } finally {
      setDeletion(null);
    }
  };

  const resume = () => {
    if (!activeDraft) return;
    setDeletion(null);
    setDismissed(true);
    continueDraft(activeDraft);
  };

  /** O rascunho atual não é excluído: fica na lista de vistorias. */
  const handleStartNew = () => {
    setDismissed(true);
    startAnother();
    toast("O rascunho anterior foi mantido na lista de vistorias.");
  };

  return (
    <>
      {children}
      <DraftRecoveryModal
        draft={activeDraft ?? null}
        open={shouldOpenModal && deletion === null}
        onOpenChange={(open) => {
          if (!open) setDismissed(true);
        }}
        onContinue={resume}
        onDelete={() => void askDelete()}
        onStartNew={handleStartNew}
        isBusy={inspecting || deleteDraft.isPending}
      />
      <DraftDeletionDialog
        photos={activeDraft ? deletion : null}
        busy={deleteDraft.isPending}
        onCancel={() => setDeletion(null)}
        onContinueDraft={resume}
        onConfirm={(ids) => void confirmDelete(ids)}
      />
    </>
  );
}
