import { describe, expect, it, vi } from "vitest";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresApiClient, TORRES_PDF_TYPES, type FetchLike } from "@/infra/torres-api/http-client";
import { createTorresVistoriaApi } from "@/infra/torres-api/vistoria-api";

/** P1.6.9 — cliente do relatório em PDF (contrato do backend), com `fetch` simulado. */

const INSPECTION = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const PDF = new TextEncoder().encode("%PDF-1.3\n...%%EOF");
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function setup(respond: (url: string, init: RequestInit) => Response) {
  const fetch = vi.fn<FetchLike>(async (url, init) => respond(url, init));
  const client = createTorresApiClient({ baseUrl: "", fetch, upload: null, session: () => ({ id: "44444444-4444-4444-8444-444444444444", isCurrent: () => true }) });
  return { api: createTorresVistoriaApi(client), fetch };
}

describe("relatório em PDF", () => {
  it("GET do relatório no caminho da vistoria, só aceitando PDF, com cookie e sem cache; devolve o Blob", async () => {
    const { api, fetch } = setup(() => new Response(PDF, { status: 200, headers: { "content-type": "application/pdf" } }));
    const blob = await api.downloadInspectionReport(INSPECTION);
    expect(blob.type).toBe("application/pdf");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(PDF);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`/api/v1/vistoria/inspections/${INSPECTION}/report`);
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store", redirect: "error" });
    expect((init.headers as Record<string, string>).Accept).toBe(TORRES_PDF_TYPES.join(", "));
    expect(init.body).toBeUndefined();
  });

  it("outra coisa no lugar do PDF (HTML, JSON, imagem, vazio) → invalid_response", async () => {
    for (const response of [
      () => new Response("<html>", { headers: { "content-type": "text/html" } }),
      () => json({ ok: true }),
      () => new Response(PDF, { headers: { "content-type": "image/png" } }),
      () => new Response(new Uint8Array(), { headers: { "content-type": "application/pdf" } }),
    ]) {
      await expect(setup(response).api.downloadInspectionReport(INSPECTION)).rejects.toMatchObject({ kind: "invalid_response" });
    }
  });

  it("erros da API mantêm o código (404, 503 REPORT_BUSY, 500 REPORT_GENERATION_FAILED)", async () => {
    const error = (code: string, status: number) => () => json({ error: { code, message: "x", requestId: "r" } }, status);
    await expect(setup(error("INSPECTION_NOT_FOUND", 404)).api.downloadInspectionReport(INSPECTION)).rejects.toMatchObject({ kind: "not_found", code: "INSPECTION_NOT_FOUND" });
    await expect(setup(error("REPORT_BUSY", 503)).api.downloadInspectionReport(INSPECTION)).rejects.toMatchObject({ kind: "unavailable", code: "REPORT_BUSY" });
    await expect(setup(error("REPORT_GENERATION_FAILED", 500)).api.downloadInspectionReport(INSPECTION)).rejects.toMatchObject({ code: "REPORT_GENERATION_FAILED" });
  });

  it("id inválido não sai do aparelho; cancelamento vira aborted", async () => {
    const { api, fetch } = setup(() => new Response(PDF, { headers: { "content-type": "application/pdf" } }));
    await expect(api.downloadInspectionReport("../x")).rejects.toBeInstanceOf(TorresApiError);
    expect(fetch).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort();
    const aborting = setup((_url, init) => {
      if (init.signal?.aborted) throw new DOMException("cancelado", "AbortError");
      return new Response(PDF, { headers: { "content-type": "application/pdf" } });
    });
    await expect(aborting.api.downloadInspectionReport(INSPECTION, { signal: controller.signal })).rejects.toMatchObject({ kind: "aborted" });
  });
});
