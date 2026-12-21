import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/infra/supabase/queries";
import { useUser } from "@/core/auth/user-context";
import { photoService, type InspectionPhoto } from "@/modules/torres-vistoria/services/photo-service";
import { getPhotoCategory, normalizePhotoCategory } from "@/modules/torres-vistoria/domain/photos/photo-catalog";
import { isPendingPhotoId } from "@/modules/torres-vistoria/domain/photos/photo-progress";
import type { PhotoCaptureMetadata } from "@/modules/torres-vistoria/domain/photos/types";
import { applyLocalChange, mergeInspectionPhotos, provenPhotos } from "@/modules/torres-vistoria/draft/lib/local-photos";
import { onPreviewChange, preparePreviews, previewOf, previewVersion, releasePreview } from "@/modules/torres-vistoria/draft/lib/local-photo-previews";
import { offlineStoreFor } from "@/modules/torres-vistoria/draft/lib/offline-store";
import { useStorageContext } from "@/modules/torres-vistoria/draft/lib/operation-session";
import { capturePhoto, listLocalPhotos, protectAgain, reconcilePhotos, removeLocalPhoto, type LocalPhotosReport, type PhotoChange } from "@/modules/torres-vistoria/draft/lib/photo-outbox";
import { photoBackendFor, sendStoredPhoto } from "@/modules/torres-vistoria/draft/lib/sync-queue";
import { syncLogger } from "@/modules/torres-vistoria/draft/lib/sync-logger";

export function isPendingPhoto(photo: InspectionPhoto): boolean {
  return isPendingPhotoId(photo.id);
}

/** Rede que não responde: passado isto, a tela mostra as fotos do aparelho e deixa capturar. */
const SERVER_WAIT_MS = 8_000;

/** Primeira leitura ainda sem resposta: nada a dizer. */
const READING_NOW: Pick<LocalPhotosReport, "disk" | "inMemory"> = { disk: "ok", inMemory: 0 };

/** Todas as fotos da conta no aparelho, de qualquer vistoria. */
const ALL_LOCAL_PHOTOS_KEY = ["local-photos"] as const;

/** Dentro da chave das fotos: invalidar as da vistoria relê também as do aparelho. */
const localPhotosKey = (inspectionId: string) => [...queryKeys.photos(inspectionId), "local"] as const;

/**
 * Fotos da vistoria: as do servidor (`confirmed`) e a lista única com as do aparelho
 * (`photos`). Laudo e PDF usam só as confirmadas.
 */
