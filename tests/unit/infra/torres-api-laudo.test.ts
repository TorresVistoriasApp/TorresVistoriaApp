import { describe, expect, it, vi } from "vitest";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import { createTorresVistoriaApi } from "@/infra/torres-api/vistoria-api";

/** P1.6.10 — cliente do laudo e da conclusão (contrato do backend), com `fetch` simulado. */

const INSPECTION = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const ACCOUNT = "44444444-4444-4444-8444-444444444444";
const LAUDO = {
  id: "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c",
  laudoNumber: "TV-2026-000042",
  verificationCode: "TV-K7M2-9XQH-4NWP",
  contentDigest: "a".repeat(64),
  sizeBytes: 1234,
  sha256: "b".repeat(64),
  issuedByAccountId: ACCOUNT,
  issuedAt: "2026-12-24T12:00:00.000Z",
};
const OVERVIEW = {
  inspectionId: INSPECTION,
  status: "DRAFT",
  editable: true,
  assessment: { opinion: null, technicalNotes: null, rowVersion: 0, updatedAt: null },
  laudo: null,
  requirements: { ready: false, missing: [{ code: "OPINION_MISSING", message: "Selecione o parecer técnico." }] },
};
const INSPECTION_BODY = {
  id: INSPECTION, number: 42, status: "COMPLETED", inspectionTypeId: null, responsibleAccountId: ACCOUNT, createdByAccountId: ACCOUNT,
  inspectionDate: null, inspectionTime: null, location: null, clientName: null, clientDocument: null, clientPhone: null, clientEmail: null,
  plate: null, chassis: null, renavam: null, brand: null, model: null, version: null, color: null, fuel: null, manufactureYear: null,
  modelYear: null, mileage: null, situation: null, rowVersion: 2, createdAt: "2026-12-24T11:00:00.000Z", updatedAt: "2026-12-24T12:00:00.000Z",
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function setup(respond: (url: string, init: RequestInit) => Response) {
  const fetch = vi.fn<FetchLike>(async (url, init) => respond(url, init));
  const client = createTorresApiClient({ baseUrl: "", fetch, upload: null, session: () => ({ id: ACCOUNT, isCurrent: () => true }) });
  return { api: createTorresVistoriaApi(client), fetch };
}

describe("laudo e conclusão", () => {
  it("visão geral: GET no caminho da vistoria; resposta de outra vistoria ou fora do contrato → invalid_response", async () => {
    const { api, fetch } = setup(() => json(OVERVIEW));
    expect(await api.getInspectionLaudo(INSPECTION)).toEqual(OVERVIEW);
    expect(fetch.mock.calls[0]![0]).toBe(`/api/v1/vistoria/inspections/${INSPECTION}/laudo`);
    for (const body of [{ ...OVERVIEW, inspectionId: LAUDO.id }, { ...OVERVIEW, laudo: { ...LAUDO, verificationCode: "123" } }, { ...OVERVIEW, assessment: { ...OVERVIEW.assessment, opinion: "OTIMO" } }]) {
      await expect(setup(() => json(body)).api.getInspectionLaudo(INSPECTION)).rejects.toMatchObject({ kind: "invalid_response" });
    }
  });

  it("avaliação técnica: PUT só com parecer, observações e versão, com CSRF e sessão; valores fora do contrato não saem do aparelho", async () => {
    const { api, fetch } = setup(() => json({ ...OVERVIEW, assessment: { opinion: "APROVADO", technicalNotes: "Observação técnica.", rowVersion: 1, updatedAt: LAUDO.issuedAt } }));
    const saved = await api.saveInspectionAssessment(INSPECTION, { opinion: "APROVADO", technicalNotes: "Observação técnica.", rowVersion: 0 });
    expect(saved.assessment.rowVersion).toBe(1);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`/api/v1/vistoria/inspections/${INSPECTION}/assessment`);
    expect(init).toMatchObject({ method: "PUT", credentials: "include" });
    expect(init.headers).toMatchObject({ "Content-Type": "application/json", "X-Torres-Request": "1" });
    expect(JSON.parse(init.body as string)).toEqual({ opinion: "APROVADO", technicalNotes: "Observação técnica.", rowVersion: 0 });
    const local = setup(() => json(OVERVIEW));
    await expect(local.api.saveInspectionAssessment(INSPECTION, { opinion: "OTIMO" as never, technicalNotes: null, rowVersion: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(local.api.saveInspectionAssessment(INSPECTION, { opinion: null, technicalNotes: "x".repeat(5001), rowVersion: 0 })).rejects.toBeInstanceOf(RangeError);
    await expect(local.api.saveInspectionAssessment(INSPECTION, { opinion: null, technicalNotes: null, rowVersion: -1 })).rejects.toBeInstanceOf(RangeError);
    expect(local.fetch).not.toHaveBeenCalled();
  });

  it("conclusão: POST só com a versão; a resposta precisa ser a MESMA vistoria, concluída, com o laudo", async () => {
    const { api, fetch } = setup(() => json({ inspection: INSPECTION_BODY, laudo: LAUDO }));
    const done = await api.completeInspection(INSPECTION, 1);
    expect(done.laudo).toEqual(LAUDO);
    expect(fetch.mock.calls[0]![0]).toBe(`/api/v1/vistoria/inspections/${INSPECTION}/complete`);
    expect(JSON.parse(fetch.mock.calls[0]![1].body as string)).toEqual({ rowVersion: 1 });
    for (const body of [{ inspection: { ...INSPECTION_BODY, status: "DRAFT" }, laudo: LAUDO }, { inspection: { ...INSPECTION_BODY, id: LAUDO.id }, laudo: LAUDO }, { inspection: INSPECTION_BODY }]) {
      await expect(setup(() => json(body)).api.completeInspection(INSPECTION, 1)).rejects.toMatchObject({ kind: "invalid_response" });
    }
    await expect(api.completeInspection(INSPECTION, 0)).rejects.toBeInstanceOf(RangeError);
  });

  it("erros mantêm o código (422 com a lista, 409, 503); download só aceita PDF; id inválido não sai", async () => {
    const error = (code: string, status: number, details: unknown[] = []) => () => json({ error: { code, message: "Mensagem segura.", requestId: "r", details } }, status);
    await expect(setup(error("INSPECTION_INCOMPLETE", 422, [{ location: "body", path: "/", rule: "PHOTOS_MISSING", message: "Envie ao menos uma foto." }])).api.completeInspection(INSPECTION, 1)).rejects.toMatchObject({ code: "INSPECTION_INCOMPLETE" });
    await expect(setup(error("INSPECTION_VERSION_CONFLICT", 409)).api.completeInspection(INSPECTION, 1)).rejects.toMatchObject({ code: "INSPECTION_VERSION_CONFLICT" });
    await expect(setup(error("LAUDO_STORAGE_UNAVAILABLE", 503)).api.completeInspection(INSPECTION, 1)).rejects.toMatchObject({ kind: "unavailable", code: "LAUDO_STORAGE_UNAVAILABLE" });

    const pdf = new TextEncoder().encode("%PDF-1.3\n%%EOF");
    const download = setup(() => new Response(pdf, { headers: { "content-type": "application/pdf" } }));
    expect((await download.api.downloadInspectionLaudo(INSPECTION)).type).toBe("application/pdf");
    expect(download.fetch.mock.calls[0]![0]).toBe(`/api/v1/vistoria/inspections/${INSPECTION}/laudo/content`);
    await expect(setup(() => json(OVERVIEW)).api.downloadInspectionLaudo(INSPECTION)).rejects.toMatchObject({ kind: "invalid_response" });

    const { api, fetch } = setup(() => json(OVERVIEW));
    await expect(api.getInspectionLaudo("../x")).rejects.toBeInstanceOf(TorresApiError);
    await expect(api.completeInspection("1", 1)).rejects.toBeInstanceOf(TorresApiError);
    expect(fetch).not.toHaveBeenCalled();
  });
});
