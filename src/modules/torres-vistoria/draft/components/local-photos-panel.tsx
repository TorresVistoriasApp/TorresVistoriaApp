import { useState } from "react";
import { Download, ImageOff, Images, RefreshCw, Trash2 } from "lucide-react";
import { PhotoSyncBadge } from "@/modules/torres-vistoria/components/photos/photo-sync-badge";
import { getPhotoCategoryLabel } from "@/modules/torres-vistoria/domain/photos/photo-catalog";
import { describeDiskReading, describeInspection, originalPhotoFile, toInspectionPhoto } from "@/modules/torres-vistoria/draft/lib/local-photos";
import { previewOf } from "@/modules/torres-vistoria/draft/lib/local-photo-previews";
import type { LocalPhoto } from "@/modules/torres-vistoria/draft/lib/photo-outbox";
import { useAllLocalPhotos, useLocalPhotoActions } from "@/modules/torres-vistoria/hooks/use-photos";
import type { InspectionPhoto } from "@/modules/torres-vistoria/services/photo-service";
import { useToast } from "@/shared/hooks/use-toast";
import { formatDateTime } from "@/shared/lib/formatters";
import { saveFileToDevice } from "@/shared/lib/save-file";
import { Button } from "@/shared/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/shared/ui/dialog";

interface LocalPhotoRowProps {
  item: LocalPhoto;
  /** Endereços da imagem; `null` enquanto ela é preparada. */
  image: { full: string; thumbnail: string } | null;
  onSave: (item: LocalPhoto) => void;
  onRetry: (photo: InspectionPhoto) => void;
  onRemove: (photo: InspectionPhoto) => void;
}

/** Uma foto guardada: tudo o que aparece vem do aparelho, nada depende de a vistoria existir. */
export function LocalPhotoRow({ item, image, onSave, onRetry, onRemove }: LocalPhotoRowProps) {
  const [expanded, setExpanded] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [broken, setBroken] = useState(false);
  const { photo, state } = item;
  const view = toInspectionPhoto(item, image);
  const category = photo.metadata?.displayName ?? getPhotoCategoryLabel(photo.category);
  const canRetry = state === "stored" || state === "failed" || state === "unprotected";

  return (
    <li className="space-y-2 rounded-xl border border-border bg-card p-3">
      <div className="flex gap-3">
        <button
          type="button"
          className="flex size-20 shrink-0 items-center justify-center overflow-hidden rounded-lg bg-muted"
          onClick={() => setExpanded((open) => !open)}
          aria-expanded={expanded}
          aria-label={`${expanded ? "Reduzir" : "Ampliar"} foto: ${category}`}
        >
          {image && !broken ? (
            <img src={image.thumbnail} alt={category} className="size-full object-cover" onError={() => setBroken(true)} />
          ) : (
            <ImageOff className="size-5 text-muted-foreground" aria-hidden />
          )}
        </button>
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-bold">{describeInspection(photo)}</p>
          <p className="text-xs text-foreground">{category}</p>
          <p className="text-xs text-muted-foreground">{formatDateTime(photo.createdAt)}</p>
          <PhotoSyncBadge photo={view} className="w-fit" />
        </div>
      </div>

      {photo.lastError && (state === "failed" || state === "unprotected") && <p className="text-xs text-foreground">Motivo: {photo.lastError}</p>}
      {broken && <p className="text-xs text-muted-foreground">Este navegador não mostra este formato. O arquivo original pode ser salvo.</p>}
      {expanded && image && !broken && <img src={image.full} alt={category} className="max-h-[50vh] w-full rounded-lg object-contain" />}

      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" className="touch-target" onClick={() => onSave(item)}>
          <Download className="mr-1.5 size-4" aria-hidden />
          Salvar arquivo
        </Button>
        {canRetry && (
          <Button type="button" variant="outline" size="sm" className="touch-target" onClick={() => onRetry(view)}>
            <RefreshCw className="mr-1.5 size-4" aria-hidden />
            {state === "unprotected" ? "Salvar no aplicativo" : "Tentar enviar"}
          </Button>
        )}
        {state !== "confirmed" && !confirming && (
          <Button type="button" variant="ghost" size="sm" className="touch-target text-destructive" onClick={() => setConfirming(true)}>
            <Trash2 className="mr-1.5 size-4" aria-hidden />
            Remover
          </Button>
        )}
      </div>

      {confirming && (
        <div role="alertdialog" aria-label="Confirmar remoção" className="space-y-2 rounded-lg bg-muted p-3">
          <p className="text-xs font-semibold text-foreground">
            O servidor não confirmou esta foto. Se remover sem salvar o arquivo antes, ela não poderá ser recuperada.
          </p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" className="touch-target" onClick={() => setConfirming(false)}>
              Cancelar
            </Button>
            <Button type="button" variant="destructive" size="sm" className="touch-target" onClick={() => onRemove(view)}>
              Remover definitivamente
            </Button>
          </div>
        </div>
      )}
    </li>
  );
}

