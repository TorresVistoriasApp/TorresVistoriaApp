import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Camera, ImageOff, RotateCcw, Trash2, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ChangeEvent } from "react";
import { Link, useParams } from "react-router-dom";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { catalogRetryAction } from "@/app/torres/torres-catalog";
import { useDiscardGuard } from "@/app/torres/torres-discard-guard";
import { describeInspectionError, inspectionQueryOptions, isInspectionNotFound } from "@/app/torres/torres-inspection-detail";
import {
  buildPhotoSections,
  describePhotoError,
  isAmbiguousUploadError,
  photoContentQueryOptions,
  photosQueryOptions,
  sha256Hex,
  summarizePhotos,
  withoutPhoto,
  withPhoto,
  type PhotoCategoryView,
  type PhotoSectionView,
} from "@/app/torres/torres-inspection-photos";
import { ROUTES } from "@/config/routes";
import { torresErrorKind } from "@/core/auth/torres";
import { createTorresVistoriaApi, isTorresApiError, type TorresPhoto, type TorresPhotoList, type TorresVistoriaApi } from "@/infra/torres-api";
import { VistoriaStatusBadge } from "@/modules/torres-vistoria/components/vistoria/vistoria-status-badge";
import { ConfirmDialog } from "@/shared/components/confirm-dialog";
import { EmptyState } from "@/shared/components/empty-state";
import { LoadingSpinner } from "@/shared/components/loading-spinner";
import { PageHeader } from "@/shared/components/page-header";
import { useToast } from "@/shared/hooks/use-toast";
import { Button } from "@/shared/ui/button";

/**
 * Fotos da vistoria (P1.6.7): catálogo oficial, fotos armazenadas, captura, envio com progresso e remoção. Só
 * rascunho aceita mudanças; nos demais estados, só consulta. Ligada à vistoria: entra pelo detalhe e pela edição.
 */

const DISCARD_TEXTS = { title: "Interromper o envio das fotos?", cancelLabel: "Continuar enviando" };

interface LocalUpload {
  id: string;
  category: string;
  status: "preparing" | "uploading" | "failed";
  progress: number;
  preview: string | null;
  file: File | null;
  sha256: string | null;
  error: string | null;
  /** Falha que pode dar certo de novo (rede, armazenamento indisponível...). */
  retryable: boolean;
}

export function TorresInspectionPhotosPage() {
  const { id = "" } = useParams();
  return (
    <div className="min-w-0 space-y-6">
      <Button asChild variant="outline" size="sm">
        <Link to={ROUTES.inspection(id)}>
          <ArrowLeft className="h-4 w-4" aria-hidden />
          Voltar para a vistoria
        </Link>
      </Button>
      <PhotosLoader key={id} inspectionId={id} />
    </div>
  );
}

function PhotosLoader({ inspectionId }: { inspectionId: string }) {
  const { revalidate } = useTorresAuth();
  const [api] = useState(() => createTorresVistoriaApi());
  const inspection = useQuery(inspectionQueryOptions(api, inspectionId));
  const photos = useQuery({ ...photosQueryOptions(api, inspectionId), enabled: Boolean(inspection.data) && !inspection.error });
  const error = inspection.error ?? photos.error;
  const retry = () => {
    if (catalogRetryAction(error) === "revalidate") return void revalidate();
    void (inspection.error ? inspection.refetch() : photos.refetch());
  };

  if (isInspectionNotFound(error)) {
    return (
      <div role="alert">
        <EmptyState title="Vistoria não encontrada" description="Ela pode ter sido excluída ou não estar disponível para a sua conta nesta empresa." />
      </div>
    );
  }
  if (error) {
    return (
      <div className="surface space-y-4 p-6">
        <p role="alert" className="text-sm text-destructive">
          {inspection.error ? describeInspectionError(inspection.error) : "Não foi possível carregar as fotos da vistoria."}
        </p>
        <Button type="button" variant="outline" size="sm" onClick={retry}>
          Tentar novamente
        </Button>
      </div>
    );
  }
  if (!inspection.data || !photos.data) return <LoadingSpinner label="Carregando fotos…" />;
  return <PhotosEditor api={api} inspectionId={inspectionId} number={inspection.data.number} status={inspection.data.status} list={photos.data} />;
}

