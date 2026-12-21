import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { draftService, rememberActiveDraftId } from "@/modules/torres-vistoria/draft/services/draft-service";
import { useStorageContext } from "@/modules/torres-vistoria/draft/lib/operation-session";
import { useUser } from "@/core/auth/user-context";
import { requireTenantId, requireUserId } from "@/core/tenant/tenant";
import { ROUTES, withNewInspectionFlow } from "@/config/routes";
import { invalidateInspectionQueries } from "@/infra/query/cache-invalidation";
import type { ActiveDraftSummary } from "@/modules/torres-vistoria/draft/types";

export interface CreateDraftParams {
  /** UUID do serviço da plataforma selecionado no modal. */
  platformServiceId: string;
  /**
   * Chave de idempotência gerada pelo frontend (UUID v4).
   * Previne criação duplicada em caso de retry ou double-tap.
   */
  idempotencyKey: string;
}

/** Estado da rota "nova vistoria": com ele, um rascunho em andamento não desvia para si. */
export interface NewInspectionState {
  keepDraft?: boolean;
}

export const draftQueryKeys = {
  active: (tenantId?: string, inspectorId?: string) =>
    ["draft", "active", tenantId, inspectorId] as const,
};

export function useActiveDraft() {
  const { tenantId, userId } = useUser();

  return useQuery({
    queryKey: draftQueryKeys.active(tenantId ?? undefined, userId ?? undefined),
    queryFn: () =>
      draftService.findActiveDraft(requireTenantId(tenantId), requireUserId(userId)),
    enabled: Boolean(tenantId && userId),
    staleTime: 30_000,
  });
}

export function useCreateDraftInspection() {
  const qc = useQueryClient();
  const { tenantId, userId } = useUser();

  return useMutation({
    mutationFn: (params: CreateDraftParams) =>
      draftService.createEmptyDraft({
        tenantId: requireTenantId(tenantId),
        inspectorId: requireUserId(userId),
        platformServiceId: params.platformServiceId,
        idempotencyKey: params.idempotencyKey,
      }),
    onSuccess: () => {
      invalidateInspectionQueries(qc);
      void qc.invalidateQueries({
        queryKey: draftQueryKeys.active(tenantId ?? undefined, userId ?? undefined),
      });
    },
  });
}

export function useDeleteDraft() {
  const qc = useQueryClient();
  const { tenantId, userId } = useUser();

  return useMutation({
    mutationFn: ({ id, confirmedPhotoIds }: { id: string; confirmedPhotoIds: readonly string[] }) => draftService.deleteDraft(id, confirmedPhotoIds),
    onSuccess: () => {
      invalidateInspectionQueries(qc);
      void qc.invalidateQueries({
        queryKey: draftQueryKeys.active(tenantId ?? undefined, userId ?? undefined),
      });
    },
  });
}

export function useDraftRecoveryActions() {
  const context = useStorageContext();
  const navigate = useNavigate();

  const continueDraft = (draft: ActiveDraftSummary) => {
    rememberActiveDraftId(context, draft.id);
    navigate(withNewInspectionFlow(ROUTES.inspectionPhotos(draft.id)));
  };

  /** Abre outra vistoria SEM tocar no rascunho atual: ele continua na lista de vistorias. */
  const startAnother = () => navigate(ROUTES.inspectionNew, { state: { keepDraft: true } satisfies NewInspectionState });

  return { continueDraft, startAnother };
}

export function useDraftCleanup() {
  const qc = useQueryClient();
  const { tenantId, userId } = useUser();

  return useMutation({
    mutationFn: () => draftService.cleanupExpiredDrafts(),
    onSuccess: () => {
      void qc.invalidateQueries({
        queryKey: draftQueryKeys.active(tenantId ?? undefined, userId ?? undefined),
      });
    },
  });
}