/**
 * "Fotos no aparelho": acesso, de qualquer tela, às fotos da conta e da empresa atuais que estão
 * neste celular, inclusive as de vistorias que sumiram do servidor ou não aceitam mais envio.
 */
export function LocalPhotosPanel() {
  const [open, setOpen] = useState(false);
  const { photos, pending, reading } = useAllLocalPhotos({ withImages: open });
  const { retry, remove } = useLocalPhotoActions();
  const { toast } = useToast();

  const problem = describeDiskReading(reading);

  if (photos.length === 0 && !problem && !open) return null;

  const save = (item: LocalPhoto) => {
    saveFileToDevice(originalPhotoFile(item.photo))
      .then((result) => {
        if (result === "download_started") {
          toast({ title: "Download iniciado", description: "Confira se a foto está na pasta de downloads antes de removê-la daqui. A cópia do aplicativo continua guardada." });
        } else if (result === "shared") {
          toast({ title: "Arquivo entregue ao sistema", description: "Confira no destino escolhido antes de removê-la daqui. A cópia do aplicativo continua guardada." });
        }
      })
      .catch(() => toast({ title: "Não foi possível salvar o arquivo", description: "A foto continua guardada no aplicativo.", type: "error" }));
  };
  const handleRetry = (photo: InspectionPhoto) => {
    retry(photo)
      .catch(() => false)
      .then((saved) => {
        if (!saved) toast({ title: "O aparelho continua recusando a gravação", description: "Use “Salvar arquivo” antes de fechar esta página.", type: "error" });
      });
  };
  const handleRemove = (photo: InspectionPhoto) => {
    remove(photo).catch((error: unknown) => toast(error instanceof Error ? error.message : "Erro ao remover foto"));
  };

  const waiting = photos.filter(({ state }) => state !== "confirmed");
  const sent = photos.filter(({ state }) => state === "confirmed");
  const row = (item: LocalPhoto) => (
    <LocalPhotoRow key={item.photo.id} item={item} image={previewOf(item.photo)} onSave={save} onRetry={handleRetry} onRemove={handleRemove} />
  );

  return (
    <>
      <Button type="button" variant="outline" size="sm" className="touch-target" onClick={() => setOpen(true)} aria-label={`Fotos no aparelho: ${pending} por enviar`}>
        <Images className="size-4" aria-hidden />
        <span className="ml-1.5 hidden sm:inline">Fotos no aparelho</span>
        {pending > 0 && <span className="ui-metric ml-1 text-[11px] font-bold">{pending}</span>}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[90dvh] overflow-y-auto p-4 sm:p-6">
          <DialogHeader>
            <DialogTitle>Fotos no aparelho</DialogTitle>
            <DialogDescription>
              Fotos desta conta guardadas neste aparelho. Você pode salvar o arquivo original mesmo que a vistoria não exista mais.
            </DialogDescription>
          </DialogHeader>
          {problem && (
            <p role="alert" className="rounded-lg border border-warning bg-muted p-3 text-xs text-foreground">
              {problem}
            </p>
          )}
          {waiting.length > 0 ? <ul className="space-y-3">{waiting.map(row)}</ul> : !problem && <p className="text-sm text-muted-foreground">Nenhuma foto aguardando envio.</p>}
          {sent.length > 0 && (
            <section className="space-y-3">
              <h3 className="text-sm font-bold">Já enviadas (cópia temporária)</h3>
              <ul className="space-y-3">{sent.map(row)}</ul>
            </section>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