interface PhotosEditorProps {
  api: TorresVistoriaApi;
  inspectionId: string;
  number: number;
  status: Parameters<typeof VistoriaStatusBadge>[0]["status"];
  list: TorresPhotoList;
}

function PhotosEditor({ api, inspectionId, number, status, list }: PhotosEditorProps) {
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [uploads, setUploads] = useState<LocalUpload[]>([]);
  const [removing, setRemoving] = useState<{ photo: TorresPhoto; label: string } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const abort = useRef(new AbortController());
  const listKey = photosQueryOptions(api, inspectionId).queryKey;

  // Saída da tela: envios em andamento são interrompidos e as prévias liberadas.
  const uploadsRef = useRef(uploads);
  uploadsRef.current = uploads;
  useEffect(() => {
    const controller = new AbortController();
    abort.current = controller;
    return () => {
      controller.abort();
      for (const upload of uploadsRef.current) if (upload.preview) URL.revokeObjectURL(upload.preview);
    };
  }, []);

  const busy = uploads.some((upload) => upload.status !== "failed");
  const guard = useDiscardGuard(busy, "Há fotos sendo enviadas. Se você sair agora, o envio é interrompido: confira as fotos ao voltar.", DISCARD_TEXTS);

  const sections = buildPhotoSections(list);
  const summary = summarizePhotos(sections);
  const editable = list.editable;

  const patch = (localId: string, change: Partial<LocalUpload>) =>
    setUploads((current) => current.map((upload) => (upload.id === localId ? { ...upload, ...change } : upload)));
  const drop = (localId: string) =>
    setUploads((current) => {
      const found = current.find((upload) => upload.id === localId);
      if (found?.preview) URL.revokeObjectURL(found.preview);
      return current.filter((upload) => upload.id !== localId);
    });
  const stored = (photo: TorresPhoto, file: Blob) => {
    queryClient.setQueryData<TorresPhotoList>(listKey, (current) => (current ? withPhoto(current, photo) : current));
    // O arquivo recém-enviado já é o conteúdo da foto: não precisa voltar a baixar.
    queryClient.setQueryData(photoContentQueryOptions(api, inspectionId, photo.id).queryKey, file);
  };

  async function send(upload: LocalUpload) {
    if (!upload.file) return;
    patch(upload.id, { status: "uploading", progress: 0, error: null });
    try {
      const photo = await api.uploadInspectionPhoto(
        inspectionId,
        { category: upload.category, file: upload.file },
        { signal: abort.current.signal, onProgress: (progress) => patch(upload.id, { progress }) },
      );
      stored(photo, upload.file);
      drop(upload.id);
    } catch (error) {
      if (abort.current.signal.aborted || torresErrorKind(error) === "aborted") return;
      // Sem resposta conclusiva: a foto pode ter sido gravada. Confere pelo conteúdo antes de oferecer nova tentativa.
      const fresh = await queryClient.fetchQuery({ ...photosQueryOptions(api, inspectionId), staleTime: 0 }).catch(() => null);
      if (isAmbiguousUploadError(error) && fresh?.photos.some((photo) => photo.category === upload.category && photo.sha256 === upload.sha256)) {
        drop(upload.id);
        toast({ title: "A foto foi salva.", type: "success" });
        return;
      }
      const code = isTorresApiError(error) ? error.code : null;
      const retryable = isAmbiguousUploadError(error) || code === "PHOTO_STORAGE_UNAVAILABLE" || torresErrorKind(error) === "rate_limited";
      patch(upload.id, { status: "failed", error: describePhotoError(error), retryable });
    }
  }

  async function start(category: PhotoCategoryView, raw: File) {
    const upload: LocalUpload = {
      id: crypto.randomUUID(),
      category: category.key,
      status: "preparing",
      progress: 0,
      preview: null,
      file: null,
      sha256: null,
      error: null,
      retryable: false,
    };
    setUploads((current) => [...current, upload]);
    let file: File;
    try {
      const { preparePhotoForUpload } = await import("@/shared/lib/compress-image");
      file = await preparePhotoForUpload(raw, { signal: abort.current.signal });
    } catch (error) {
      if (abort.current.signal.aborted) return;
      patch(upload.id, { status: "failed", error: error instanceof Error ? error.message : "Não foi possível preparar a foto.", retryable: false });
      return;
    }
    const ready = { ...upload, file, preview: URL.createObjectURL(file), sha256: await sha256Hex(file) };
    patch(upload.id, { file: ready.file, preview: ready.preview, sha256: ready.sha256 });
    await send(ready);
  }

  async function confirmRemove() {
    if (!removing) return;
    setDeleting(true);
    try {
      await api.deleteInspectionPhoto(inspectionId, removing.photo.id);
      queryClient.setQueryData<TorresPhotoList>(listKey, (current) => (current ? withoutPhoto(current, removing.photo.id) : current));
      queryClient.removeQueries({ queryKey: photoContentQueryOptions(api, inspectionId, removing.photo.id).queryKey });
      toast({ title: "Foto removida.", type: "success" });
    } catch (error) {
      toast({ title: describePhotoError(error), type: "error" });
      void queryClient.invalidateQueries({ queryKey: listKey });
    } finally {
      setDeleting(false);
      setRemoving(null);
    }
  }

  return (
    <>
      <PageHeader
        title={`Fotos da vistoria nº ${number}`}
        description={editable ? "Tire ou escolha as fotos de cada item. Cada foto é enviada assim que fica pronta." : "Somente para consulta: só rascunhos recebem fotos."}
        testId="fotos-vistoria-heading"
        actions={<VistoriaStatusBadge status={status} />}
      />
      <p role="status" className="text-sm text-foreground">
        {summary.requiredDone} de {summary.required} fotos obrigatórias · {summary.photos} foto{summary.photos === 1 ? "" : "s"} no total
      </p>
      {sections.map((section) => (
        <PhotoSection
          key={section.key}
          api={api}
          inspectionId={inspectionId}
          section={section}
          editable={editable}
          uploads={uploads}
          onPick={(category, file) => void start(category, file)}
          onRetry={(upload) => void send(upload)}
          onDiscard={drop}
          onRemove={(photo, label) => setRemoving({ photo, label })}
        />
      ))}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open && !deleting) setRemoving(null);
        }}
        title="Remover esta foto?"
        description={removing ? `A foto de "${removing.label}" será removida da vistoria. Esta ação não pode ser desfeita.` : ""}
        confirmLabel="Remover foto"
        cancelLabel="Manter foto"
        destructive
        loading={deleting}
        onConfirm={() => void confirmRemove()}
      />
      {guard.dialog}
    </>
  );
}

