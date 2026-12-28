import { queryOptions } from "@tanstack/react-query";
import { TORRES_INSPECTIONS_QUERY_KEY } from "@/app/torres/torres-inspections";
import { ROUTES } from "@/config/routes";
import { torresErrorKind } from "@/core/auth/torres";
import {
  isTorresApiError,
  TORRES_TECHNICAL_NOTES_LIMITS,
  type TorresCompletionRequirement,
  type TorresInspection,
  type TorresInspectionOpinion,
  type TorresLaudoOverview,
  type TorresVistoriaApi,
} from "@/infra/torres-api";

/**
 * Laudo e conclusão da vistoria (P1.6.10), sem React: consulta, rótulos, validação local da avaliação técnica, o
 * caminho para corrigir cada pendência e as mensagens de erro. A API é a autoridade: os requisitos vêm dela
 * (`requirements`) e a conclusão é conferida de novo no servidor e no banco.
 */

export const torresLaudoQueryKey = (inspectionId: string) => [...TORRES_INSPECTIONS_QUERY_KEY, "laudo", inspectionId] as const;

export function laudoQueryOptions(api: Pick<TorresVistoriaApi, "getInspectionLaudo">, inspectionId: string) {
  return queryOptions({
    queryKey: torresLaudoQueryKey(inspectionId),
    queryFn: ({ signal }) => api.getInspectionLaudo(inspectionId, { signal }),
    retry: false,
    staleTime: 0,
  });
}

export const OPINION_LABELS: Readonly<Record<TorresInspectionOpinion, string>> = Object.freeze({
  APROVADO: "Aprovado",
  APROVADO_COM_OBSERVACOES: "Aprovado com observações",
  REPROVADO: "Reprovado",
});

export const laudoFileName = (inspection: Pick<TorresInspection, "number">) => `laudo-vistoria-${inspection.number}.pdf`;

export interface AssessmentDraft {
  opinion: TorresInspectionOpinion | "";
  technicalNotes: string;
}

export const assessmentDraftOf = (overview: Pick<TorresLaudoOverview, "assessment">): AssessmentDraft => ({
  opinion: overview.assessment.opinion ?? "",
  technicalNotes: overview.assessment.technicalNotes ?? "",
});

/** Igual ao gravado? (o servidor apara e troca \r\n por \n; a comparação faz o mesmo). */
export function isAssessmentDirty(draft: AssessmentDraft, overview: Pick<TorresLaudoOverview, "assessment">): boolean {
  const normalize = (text: string) => text.replace(/\r\n?/g, "\n").trim();
  return draft.opinion !== (overview.assessment.opinion ?? "") || normalize(draft.technicalNotes) !== normalize(overview.assessment.technicalNotes ?? "");
}

/** Erro local antes de enviar (o tamanho máximo; o mínimo de 10 caracteres só vale para concluir). */
export function assessmentDraftError(draft: AssessmentDraft): string | null {
  return [...draft.technicalNotes.trim()].length > TORRES_TECHNICAL_NOTES_LIMITS.max ? `As observações técnicas podem ter até ${TORRES_TECHNICAL_NOTES_LIMITS.max} caracteres.` : null;
}

/** Onde corrigir cada pendência da conclusão (`null` = nesta mesma tela). */
export function requirementLink(requirement: Pick<TorresCompletionRequirement, "code">, inspectionId: string): { to: string; label: string } | null {
  switch (requirement.code) {
    case "FIELDS_MISSING":
      return { to: ROUTES.inspectionEdit(inspectionId), label: "Editar dados" };
    case "CHECKLIST_PENDING":
    case "CHECKLIST_NOTES_MISSING":
      return { to: ROUTES.inspectionChecklist(inspectionId), label: "Abrir checklist" };
    case "PHOTOS_MISSING":
      return { to: ROUTES.inspectionPhotos(inspectionId), label: "Abrir fotos" };
    default:
      return null;
  }
}

/** Códigos do laudo cuja mensagem do servidor já é a mensagem certa para a pessoa (texto seguro, sem detalhes). */
const SERVER_MESSAGE_CODES = new Set([
  "LAUDO_STORAGE_UNAVAILABLE",
  "LAUDO_PHOTOS_UNAVAILABLE",
  "LAUDO_BUSY",
  "LAUDO_TIMEOUT",
  "LAUDO_GENERATION_FAILED",
  "LAUDO_OUTCOME_UNKNOWN",
  "LAUDO_NOT_FOUND",
]);

/** Mensagem do erro de uma ação do laudo, sem detalhes técnicos. */
export function describeLaudoError(error: unknown): string {
  if (isTorresApiError(error)) {
    if (SERVER_MESSAGE_CODES.has(error.code) && error.message) return error.message;
    switch (error.code) {
      case "INSPECTION_INCOMPLETE":
        return "A vistoria ainda não pode ser concluída. Veja o que falta abaixo.";
      case "INSPECTION_VERSION_CONFLICT":
        return "A vistoria foi alterada por outra operação. Os dados foram recarregados: confira e tente de novo.";
      case "INSPECTION_INVALID_STATE":
        return "A vistoria não está mais em rascunho. Os dados foram recarregados.";
      case "ASSESSMENT_VERSION_CONFLICT":
        return "A avaliação técnica foi alterada por outra operação. Os dados foram recarregados: confira e tente de novo.";
    }
  }
  switch (torresErrorKind(error)) {
    case "not_found":
      return "Vistoria não encontrada. Ela pode ter sido excluída ou não estar disponível para a sua conta.";
    case "forbidden":
      return "Seu acesso não permite esta operação.";
    case "unauthorized":
    case "session_changed":
      return "Sua sessão mudou. Entre novamente para continuar.";
    case "network":
      return "Sem conexão com o servidor. Verifique a internet e tente novamente.";
    case "rate_limited":
      return "Muitas solicitações seguidas. Aguarde um pouco e tente novamente.";
    case "validation":
      return "Algum valor não foi aceito. Confira e tente de novo.";
    case "unavailable":
      return "O serviço está temporariamente indisponível. Tente novamente em instantes.";
    default:
      return "Não foi possível concluir a operação. Tente novamente.";
  }
}

/**
 * Depois de uma falha na conclusão: recarregar para descobrir o estado real? Sem resposta conclusiva (rede, servidor,
 * resposta inválida) a vistoria pode ter sido concluída; conflito e estado inválido também pedem os dados atuais.
 */
export function shouldReloadAfterCompletionError(error: unknown): boolean {
  if (isTorresApiError(error) && ["INSPECTION_VERSION_CONFLICT", "INSPECTION_INVALID_STATE", "ASSESSMENT_VERSION_CONFLICT"].includes(error.code)) return true;
  return ["network", "server", "invalid_response", "unavailable", "unknown"].includes(torresErrorKind(error));
}
