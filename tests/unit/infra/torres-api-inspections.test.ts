import { describe, expect, it, vi } from "vitest";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import { TorresApiError } from "@/infra/torres-api/errors";
import {
  createTorresVistoriaApi,
  INSPECTION_MAX_LIMIT,
  INSPECTION_MAX_OFFSET,
  TORRES_INSPECTION_STATUSES,
  torresInspectionPageSchema,
} from "@/infra/torres-api/vistoria-api";
import { INSPECTION_PAGE_LIMITS, INSPECTION_STATUSES } from "../../../server/src/modules/vistoria/inspections/inspection-input";

/** P1.6.2 e P1.6.3 — cliente da listagem e do detalhe de vistorias (contrato do backend), com `fetch` simulado. */

const ITEM = {
  id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b",
  number: 7,
  status: "DRAFT",
  inspectionTypeId: null,
  responsibleAccountId: "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c",
  inspectionDate: null,
  clientName: null,
  plate: null,
  brand: null,
  model: null,
  situation: null,
  createdAt: "2026-12-08T12:00:00.000Z",
  updatedAt: "2026-12-08T12:00:00.000Z",
};
const PAGE = { items: [ITEM], page: { limit: 25, offset: 0, total: 1 } };

function setup(body: unknown) {
  const fetch = vi.fn<FetchLike>(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  const client = createTorresApiClient({ baseUrl: "", fetch, session: () => ({ id: "44444444-4444-4444-8444-444444444444", isCurrent: () => true }) });
  return { api: createTorresVistoriaApi(client), fetch };
}

describe("listInspections", () => {
  it("GET com paginação e filtros na query, sem empresa e sem corpo; rascunho vazio é aceito", async () => {
    const { api, fetch } = setup(PAGE);
    const signal = new AbortController().signal;
    expect(await api.listInspections({ limit: 25, offset: 50, status: "DRAFT", plate: "ABC", clientName: "Ana & Cia", signal })).toEqual(PAGE);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/v1/vistoria/inspections?limit=25&offset=50&status=DRAFT&plate=ABC&clientName=Ana+%26+Cia");
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store" });
    expect(init.body).toBeUndefined();
    expect(init.signal).toBe(signal);
  });

  it("só os parâmetros previstos saem: empresa ou responsável passados por engano não vão ao servidor", async () => {
    const { api, fetch } = setup(PAGE);
    await api.listInspections({ limit: 25, tenantId: "x", responsibleAccountId: "y" } as never);
    expect(fetch.mock.calls[0]![0]).toBe("/api/v1/vistoria/inspections?limit=25");
  });

  it("limites e status são os do backend", () => {
    expect(INSPECTION_MAX_LIMIT).toBe(INSPECTION_PAGE_LIMITS.maxLimit);
    expect(INSPECTION_MAX_OFFSET).toBe(INSPECTION_PAGE_LIMITS.maxOffset);
    expect(TORRES_INSPECTION_STATUSES).toEqual(INSPECTION_STATUSES);
  });

  it.each([
    { limit: 0 },
    { limit: 101 },
    { limit: 1.5 },
    { offset: -1 },
    { offset: 10_001 },
    { status: "CANCELED" },
    { plate: "A".repeat(21) },
    { clientName: "a".repeat(201) },
  ])("opção fora do contrato (%j) → RangeError sem requisição", async (options) => {
    const { api, fetch } = setup(PAGE);
    await expect(api.listInspections(options as never)).rejects.toBeInstanceOf(RangeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["status desconhecido", { ...PAGE, items: [{ ...ITEM, status: "CANCELED" }] }],
    ["número inválido", { ...PAGE, items: [{ ...ITEM, number: 0 }] }],
    ["id inválido", { ...PAGE, items: [{ ...ITEM, id: "1" }] }],
    ["data impossível", { ...PAGE, items: [{ ...ITEM, inspectionDate: "2026-02-31" }] }],
    ["campo ausente", { ...PAGE, items: [{ ...ITEM, plate: undefined }] }],
    ["vistoria repetida", { ...PAGE, items: [ITEM, ITEM] }],
    ["página maior que o limite", { items: [ITEM, { ...ITEM, id: ITEM.responsibleAccountId }], page: { limit: 1, offset: 0, total: 2 } }],
    ["sem page", { items: [] }],
    ["lista solta", [ITEM]],
  ])("resposta fora do contrato (%s) → invalid_response", async (_label, body) => {
    const error = await setup(body)
      .api.listInspections()
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TorresApiError);
    expect((error as TorresApiError).kind).toBe("invalid_response");
  });

  it("campos extras são descartados (tenantId nunca chega à tela)", () => {
    const parsed = torresInspectionPageSchema.parse({ ...PAGE, items: [{ ...ITEM, tenantId: "x" }] });
    expect(Object.keys(parsed.items[0]!).sort()).toEqual(Object.keys(ITEM).sort());
  });
});

const DETAIL = {
  ...ITEM,
  createdByAccountId: ITEM.responsibleAccountId,
  inspectionTime: null,
  location: null,
  clientDocument: null,
  clientPhone: null,
  clientEmail: null,
  chassis: null,
  renavam: null,
  version: null,
  color: null,
  fuel: null,
  manufactureYear: null,
  modelYear: null,
  mileage: null,
  rowVersion: 1,
};

describe("getInspection", () => {
  it("GET pelo id, sem query, sem empresa e sem corpo; hora com segundos", async () => {
    const body = { ...DETAIL, inspectionTime: "09:30:00", mileage: 0 };
    const { api, fetch } = setup(body);
    const signal = new AbortController().signal;
    expect(await api.getInspection(ITEM.id, { signal })).toEqual(body);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`/api/v1/vistoria/inspections/${ITEM.id}`);
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store" });
    expect(init.body).toBeUndefined();
    expect(init.signal).toBe(signal);
  });

  it.each(["abc", "", "../session", `${ITEM.id}/archive`, "1"])("id impossível (%j) → not_found sem requisição", async (id) => {
    const { api, fetch } = setup(DETAIL);
    await expect(api.getInspection(id)).rejects.toMatchObject({ kind: "not_found" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    ["outra vistoria", { ...DETAIL, id: ITEM.responsibleAccountId }],
    ["só o resumo", ITEM],
    ["quilometragem negativa", { ...DETAIL, mileage: -1 }],
    ["hora impossível", { ...DETAIL, inspectionTime: "25:00" }],
    ["lista", [DETAIL]],
  ])("resposta fora do contrato (%s) → invalid_response", async (_label, body) => {
    await expect(setup(body).api.getInspection(ITEM.id)).rejects.toMatchObject({ kind: "invalid_response" });
  });

  it("campos extras são descartados (tenantId nunca chega à tela)", async () => {
    const inspection = await setup({ ...DETAIL, tenantId: "x" }).api.getInspection(ITEM.id);
    expect(Object.keys(inspection).sort()).toEqual(Object.keys(DETAIL).sort());
  });
});