interface PhotoSectionProps {
  api: TorresVistoriaApi;
  inspectionId: string;
  section: PhotoSectionView;
  editable: boolean;
  uploads: LocalUpload[];
  onPick: (category: PhotoCategoryView, file: File) => void;
  onRetry: (upload: LocalUpload) => void;
  onDiscard: (localId: string) => void;
  onRemove: (photo: TorresPhoto, label: string) => void;
}

function PhotoSection({ api, inspectionId, section, editable, uploads, onPick, onRetry, onDiscard, onRemove }: PhotoSectionProps) {
  const titleId = useId();
  return (
    <section aria-labelledby={titleId} className="surface space-y-4 p-5 sm:p-6">
      <div>
        <h2 id={titleId} className="text-base font-bold text-foreground">
          {section.name}
        </h2>
        <p className="text-sm text-muted-foreground">{section.description}</p>
      </div>
      <ul className="grid gap-4 md:grid-cols-2">
        {section.categories.map((category) => (
          <PhotoCategoryItem
            key={category.key}
            api={api}
            inspectionId={inspectionId}
            category={category}
            editable={editable}
            uploads={uploads.filter((upload) => upload.category === category.key)}
            onPick={onPick}
            onRetry={onRetry}
            onDiscard={onDiscard}
            onRemove={onRemove}
          />
        ))}
      </ul>
    </section>
  );
}

