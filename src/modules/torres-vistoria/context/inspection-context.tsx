import {
  createContext,
  useContext,
  useMemo,
  type ReactNode,
} from "react";
import { useInspectionChecklist } from "@/modules/torres-vistoria/hooks/use-checklist";
import { useInspection } from "@/modules/torres-vistoria/hooks/use-inspection-detail";
import { useInspectionPhotos } from "@/modules/torres-vistoria/hooks/use-photos";
import type { ChecklistItem } from "@/modules/torres-vistoria/services/checklist-service";
import type { InspectionDetail } from "@/modules/torres-vistoria/services/inspection-service";
import type { LocalPhotosReport } from "@/modules/torres-vistoria/draft/lib/photo-outbox";
import type { InspectionPhoto } from "@/modules/torres-vistoria/services/photo-service";

export interface InspectionContextValue {
  inspectionId: string;
  inspection: InspectionDetail | null;
  /** Do servidor e deste aparelho, com o estado de cada uma em `local`. */
  photos: InspectionPhoto[];
  /** Só as que o servidor confirmou: é o que entra em laudo e PDF. */
  confirmedPhotos: InspectionPhoto[];
  /** As fotos já enviadas não puderam ser carregadas. */
  photosUnavailable: boolean;
  /** Como está a leitura das fotos guardadas neste aparelho. */
  localReading: Pick<LocalPhotosReport, "disk" | "inMemory">;
  checklist: ChecklistItem[];
  isLoading: boolean;
  isLoadingPhotos: boolean;
  isLoadingChecklist: boolean;
  isLoadingAny: boolean;
  error: Error | null;
  refetchInspection: () => Promise<unknown>;
  refetchPhotos: () => Promise<unknown>;
  refetchChecklist: () => Promise<unknown>;
}

const InspectionContext = createContext<InspectionContextValue | undefined>(undefined);

interface InspectionProviderProps {
  inspectionId: string;
  children: ReactNode;
}

/** Escopo da vistoria atual — evita repetir hooks em cada sub-rota. */
export function InspectionProvider({ inspectionId, children }: InspectionProviderProps) {
  const inspectionQuery = useInspection(inspectionId);
  const photosQuery = useInspectionPhotos(inspectionId);
  const checklistQuery = useInspectionChecklist(inspectionId);

  const value = useMemo<InspectionContextValue>(
    () => ({
      inspectionId,
      inspection: inspectionQuery.data ?? null,
      photos: photosQuery.photos,
      confirmedPhotos: photosQuery.confirmed ?? [],
      photosUnavailable: photosQuery.serverUnavailable,
      localReading: photosQuery.localReading,
      checklist: checklistQuery.data ?? [],
      isLoading: inspectionQuery.isLoading,
      isLoadingPhotos: photosQuery.isLoading,
      isLoadingChecklist: checklistQuery.isLoading,
      isLoadingAny:
        inspectionQuery.isLoading || photosQuery.isLoading || checklistQuery.isLoading,
      error: (inspectionQuery.error as Error | null) ?? null,
      refetchInspection: inspectionQuery.refetch,
      refetchPhotos: photosQuery.refetch,
      refetchChecklist: checklistQuery.refetch,
    }),
    [
      inspectionId,
      inspectionQuery.data,
      inspectionQuery.isLoading,
      inspectionQuery.error,
      inspectionQuery.refetch,
      photosQuery.photos,
      photosQuery.confirmed,
      photosQuery.serverUnavailable,
      photosQuery.localReading,
      photosQuery.isLoading,
      photosQuery.refetch,
      checklistQuery.data,
      checklistQuery.isLoading,
      checklistQuery.refetch,
    ],
  );

  return <InspectionContext.Provider value={value}>{children}</InspectionContext.Provider>;
}

export function useInspectionContext() {
  const context = useContext(InspectionContext);
  if (!context) {
    throw new Error("useInspectionContext deve ser usado dentro de InspectionProvider");
  }
  return context;
}

/** Retorna null fora do escopo de vistoria (ex.: listagem). */
export function useOptionalInspectionContext(): InspectionContextValue | null {
  return useContext(InspectionContext) ?? null;
}
