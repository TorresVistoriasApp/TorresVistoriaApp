import { format } from "date-fns";
import { ptBR } from "date-fns/locale";
import { FileWarning } from "lucide-react";
import { Button } from "@/shared/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/ui/dialog";
import { formatPlate } from "@/shared/lib/formatters";
import type { ActiveDraftSummary } from "@/modules/torres-vistoria/draft/types";

type DraftRecoveryModalProps = {
  draft: ActiveDraftSummary | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onContinue: () => void;
  onDelete: () => void;
  onStartNew: () => void;
  isBusy?: boolean;
};

export function DraftRecoveryModal({
  draft,
  open,
  onOpenChange,
  onContinue,
  onDelete,
  onStartNew,
  isBusy = false,
}: DraftRecoveryModalProps) {
  if (!draft) return null;

  const createdAt = format(new Date(draft.created_at), "dd/MM/yyyy 'às' HH:mm", {
    locale: ptBR,
  });
  const updatedAt = format(new Date(draft.updated_at), "dd/MM/yyyy 'às' HH:mm", {
    locale: ptBR,
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="w-[calc(100%-2rem)] max-w-sm gap-5"
        onPointerDownOutside={(e) => e.preventDefault()}
      >
        <DialogHeader className="space-y-0 pr-10">
          <div className="flex items-start gap-3 sm:gap-4">
            <div className="mt-0.5 flex size-11 shrink-0 items-center justify-center rounded-full border border-warning-border bg-warning-subtle text-warning">
              <FileWarning className="size-5" aria-hidden />
            </div>
            <div className="min-w-0 space-y-1.5 text-left">
              <DialogTitle className="leading-snug">Encontramos uma vistoria em andamento</DialogTitle>
              <DialogDescription>
                Você possui um rascunho salvo automaticamente. Deseja continuar de onde parou?
              </DialogDescription>
            </div>
          </div>
        </DialogHeader>

        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-2.5 rounded-lg border border-border bg-muted px-4 py-3.5 text-sm sm:gap-x-6">
          <dt className="text-muted-foreground">Cliente</dt>
          <dd className="font-medium">{draft.client_name}</dd>
          <dt className="text-muted-foreground">Placa</dt>
          <dd className="font-medium tabular-nums">{formatPlate(draft.plate)}</dd>
          <dt className="text-muted-foreground">Progresso</dt>
          <dd className="font-semibold text-primary tabular-nums">{draft.completion_percent}%</dd>
          <dt className="text-muted-foreground">Iniciada em</dt>
          <dd className="tabular-nums">{createdAt}</dd>
          <dt className="text-muted-foreground">Última alteração</dt>
          <dd className="tabular-nums">{updatedAt}</dd>
        </dl>

        <DialogFooter className="flex-col gap-2 sm:flex-col sm:items-stretch">
          <Button className="w-full touch-target" onClick={onContinue} disabled={isBusy}>
            Continuar vistoria
          </Button>
          <Button
            variant="outline"
            className="w-full touch-target h-auto min-h-11 whitespace-normal"
            onClick={onStartNew}
            disabled={isBusy}
          >
            Iniciar nova vistoria (manter este rascunho)
          </Button>
          <Button
            variant="ghost"
            className="w-full touch-target text-destructive hover:text-destructive"
            onClick={onDelete}
            disabled={isBusy}
          >
            Excluir rascunho
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
