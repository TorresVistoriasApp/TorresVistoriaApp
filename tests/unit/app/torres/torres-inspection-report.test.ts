import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { TorresAuthContext } from "@/app/torres/torres-auth-context";
import { describeReportError, reportFileName } from "@/app/torres/torres-inspection-report";
import { InspectionReportCard } from "@/app/torres/torres-inspection-report-card";
import { TorresApiError, type TorresApiErrorKind } from "@/infra/torres-api";

/** P1.6.9 — relatório em PDF na tela: mensagens, nome do arquivo e o cartão no detalhe. O fluxo no Chrome: torres-inspection-report.browser.test.ts. */

const error = (kind: TorresApiErrorKind, code = "X", status: number | null = 500) => new TorresApiError({ kind, status, code, path: "/vistoria/inspections" });

describe("relatório da vistoria na tela", () => {
  it("nome do arquivo só com o número da vistoria", () => {
    expect(reportFileName({ number: 42 })).toBe("relatorio-vistoria-42.pdf");
  });

  it("mensagens por erro, sem detalhes técnicos", () => {
    expect(describeReportError(error("unavailable", "REPORT_BUSY", 503))).toBe("Muitos relatórios sendo gerados agora. Tente novamente em instantes.");
    expect(describeReportError(error("unavailable", "REPORT_TIMEOUT", 503))).toBe("O relatório demorou demais para ser gerado. Tente novamente.");
    expect(describeReportError(error("not_found", "INSPECTION_NOT_FOUND", 404))).toMatch(/^Vistoria não encontrada/);
    expect(describeReportError(error("forbidden", "FORBIDDEN", 403))).toBe("Seu acesso não permite gerar o relatório desta vistoria.");
    expect(describeReportError(error("unauthorized", "UNAUTHENTICATED", 401))).toMatch(/Entre novamente/);
    expect(describeReportError(error("network", "NETWORK_ERROR", null))).toMatch(/Sem conexão/);
    expect(describeReportError(error("server", "REPORT_GENERATION_FAILED", 500))).toBe("Não foi possível gerar o relatório. Tente novamente.");
    expect(describeReportError(new Error("stack interna"))).toBe("Não foi possível gerar o relatório. Tente novamente.");
  });

  it("cartão no detalhe: título, explicação e o botão de download; nada é pedido à API antes do clique", () => {
    let calls = 0;
    const markup = renderToStaticMarkup(
      createElement(
        TorresAuthContext.Provider,
        { value: { revalidate: async () => undefined } as never },
        createElement(InspectionReportCard, {
          api: {
            downloadInspectionReport: async () => {
              calls += 1;
              return new Blob();
            },
          },
          inspection: { id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b", number: 7 },
        }),
      ),
    );
    expect(markup).toContain("Relatório");
    expect(markup).toContain("PDF com os dados da vistoria, o checklist e as fotos registradas até agora.");
    expect(markup).toContain("Baixar relatório (PDF)");
    expect(markup).not.toContain('role="alert"');
    expect(calls).toBe(0);
  });
});