function PhotoCategoryItem({
  api,
  inspectionId,
  category,
  editable,
  uploads,
  onPick,
  onRetry,
  onDiscard,
  onRemove,
}: Omit<PhotoSectionProps, "section" | "uploads"> & { category: PhotoCategoryView; uploads: LocalUpload[] }) {
  const input = useRef<HTMLInputElement>(null);
  const titleId = useId();
  const pending = uploads.filter((upload) => upload.status !== "failed").length;
  const canAdd = editable && category.photos.length + pending < category.maxCount;
  const pick = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    event.target.value = ""; // a mesma foto pode ser escolhida de novo
    if (file) onPick(category, file);
  };
  const countLabel = category.maxCount === 1 ? (category.photos.length ? "enviada" : "pendente") : `${category.photos.length} de até ${category.maxCount}`;

  return (
    <li aria-labelledby={titleId} className="min-w-0 rounded-lg border border-border p-4" data-photo-category={category.key}>
      <div className="mb-2 flex flex-wrap items-start justify-between gap-2">
        <h3 id={titleId} className="min-w-0 text-sm font-semibold text-foreground">
          {category.name}
          {category.required ? <span className="ml-2 text-xs font-normal text-muted-foreground">obrigatória</span> : null}
        </h3>
        <span className="text-xs text-muted-foreground">{countLabel}</span>
      </div>
      <p className="mb-3 text-xs text-muted-foreground">{category.description}</p>
      <div className="flex flex-wrap gap-3">
        {category.photos.map((photo, index) => (
          <StoredPhotoThumb
            key={photo.id}
            api={api}
            inspectionId={inspectionId}
            photo={photo}
            label={category.maxCount === 1 ? category.name : `${category.name} — foto ${index + 1}`}
            editable={editable}
            onRemove={onRemove}
          />
        ))}
        {uploads.map((upload) => (
          <UploadThumb key={upload.id} upload={upload} label={category.name} onRetry={onRetry} onDiscard={onDiscard} />
        ))}
      </div>
      {canAdd ? (
        <>
          <input
            ref={input}
            type="file"
            accept="image/jpeg,image/png,image/webp,image/heic,image/heif"
            capture="environment"
            className="sr-only"
            tabIndex={-1}
            aria-label={`Arquivo da foto: ${category.name}`}
            onChange={pick}
          />
          <Button type="button" size="sm" variant="outline" className="mt-3" onClick={() => input.current?.click()} aria-describedby={titleId}>
            <Camera className="h-4 w-4" aria-hidden />
            {category.photos.length === 0 ? "Adicionar foto" : "Adicionar outra"}
          </Button>
        </>
      ) : null}
    </li>
  );
}

const THUMB = "relative h-24 w-24 shrink-0 overflow-hidden rounded-md border border-border bg-muted";

function StoredPhotoThumb({
  api,
  inspectionId,
  photo,
  label,
  editable,
  onRemove,
}: {
  api: TorresVistoriaApi;
  inspectionId: string;
  photo: TorresPhoto;
  label: string;
  editable: boolean;
  onRemove: (photo: TorresPhoto, label: string) => void;
}) {
  const content = useQuery(photoContentQueryOptions(api, inspectionId, photo.id));
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    if (!content.data) return;
    const next = URL.createObjectURL(content.data);
    setUrl(next);
    return () => URL.revokeObjectURL(next);
  }, [content.data]);

  return (
    <figure className="space-y-1">
      <div className={THUMB}>
        {url ? (
          <img src={url} alt={label} className="h-full w-full object-cover" />
        ) : content.error ? (
          <button
            type="button"
            className="flex h-full w-full flex-col items-center justify-center gap-1 text-xs text-muted-foreground"
            onClick={() => void content.refetch()}
            aria-label={`Carregar de novo: ${label}`}
          >
            <ImageOff className="h-5 w-5" aria-hidden />
            Recarregar
          </button>
        ) : (
          <span role="status" className="flex h-full w-full items-center justify-center text-xs text-muted-foreground">
            Carregando…
          </span>
        )}
      </div>
      {editable ? (
        <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => onRemove(photo, label)} aria-label={`Remover foto: ${label}`}>
          <Trash2 className="h-3.5 w-3.5" aria-hidden />
          Remover
        </Button>
      ) : null}
    </figure>
  );
}

