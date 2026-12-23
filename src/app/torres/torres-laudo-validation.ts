import { torresErrorKind } from "@/core/auth/torres";
import { isTorresApiError, type TorresLaudoVerification, type TorresLaudoVerificationApi } from "@/infra/torres-api";

/**
 * Validação pública do laudo no modo Torres (P1.7.4), sem React.
 *
 * - Sem sessão: a página é pública (`/validar/:codigo`) e funciona com ou sem conta conectada.
 * - Uma consulta por código, sem nova tentativa automática (o servidor limita por IP); "Tentar novamente" refaz.
 * - Seis telas: carregando, válido e íntegro, válido com falha de integridade, arquivo indisponível, não encontrado
 *   (código inválido ou inexistente: o servidor não diferencia) e erro de comunicação (com nova tentativa).
 * - Nada é guardado no aparelho: só o cache em memória do React Query, esvaziado nas fronteiras de sessão.
 */

export const TORRES_LAUDO_VALIDATION_QUERY_KEY = ["torres", "public", "laudo-validation"] as const;

export function laudoValidationQueryOptions(api: Pick<TorresLaudoVerificationApi, "validateLaudo">, code: string) {
  return {
    queryKey: [...TORRES_LAUDO_VALIDATION_QUERY_KEY, code] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.validateLaudo(code, { signal }),
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
  };
}

export type FoundLaudo = Extract<TorresLaudoVerification, { valid: true }>;

export type LaudoValidationScreen =
  | { kind: "loading" }
  | { kind: "valid"; laudo: FoundLaudo }
  | { kind: "tampered"; laudo: FoundLaudo }
  | { kind: "unverifiable"; laudo: FoundLaudo }
  | { kind: "not_found" }
  | { kind: "error"; message: string };

/** Tela a mostrar a partir do estado da consulta. Erro nunca vira "não encontrado". */
export function laudoValidationScreen(query: { data?: TorresLaudoVerification | undefined; error?: unknown; isPending: boolean }): LaudoValidationScreen {
  if (query.error) return { kind: "error", message: describeLaudoValidationError(query.error) };
  if (query.isPending || !query.data) return { kind: "loading" };
  const result = query.data;
  if (!result.valid) return { kind: "not_found" };
  switch (result.integrity) {
    case "OK":
      return { kind: "valid", laudo: result };
    case "FALHA":
      return { kind: "tampered", laudo: result };
    default:
      return { kind: "unverifiable", laudo: result };
  }
}

/** Mensagem do erro de comunicação, sem detalhes técnicos. */
export function describeLaudoValidationError(error: unknown): string {
  const kind = torresErrorKind(error);
  if (kind === "rate_limited") {
    const seconds = isTorresApiError(error) ? error.retryAfterSeconds : null;
    return seconds
      ? `Muitas consultas em pouco tempo. Aguarde ${seconds} s e tente novamente.`
      : "Muitas consultas em pouco tempo. Aguarde um pouco e tente novamente.";
  }
  if (kind === "network") return "Sem conexão com o servidor. Verifique a internet e tente novamente.";
  return "Não foi possível validar o laudo agora. Tente novamente em instantes.";
}

const ISSUED_AT_FORMAT = new Intl.DateTimeFormat("pt-BR", {
  day: "2-digit",
  month: "2-digit",
  year: "numeric",
  hour: "2-digit",
  minute: "2-digit",
  timeZone: "America/Sao_Paulo",
});

/** Data e hora da emissão no horário de Brasília (o mesmo do número do laudo). */
export const formatIssuedAt = (iso: string) => `${ISSUED_AT_FORMAT.format(new Date(iso))} (horário de Brasília)`;

/** Data da vistoria (AAAA-MM-DD → DD/MM/AAAA), sem fuso. */
export const formatInspectionDate = (date: string | null) => (date ? date.split("-").reverse().join("/") : "Não informada");

export const INTEGRITY_STATUS: Readonly<Record<FoundLaudo["integrity"], string>> = Object.freeze({
  OK: "Documento íntegro",
  FALHA: "Documento adulterado ou substituído",
  INDISPONIVEL: "Arquivo indisponível para verificação",
});

/** Campos mostrados do laudo encontrado: só os de identificação que o servidor devolve. */
export function laudoValidationFields(laudo: FoundLaudo): Array<{ label: string; value: string }> {
  return [
    { label: "Empresa", value: laudo.companyName ?? "Não informada" },
    { label: "Número do laudo", value: laudo.laudoNumber },
    { label: "Emitido em", value: formatIssuedAt(laudo.issuedAt) },
    { label: "Data da vistoria", value: formatInspectionDate(laudo.inspectionDate) },
    { label: "Integridade", value: laudo.integrity },
    { label: "Situação", value: INTEGRITY_STATUS[laudo.integrity] },
  ];
}
