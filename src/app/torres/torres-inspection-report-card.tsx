import { FileDown } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTorresAuth } from "@/app/torres/torres-auth-context";
import { catalogRetryAction } from "@/app/torres/torres-catalog";
import { describeReportError, reportFileName, saveReportFile } from "@/app/torres/torres-inspection-report";
import type { TorresInspection, TorresVistoriaApi } from "@/infra/torres-api";
import { Button } from "@/shared/ui/button";

/**
 * Relatório da vistoria em PDF (P1.6.9). A API gera o arquivo na hora, no escopo da sessão (dados, checklist e
 * fotos); a tela só baixa o resultado e o entrega ao navegador como download. Nada fica guardado no aplicativo: o
 * endereço `blob:` é liberado logo depois do download.
 */

type ReportState = { status: "idle" } | { status: "generating" } | { status: "done" } | { status: "failed"; error: unknown };

export interface InspectionReportCardProps {
  api: Pick<TorresVistoriaApi, "downloadInspectionReport">;
  inspection: Pick<TorresInspection, "id" | "number">;
  /** Substituível nos testes. */
  save?: (file: Blob, fileName: string) => void;
}

export function InspectionReportCard({ api, inspection, save = saveReportFile }: InspectionReportCardProps) {
  const titleId = useId();
  const { revalidate } = useTorresAuth();
  const [state, setState] = useState<ReportState>({ status: "idle" });
  const controller = useRef<AbortController | null>(null);

  // Sair da tela cancela a geração em andamento.
  useEffect(() => () => controller.current?.abort(), []);

  async function generate() {
    if (state.status === "failed" && catalogRetryAction(state.error) === "revalidate") {
      void revalidate();
      return;
    }
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setState({ status: "generating" });
    try {
      const file = await api.downloadInspectionReport(inspection.id, { signal: current.signal });
      if (current.signal.aborted) return;
      save(file, reportFileName(inspection));
      setState({ status: "done" });
    } catch (error) {
      if (current.signal.aborted) return;
      setState({ status: "failed", error });
    }
  }

  const generating = state.status === "generating";
  return (
    <section aria-labelledby={titleId} className="surface space-y-3 p-6">
      <h2 id={titleId} className="text-base font-bold text-foreground">
        Relatório
      </h2>
      <p className="text-sm text-muted-foreground">PDF com os dados da vistoria, o checklist e as fotos registradas até agora.</p>
      {state.status === "failed" ? (
        <p role="alert" className="text-sm text-destructive">
          {describeReportError(state.error)}
        </p>
      ) : null}
      {generating ? (
        <p role="status" className="text-sm text-muted-foreground">
          Gerando relatório… isso pode levar alguns segundos.
        </p>
      ) : null}
      {state.status === "done" ? (
        <p role="status" className="text-sm text-foreground">
          Relatório gerado. O download foi iniciado.
        </p>
      ) : null}
      <Button type="button" size="sm" variant="outline" disabled={generating} onClick={() => void generate()}>
        <FileDown aria-hidden className="mr-2 h-4 w-4" />
        {generating ? "Gerando relatório…" : state.status === "failed" ? "Tentar de novo" : "Baixar relatório (PDF)"}
      </Button>
    </section>
  );
}