function UploadThumb({ upload, label, onRetry, onDiscard }: { upload: LocalUpload; label: string; onRetry: (upload: LocalUpload) => void; onDiscard: (localId: string) => void }) {
  const percent = Math.round(upload.progress * 100);
  return (
    <figure className="w-24 space-y-1">
      <div className={THUMB}>
        {upload.preview ? <img src={upload.preview} alt={`Prévia: ${label}`} className="h-full w-full object-cover opacity-70" /> : null}
        {upload.status !== "failed" ? (
          <div className="absolute inset-x-1 bottom-1">
            <div
              role="progressbar"
              aria-label={upload.status === "preparing" ? `Preparando foto: ${label}` : `Enviando foto: ${label}`}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={upload.status === "preparing" ? undefined : percent}
              className="h-1.5 overflow-hidden rounded bg-background/80"
            >
              <div className="h-full bg-primary transition-[width]" style={{ width: `${upload.status === "preparing" ? 15 : Math.max(5, percent)}%` }} />
            </div>
          </div>
        ) : null}
      </div>
      <figcaption className="text-xs text-muted-foreground">{upload.status === "preparing" ? "Preparando…" : upload.status === "uploading" ? `Enviando… ${percent}%` : null}</figcaption>
      {upload.status === "failed" ? (
        <div className="space-y-1">
          <p role="alert" className="text-xs text-destructive">
            {upload.error}
          </p>
          <div className="flex gap-1">
            {upload.retryable && upload.file ? (
              <Button type="button" size="sm" variant="outline" className="h-7 px-2 text-xs" onClick={() => onRetry(upload)} aria-label={`Tentar de novo: ${label}`}>
                <RotateCcw className="h-3.5 w-3.5" aria-hidden />
                Tentar de novo
              </Button>
            ) : null}
            <Button type="button" size="sm" variant="ghost" className="h-7 px-2 text-xs" onClick={() => onDiscard(upload.id)} aria-label={`Descartar: ${label}`}>
              <X className="h-3.5 w-3.5" aria-hidden />
              Descartar
            </Button>
          </div>
        </div>
      ) : null}
    </figure>
  );
}

/** Resumo das fotos com a própria consulta (detalhe e edição da vistoria). Só montado com a vistoria já carregada. */
export function InspectionPhotosSummary({ api, inspectionId }: { api: TorresVistoriaApi; inspectionId: string }) {
  const { revalidate } = useTorresAuth();
  const query = useQuery(photosQueryOptions(api, inspectionId));
  return (
    <InspectionPhotosCard
      inspectionId={inspectionId}
      list={query.data}
      error={query.error}
      onRetry={() => void (catalogRetryAction(query.error) === "revalidate" ? revalidate() : query.refetch())}
    />
  );
}

/** Resumo das fotos no detalhe e na edição da vistoria, com o caminho para a tela de fotos. */
export function InspectionPhotosCard({ inspectionId, list, error, onRetry }: { inspectionId: string; list: TorresPhotoList | undefined; error: unknown; onRetry: () => void }) {
  const titleId = useId();
  const summary = list ? summarizePhotos(buildPhotoSections(list)) : null;
  return (
    <section aria-labelledby={titleId} className="surface space-y-3 p-6">
      <h2 id={titleId} className="text-base font-bold text-foreground">
        Fotos
      </h2>
      {error ? (
        <div className="space-y-2">
          <p role="alert" className="text-sm text-destructive">
            {torresErrorKind(error) === "unavailable" ? describePhotoError(error) : "Não foi possível carregar as fotos."}
          </p>
          <Button type="button" variant="outline" size="sm" onClick={onRetry}>
            Tentar novamente
          </Button>
        </div>
      ) : !list || !summary ? (
        <p role="status" className="text-sm text-muted-foreground">
          Carregando fotos…
        </p>
      ) : (
        <>
          <p className="text-sm text-foreground">
            {summary.requiredDone} de {summary.required} fotos obrigatórias · {summary.photos} foto{summary.photos === 1 ? "" : "s"} no total
          </p>
          <Button asChild size="sm" variant={list.editable ? "default" : "outline"}>
            <Link to={ROUTES.inspectionPhotos(inspectionId)}>{list.editable ? "Tirar e enviar fotos" : "Ver fotos"}</Link>
          </Button>
        </>
      )}
    </section>
  );
}
