import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { queryKeys } from "@/infra/supabase/queries";
import { checklistService, type ChecklistItem } from "@/modules/torres-vistoria/services/checklist-service";
import type { ChecklistItemInput } from "@/modules/torres-vistoria/schemas/checklist";
import { invalidateInspectionQueries } from "@/infra/query/cache-invalidation";
import { useStorageContext } from "@/modules/torres-vistoria/draft/lib/operation-session";
import { useUser } from "@/core/auth/user-context";

export function useInspectionChecklist(inspectionId: string | undefined) {
  const { tenantId } = useUser();

  return useQuery({
    queryKey: queryKeys.checklist(inspectionId ?? ""),
    queryFn: async () => {
      if (!tenantId) {
        return checklistService.listByInspection(inspectionId!);
      }
      return checklistService.syncWithCatalog(inspectionId!, tenantId);
    },
    enabled: Boolean(inspectionId) && Boolean(tenantId),
  });
}

export function useUpdateChecklistItem(inspectionId: string) {
  const qc = useQueryClient();
  // Resposta atrasada de uma sessão encerrada: não toca no cache da atual.
  const storageContext = useStorageContext();

  return useMutation({
    mutationFn: ({
      id,
      patch,
    }: {
      id: string;
      patch: Partial<Pick<ChecklistItemInput, "status" | "notes">>;
    }) => checklistService.updateItem(id, patch),
    onMutate: async ({ id, patch }) => {
      await qc.cancelQueries({ queryKey: queryKeys.checklist(inspectionId) });
      const previous = qc.getQueryData<ChecklistItem[]>(queryKeys.checklist(inspectionId));

      qc.setQueryData<ChecklistItem[]>(queryKeys.checklist(inspectionId), (items) =>
        (items ?? []).map((item) => (item.id === id ? { ...item, ...patch } : item)),
      );

      return { previous };
    },
    onSuccess: (data) => {
      if (!storageContext.isCurrent()) return;
      qc.setQueryData<ChecklistItem[]>(queryKeys.checklist(inspectionId), (items) =>
        (items ?? []).map((item) => (item.id === data.id ? data : item)),
      );
    },
    onError: (_error, _variables, context) => {
      if (context?.previous && storageContext.isCurrent()) {
        qc.setQueryData(queryKeys.checklist(inspectionId), context.previous);
      }
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.checklist(inspectionId) });
      invalidateInspectionQueries(qc, inspectionId);
    },
  });
}
