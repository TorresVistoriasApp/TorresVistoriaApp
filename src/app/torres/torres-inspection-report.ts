import { torresErrorKind } from "@/core/auth/torres";
import { isTorresApiError, type TorresInspection } from "@/infra/torres-api";

/**
 * Relatório da vistoria em PDF (P1.6.9), sem React: nome do arquivo, mensagens de erro e a entrega do arquivo ao
 * navegador. A tela está em torres-inspection-report-card.tsx.
 */

export const reportFileName = (inspection: Pick<TorresInspection, "number">) => `relatorio-vistoria-${inspection.number}.pdf`;

/** Mensagem do erro ao gerar o relatório, sem detalhes técnicos. */
export function describeReportError(error: unknown): string {
  const code = isTorresApiError(error) ? error.code : null;
  if (code === "REPORT_BUSY") return "Muitos relatórios sendo gerados agora. Tente novamente em instantes.";
  if (code === "REPORT_TIMEOUT") return "O relatório demorou demais para ser gerado. Tente novamente.";
  switch (torresErrorKind(error)) {
    case "not_found":
      return "Vistoria não encontrada. Ela pode ter sido excluída ou não estar disponível para a sua conta.";
    case "forbidden":
      return "Seu acesso não permite gerar o relatório desta vistoria.";
    case "unauthorized":
    case "session_changed":
      return "Sua sessão mudou. Entre novamente para gerar o relatório.";
    case "network":
      return "Sem conexão com o servidor. Verifique a internet e tente novamente.";
    case "rate_limited":
      return "Muitas solicitações seguidas. Aguarde um pouco e tente novamente.";
    case "unavailable":
      return "O serviço está temporariamente indisponível. Tente novamente em instantes.";
    default:
      return "Não foi possível gerar o relatório. Tente novamente.";
  }
}

/** Entrega o arquivo ao navegador como download e libera o endereço temporário. */
export function saveReportFile(file: Blob, fileName: string): void {
  const url = URL.createObjectURL(file);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noopener";
  link.style.display = "none";
  document.body.append(link);
  try {
    link.click();
  } finally {
    link.remove();
    // Dá tempo ao navegador de iniciar o download antes de liberar o blob.
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
  }
}