export function useInspectionPhotos(inspectionId: string | undefined) {
  const context = useStorageContext();
  const { tenantId, userId } = useUser();
  const id = inspectionId ?? "";

  const server = useQuery({
    queryKey: queryKeys.photos(id),
    queryFn: () => photoService.listByInspection(id),
    enabled: Boolean(inspectionId),
  });
  const local = useQuery({
    queryKey: localPhotosKey(id),
    queryFn: () => listLocalPhotos(context, { inspectionId: id, tenantId: tenantId!, userId: userId! }),
    enabled: Boolean(inspectionId && tenantId && userId),
    // É o disco do aparelho: não depende de rede nem envelhece em cache.
    networkMode: "always",
    staleTime: 0,
    structuralSharing: false,
  });

  const [gaveUpWaiting, setGaveUpWaiting] = useState(false);
  useEffect(() => {
    if (!server.isLoading) return;
    const timer = window.setTimeout(() => setGaveUpWaiting(true), SERVER_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [server.isLoading]);
  const isLoading = local.isLoading || (server.isLoading && !gaveUpWaiting);

  const localPhotos = local.data?.photos;
  useEffect(() => {
    preparePreviews((localPhotos ?? []).filter(({ state }) => state !== "confirmed" || !server.data).map(({ photo }) => photo));
  }, [localPhotos, server.data]);

  // O servidor já lista uma foto que aqui consta por enviar: a resposta do envio se perdeu.
  const answered = localPhotos?.some(({ photo, state }) => (state === "failed" || state === "stored") && server.data?.some(({ id }) => id === photo.photoId)) ?? false;
  useEffect(() => {
    if (answered) void reconcilePhotos(context, photoBackendFor(context), id).catch(() => undefined);
  }, [answered, context, id]);

  const previews = useSyncExternalStore(onPreviewChange, previewVersion, previewVersion);
  const photos = useMemo(
    () => mergeInspectionPhotos(server.data, localPhotos ?? [], previewOf),
    // `previews` muda quando uma imagem do aparelho fica pronta.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [server.data, localPhotos, previews],
  );

  const confirmed = useMemo(() => server.data && provenPhotos(server.data, localPhotos ?? []), [server.data, localPhotos]);

  return {
    photos,
    confirmed,
    isLoading,
    /** As já enviadas não puderam ser carregadas: a lista pode estar incompleta. */
    serverUnavailable: Boolean(inspectionId) && server.data === undefined && !isLoading,
    localReading: local.data ?? READING_NOW,
    refetch: server.refetch,
  };
}

/** Reflete na tela uma mudança na caixa de saída. Uma consulta em andamento não pode apagar a foto recém-confirmada. */
export async function applyPhotoChange(qc: QueryClient, change: PhotoChange): Promise<void> {
  const { inspectionId, confirmed, local, removedId } = change;
  if (inspectionId === undefined) {
    // Uma leitura demorada respondeu: relê o aparelho em toda lista aberta.
    await Promise.all([
      qc.invalidateQueries({ predicate: ({ queryKey }) => queryKey[0] === "photos" && queryKey[2] === "local" }),
      qc.invalidateQueries({ queryKey: ALL_LOCAL_PHOTOS_KEY }),
    ]);
    return;
  }
  if (local || removedId) {
    qc.setQueryData<LocalPhotosReport>(localPhotosKey(inspectionId), (current) => applyLocalChange(current, change));
    qc.setQueriesData<LocalPhotosReport>({ queryKey: ALL_LOCAL_PHOTOS_KEY }, (current) => applyLocalChange(current, change));
  }
  if (confirmed) {
    const row = confirmed as InspectionPhoto;
    const queryKey = queryKeys.photos(inspectionId);
    await qc.cancelQueries({ queryKey, exact: true });
    if (qc.getQueryData(queryKey) === undefined) void qc.invalidateQueries({ queryKey, exact: true });
    else {
      qc.setQueryData<InspectionPhoto[]>(queryKey, (current) => [...(current ?? []).filter(({ id }) => id !== row.id), row]);
    }
  }
  await Promise.all([
    qc.invalidateQueries({ queryKey: localPhotosKey(inspectionId) }),
    qc.invalidateQueries({ queryKey: ALL_LOCAL_PHOTOS_KEY }),
  ]);
}

/**
 * Fotos da conta e da empresa atuais neste aparelho, de todas as vistorias. Não consulta o
 * servidor. `withImages`: prepara as imagens (só com a lista aberta).
 */
export function useAllLocalPhotos({ withImages }: { withImages: boolean }) {
  const context = useStorageContext();
  const { tenantId, userId } = useUser();
  const { data, isError } = useQuery({
    queryKey: [...ALL_LOCAL_PHOTOS_KEY, tenantId, userId],
    queryFn: () => listLocalPhotos(context, { tenantId: tenantId!, userId: userId! }),
    enabled: Boolean(tenantId && userId),
    networkMode: "always",
    staleTime: 0,
    structuralSharing: false,
  });
  const photos = data?.photos ?? [];
  const reading = data ?? { ...READING_NOW, disk: isError ? ("failed" as const) : READING_NOW.disk };
  useEffect(() => {
    if (reading.inMemory === 0) return;
    // Só estas se perdem ao sair da página, em qualquer tela: o disco ainda não as tem.
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [reading.inMemory]);
  useSyncExternalStore(onPreviewChange, previewVersion, previewVersion);
  useEffect(() => {
    if (withImages) preparePreviews((data?.photos ?? []).map(({ photo }) => photo));
  }, [withImages, data]);
  return { photos, pending: photos.filter(({ state }) => state !== "confirmed").length, reading };
}

export interface PhotoCaptureInput {
  file: File;
  category: string;
  latitude?: number | null;
  longitude?: number | null;
  gpsAccuracy?: number | null;
  metadata?: Partial<PhotoCaptureMetadata>;
  /** Número e placa, para identificar a foto sem depender do servidor. */
  inspectionLabel?: string | null;
}

/** Tentar de novo e remover fotos do aparelho, de qualquer vistoria. */
export function useLocalPhotoActions() {
  const context = useStorageContext();

  const send = useCallback(
    (id: string, options?: { steal?: boolean }) =>
      void sendStoredPhoto(context, id, options).catch((error: unknown) => {
        // A foto está guardada; o motor de sincronização tenta de novo.
        syncLogger.warn("Envio de foto interrompido", { id, error: error instanceof Error ? error.message : String(error) });
      }),
    [context],
  );

  const retry = useCallback(
    async ({ local }: InspectionPhoto): Promise<boolean> => {
      if (!local) return true;
      if (local.state === "unprotected" && !(await protectAgain(local.entryId))) return false;
      send(local.entryId, { steal: true });
      return true;
    },
    [send],
  );

  const remove = useCallback(
    async ({ local, inspection_id }: InspectionPhoto): Promise<void> => {
      if (!local) return;
      await removeLocalPhoto(context, { id: local.entryId, inspectionId: inspection_id }, photoBackendFor(context));
      releasePreview(local.entryId);
    },
    [context],
  );

  return { send, retry, remove };
}

/** Capturar fotos numa vistoria, além das ações sobre as já guardadas. */
export function usePhotoOutbox(inspectionId: string) {
  const context = useStorageContext();
  const { tenantId, userId } = useUser();
  const { send, retry, remove } = useLocalPhotoActions();

  /** `false`: o aparelho não guardou a foto. Com ou sem rede, o envio só começa depois de guardada. */
  const capture = useCallback(
    async (input: PhotoCaptureInput, options?: { onSlow?: () => void }): Promise<boolean> => {
      if (!tenantId) throw new Error("Empresa não identificada");
      const definition = getPhotoCategory(normalizePhotoCategory(input.category));
      const position = input.metadata?.sortOrder ?? definition?.sortOrder ?? null;
      const { id, saved } = await capturePhoto(context, { ...input, inspectionId, tenantId, uploadedBy: userId, position }, options);
      if (saved) send(id);
      return saved;
    },
    [context, inspectionId, tenantId, userId, send],
  );

  return { capture, retry, remove };
}

/** Remove uma foto já confirmada. A cópia de segurança dela no aparelho sai junto. */
export function useDeletePhoto(inspectionId: string) {
  const qc = useQueryClient();
  const context = useStorageContext();
  return useMutation({
    mutationFn: ({ id, storagePath }: { id: string; storagePath: string }) => photoService.remove(id, storagePath),
    onSuccess: async (_data, { id }) => {
      await offlineStoreFor(context).removePhotoUpload(id).catch(() => undefined);
      void qc.invalidateQueries({ queryKey: queryKeys.photos(inspectionId) });
    },
  });
}
