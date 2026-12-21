import {
  onlineManager,
  useMutation,
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { AppError } from "@/core/errors/app-error";
import { queryKeys } from "@/infra/supabase/queries";
import { captureSession } from "@/infra/supabase/session-bound-fetch";
import { checklistService, type ChecklistItem } from "@/modules/torres-vistoria/services/checklist-service";
import type { ChecklistItemInput } from "@/modules/torres-vistoria/schemas/checklist";
import { invalidateInspectionQueries } from "@/infra/query/cache-invalidation";
import { useStorageContext } from "@/modules/torres-vistoria/draft/lib/operation-session";
import { useUser } from "@/core/auth/user-context";
import { withDeadline } from "@/shared/lib/with-deadline";

type ChecklistEdit = {
  id: string;
  patch: Partial<Pick<ChecklistItemInput, "status" | "notes">>;
};

/** Último valor confirmado pelo banco, compartilhado pelas edições encadeadas de um item. */
type ChecklistEditContext = { saved: { item: ChecklistItem | undefined } };

const checklistEditKey = (inspectionId: string) => ["checklist-edit", inspectionId] as const;

/** Edições ainda não confirmadas, da mais antiga para a mais nova. */
function pendingEdits(qc: QueryClient, inspectionId: string) {
  return qc
    .getMutationCache()
    .findAll({ mutationKey: checklistEditKey(inspectionId), status: "pending" })
    .map(({ state }) => ({
      edit: state.variables as ChecklistEdit,
      context: state.context as ChecklistEditContext | undefined,
    }));
}

/** O vistoriador já tocou no item de novo: a resposta desta edição está ultrapassada. */
function hasNewerEdit(qc: QueryClient, inspectionId: string, edit: ChecklistEdit): boolean {
  const sameItem = pendingEdits(qc, inspectionId).filter((p) => p.edit.id === edit.id);
  return sameItem.findIndex((p) => p.edit === edit) < sameItem.length - 1;
}

function replaceItem(qc: QueryClient, inspectionId: string, next: ChecklistItem) {
  qc.setQueryData<ChecklistItem[]>(queryKeys.checklist(inspectionId), (items) =>
    (items ?? []).map((item) => (item.id === next.id ? next : item)),
  );
}

/** Um pouco mais que o limite de uma gravação (30 s), para o erro dela chegar antes. */
const CHECKLIST_CONFIRM_TIMEOUT_MS = 35_000;

/**
 * Espera as gravações do checklist, relê o banco e devolve os itens confirmados.
 * Lança, sempre dentro do prazo, se algo não foi salvo ou se o banco difere do que
 * o vistoriador tinha na tela. Pode ser chamada de novo depois de qualquer falha.
 */
export async function confirmChecklistSaved(
  qc: QueryClient,
  inspectionId: string,
  timeoutMs = CHECKLIST_CONFIRM_TIMEOUT_MS,
): Promise<ChecklistItem[]> {
  const sameSession = captureSession();
  if (!onlineManager.isOnline()) {
    throw new AppError("Sem conexão. O laudo só pode ser emitido depois que o checklist for salvo.");
  }

  const queryKey = queryKeys.checklist(inspectionId);
  const reviewed = qc.getQueryData<ChecklistItem[]>(queryKey) ?? [];
  const cache = qc.getMutationCache();
  const edits = cache.findAll({ mutationKey: checklistEditKey(inspectionId), status: "pending" });

  let unsubscribe: (() => void) | undefined;
  const confirm = async () => {
    await new Promise<void>((resolve) => {
      const check = () => {
        if (edits.every((edit) => edit.state.status !== "pending")) resolve();
      };
      unsubscribe = cache.subscribe(check);
      check();
    });
    // Só a última edição de cada item conta: ela leva o estado completo dele.
    const last = new Map(edits.map((edit) => [(edit.state.variables as ChecklistEdit).id, edit]));
    if ([...last.values()].some((edit) => edit.state.status === "error")) {
      throw new AppError("Parte do checklist não foi salva. Confira os itens e tente emitir de novo.");
    }
    await qc.refetchQueries({ queryKey, type: "all" }, { throwOnError: true });
  };

  try {
    await withDeadline(
      timeoutMs,
      confirm,
      "O checklist ainda não foi salvo. Verifique a conexão e tente emitir de novo.",
    );
  } finally {
    unsubscribe?.();
  }
  sameSession();

  const saved = qc.getQueryData<ChecklistItem[]>(queryKey) ?? [];
  const fingerprint = (items: ChecklistItem[]) =>
    JSON.stringify(items.map((i) => [i.id, i.status, i.notes ?? ""]).sort());
  if (fingerprint(saved) !== fingerprint(reviewed)) {
    throw new AppError("O checklist salvo é diferente do que estava na tela. Confira e emita de novo.");
  }
  return saved;
}

export function useInspectionChecklist(inspectionId: string | undefined) {
  const { tenantId } = useUser();
  const qc = useQueryClient();

  return useQuery({
    queryKey: queryKeys.checklist(inspectionId ?? ""),
    queryFn: async () => {
      if (!tenantId) {
        return checklistService.listByInspection(inspectionId!);
      }
      const items = await checklistService.syncWithCatalog(inspectionId!, tenantId);
      // A leitura pode ser anterior a uma gravação em andamento: o que está na tela prevalece.
      return pendingEdits(qc, inspectionId!).reduce(
        (list, { edit }) =>
          list.map((item) => (item.id === edit.id ? { ...item, ...edit.patch } : item)),
        items,
      );
    },
    enabled: Boolean(inspectionId) && Boolean(tenantId),
  });
}

export function useUpdateChecklistItem(inspectionId: string) {
  const qc = useQueryClient();
  // Resposta atrasada de uma sessão encerrada: não toca no cache da atual.
  const storageContext = useStorageContext();

  return useMutation({
    mutationKey: checklistEditKey(inspectionId),
    mutationFn: ({ id, patch }: ChecklistEdit) => checklistService.updateItem(id, patch),
    onMutate: async ({ id, patch }): Promise<ChecklistEditContext> => {
      await qc.cancelQueries({ queryKey: queryKeys.checklist(inspectionId) });
      const chained = pendingEdits(qc, inspectionId).find((p) => p.edit.id === id && p.context);
      const saved = chained?.context?.saved ?? {
        item: qc
          .getQueryData<ChecklistItem[]>(queryKeys.checklist(inspectionId))
          ?.find((item) => item.id === id),
      };

      qc.setQueryData<ChecklistItem[]>(queryKeys.checklist(inspectionId), (items) =>
        (items ?? []).map((item) => (item.id === id ? { ...item, ...patch } : item)),
      );

      return { saved };
    },
    onSuccess: (data, edit, context) => {
      if (!storageContext.isCurrent()) return;
      context.saved.item = data;
      if (!hasNewerEdit(qc, inspectionId, edit)) replaceItem(qc, inspectionId, data);
    },
    // Desfaz só este item: os outros podem ter mudado desde então.
    onError: (_error, edit, context) => {
      if (!context?.saved.item || !storageContext.isCurrent()) return;
      if (!hasNewerEdit(qc, inspectionId, edit)) replaceItem(qc, inspectionId, context.saved.item);
    },
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: queryKeys.checklist(inspectionId) });
      invalidateInspectionQueries(qc, inspectionId);
    },
  });
}
