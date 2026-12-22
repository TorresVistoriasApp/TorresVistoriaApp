import { describe, expect, it } from "vitest";
import {
  assessmentDraftError,
  assessmentDraftOf,
  describeLaudoError,
  isAssessmentDirty,
  laudoFileName,
  OPINION_LABELS,
  requirementLink,
  shouldReloadAfterCompletionError,
} from "@/app/torres/torres-inspection-laudo";
import { ROUTES } from "@/config/routes";
import { TorresApiError, type TorresApiErrorKind } from "@/infra/torres-api";

/** P1.6.10 — laudo na tela (sem React): rascunho da avaliação, pendências, mensagens e recarga depois de erro. O fluxo no Chrome: torres-inspection-laudo.browser.test.ts. */

const ID = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const error = (kind: TorresApiErrorKind, code: string, status: number | null, message?: string) =>
  new TorresApiError({ kind, status, code, path: "/vistoria/inspections", ...(message ? { message } : {}) });
const overview = (opinion: "APROVADO" | null, technicalNotes: string | null) => ({ assessment: { opinion, technicalNotes, rowVersion: opinion ? 1 : 0, updatedAt: null } });

describe("laudo na tela", () => {
  it("rascunho da avaliação: parte do gravado; alterado só quando muda de fato (aparado, \\r\\n = \\n)", () => {
    const saved = overview("APROVADO", "linha 1\nlinha 2");
    const draft = assessmentDraftOf(saved);
    expect(draft).toEqual({ opinion: "APROVADO", technicalNotes: "linha 1\nlinha 2" });
    expect(isAssessmentDirty({ ...draft, technicalNotes: "  linha 1\r\nlinha 2 " }, saved)).toBe(false);
    expect(isAssessmentDirty({ ...draft, opinion: "REPROVADO" }, saved)).toBe(true);
    expect(isAssessmentDirty({ opinion: "", technicalNotes: "" }, overview(null, null))).toBe(false);
    expect(assessmentDraftError({ opinion: "", technicalNotes: "x".repeat(5001) })).toMatch(/até 5000/);
    expect(assessmentDraftError({ opinion: "", technicalNotes: "curta" })).toBeNull();
  });

  it("rótulos e nome do arquivo", () => {
    expect(OPINION_LABELS).toEqual({ APROVADO: "Aprovado", APROVADO_COM_OBSERVACOES: "Aprovado com observações", REPROVADO: "Reprovado" });
    expect(laudoFileName({ number: 42 })).toBe("laudo-vistoria-42.pdf");
  });

  it("cada pendência leva à tela que a corrige; parecer e observações ficam nesta tela", () => {
    expect(requirementLink({ code: "FIELDS_MISSING" }, ID)).toEqual({ to: ROUTES.inspectionEdit(ID), label: "Editar dados" });
    expect(requirementLink({ code: "CHECKLIST_PENDING" }, ID)).toEqual({ to: ROUTES.inspectionChecklist(ID), label: "Abrir checklist" });
    expect(requirementLink({ code: "CHECKLIST_NOTES_MISSING" }, ID)?.to).toBe(ROUTES.inspectionChecklist(ID));
    expect(requirementLink({ code: "PHOTOS_MISSING" }, ID)).toEqual({ to: ROUTES.inspectionPhotos(ID), label: "Abrir fotos" });
    expect(requirementLink({ code: "OPINION_MISSING" }, ID)).toBeNull();
    expect(requirementLink({ code: "TECHNICAL_NOTES_MISSING" }, ID)).toBeNull();
  });

  it("mensagens: as do laudo vêm do servidor (texto seguro); as demais são da tela, sem detalhes técnicos", () => {
    expect(describeLaudoError(error("unavailable", "LAUDO_PHOTOS_UNAVAILABLE", 503, "Alguma foto da vistoria não pôde ser lida agora."))).toBe("Alguma foto da vistoria não pôde ser lida agora.");
    expect(describeLaudoError(error("validation", "INSPECTION_INCOMPLETE", 422))).toMatch(/ainda não pode ser concluída/);
    expect(describeLaudoError(error("conflict" as TorresApiErrorKind, "INSPECTION_VERSION_CONFLICT", 409))).toMatch(/alterada por outra operação/);
    expect(describeLaudoError(error("conflict" as TorresApiErrorKind, "INSPECTION_INVALID_STATE", 409))).toMatch(/não está mais em rascunho/);
    expect(describeLaudoError(error("not_found", "INSPECTION_NOT_FOUND", 404))).toMatch(/^Vistoria não encontrada/);
    expect(describeLaudoError(error("network", "NETWORK_ERROR", null))).toMatch(/Sem conexão/);
    expect(describeLaudoError(new Error("stack interna"))).toBe("Não foi possível concluir a operação. Tente novamente.");
  });

  it("depois de falhar a conclusão, recarrega quando o resultado é incerto ou a versão mudou; não recarrega por pendência", () => {
    for (const reload of [
      error("network", "NETWORK_ERROR", null),
      error("server", "INTERNAL", 500),
      error("unavailable", "LAUDO_STORAGE_UNAVAILABLE", 503),
      error("conflict" as TorresApiErrorKind, "INSPECTION_VERSION_CONFLICT", 409),
      error("conflict" as TorresApiErrorKind, "INSPECTION_INVALID_STATE", 409),
    ]) {
      expect(shouldReloadAfterCompletionError(reload), reload.code).toBe(true);
    }
    expect(shouldReloadAfterCompletionError(error("validation", "INSPECTION_INCOMPLETE", 422))).toBe(false);
    expect(shouldReloadAfterCompletionError(error("forbidden", "FORBIDDEN", 403))).toBe(false);
  });
});
