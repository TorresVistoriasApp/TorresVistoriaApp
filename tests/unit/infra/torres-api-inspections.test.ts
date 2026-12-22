import { describe, expect, it, vi } from "vitest";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import { TorresApiError } from "@/infra/torres-api/errors";
import {
  createTorresVistoriaApi,
  INSPECTION_DATE_LIMITS,
  INSPECTION_LIST_SORTS,
  INSPECTION_MAX_LIMIT,
  INSPECTION_MAX_OFFSET,
  INSPECTION_PLATE_MATCHES,
  INSPECTION_SEARCH_LIMITS,
  TORRES_INSPECTION_STATUSES,
  torresInspectionPageSchema,
} from "@/infra/torres-api/vistoria-api";
import {
  INSPECTION_LIST_SORTS as BACKEND_LIST_SORTS,
  INSPECTION_PAGE_LIMITS,
  INSPECTION_SEARCH_LIMITS as BACKEND_SEARCH_LIMITS,
  INSPECTION_STATUSES,
  listInspectionsSchema,
} from "../../../server/src/modules/vistoria/inspections/inspection-input";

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
const TYPE_ID = "5a0e9b1c-2d3e-4f40-8a1b-2c3d4e5f6a7b";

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

  it("todos os parâmetros juntos: nomes do backend, ordem fixa e codificação de caracteres especiais", async () => {
    const { api, fetch } = setup(PAGE);
    await api.listInspections({
      limit: 10,
      offset: 20,
      sort: "inspectionDate",
      status: "COMPLETED",
      plate: "ABC1D23",
      plateMatch: "exact",
      clientName: "José & Filhos",
      inspectionTypeId: TYPE_ID,
      dateFrom: "2026-01-01",
      dateTo: "2026-12-31",
      q: "  50% + a_b/c?d=e#f  ",
    });
    const url = fetch.mock.calls[0]![0] as string;
    expect(url).toBe(
      "/api/v1/vistoria/inspections?limit=10&offset=20&sort=inspectionDate&status=COMPLETED&plate=ABC1D23&plateMatch=exact" +
        "&clientName=Jos%C3%A9+%26+Filhos&inspectionTypeId=" + TYPE_ID + "&dateFrom=2026-01-01&dateTo=2026-12-31&q=50%25+%2B+a_b%2Fc%3Fd%3De%23f",
    );
    // Decodificada, a query volta exatamente ao que o backend valida (q já aparado).
    const query = Object.fromEntries(new URL(url, "http://x").searchParams);
    expect(query).toEqual({
      limit: "10",
      offset: "20",
      sort: "inspectionDate",
      status: "COMPLETED",
      plate: "ABC1D23",
      plateMatch: "exact",
      clientName: "José & Filhos",
      inspectionTypeId: TYPE_ID,
      dateFrom: "2026-01-01",
      dateTo: "2026-12-31",
      q: "50% + a_b/c?d=e#f",
    });
    // E o schema real do backend aceita essa query (com a coerção numérica que o ajv faz nas rotas).
    expect(listInspectionsSchema.safeParse({ ...query, limit: 10, offset: 20 }).success).toBe(true);
  });

  it("acentos, espaços e emoji na pesquisa são codificados em UTF-8", async () => {
    const { api, fetch } = setup(PAGE);
    await api.listInspections({ q: "São Paulo 🚗" });
    expect(fetch.mock.calls[0]![0]).toBe("/api/v1/vistoria/inspections?q=S%C3%A3o+Paulo+%F0%9F%9A%97");
  });

  it("sem opções: nenhum parâmetro (o backend aplica os padrões)", async () => {
    const { api, fetch } = setup(PAGE);
    await api.listInspections();
    await api.listInspections({});
    expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/v1/vistoria/inspections", "/api/v1/vistoria/inspections"]);
  });

  it("opcionais ausentes, null ou vazios não são enviados (nem como undefined, null ou texto vazio)", async () => {
    const { api, fetch } = setup(PAGE);
    await api.listInspections({
      limit: undefined,
      offset: null,
      sort: undefined,
      status: null,
      plate: "",
      plateMatch: null,
      clientName: "   ",
      inspectionTypeId: "",
      dateFrom: "",
      dateTo: null,
      q: " \t ",
    } as never);
    const url = fetch.mock.calls[0]![0] as string;
    expect(url).toBe("/api/v1/vistoria/inspections");
    expect(url).not.toMatch(/undefined|null|=&|=$/);
  });

  it("só alguns filtros: os demais ficam fora da query", async () => {
    const { api, fetch } = setup(PAGE);
    await api.listInspections({ dateFrom: "2026-03-01", q: "ab", offset: 0 });
    expect(fetch.mock.calls[0]![0]).toBe("/api/v1/vistoria/inspections?offset=0&dateFrom=2026-03-01&q=ab");
  });

  it("paginação: limit e offset nos extremos aceitos", async () => {
    const { api, fetch } = setup(PAGE);
    await api.listInspections({ limit: 1, offset: 0 });
    await api.listInspections({ limit: INSPECTION_MAX_LIMIT, offset: INSPECTION_MAX_OFFSET, sort: "number" });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/v1/vistoria/inspections?limit=1&offset=0",
      `/api/v1/vistoria/inspections?limit=${INSPECTION_MAX_LIMIT}&offset=${INSPECTION_MAX_OFFSET}&sort=number`,
    ]);
  });

  it("período de um único dia e pesquisa nos limites de tamanho (contados em caracteres, após aparar) são aceitos", async () => {
    const { api, fetch } = setup(PAGE);
    await api.listInspections({ dateFrom: "2024-02-29", dateTo: "2024-02-29" });
    await api.listInspections({ q: "  🚗🚗  " });
    await api.listInspections({ q: "é".repeat(INSPECTION_SEARCH_LIMITS.max) });
    const urls = fetch.mock.calls.map(([url]) => url as string);
    expect(urls[0]).toBe("/api/v1/vistoria/inspections?dateFrom=2024-02-29&dateTo=2024-02-29");
    expect(urls[1]).toBe("/api/v1/vistoria/inspections?q=%F0%9F%9A%97%F0%9F%9A%97");
    expect(new URL(urls[2]!, "http://x").searchParams.get("q")).toBe("é".repeat(INSPECTION_SEARCH_LIMITS.max));
  });

  it("ordenações, comparação de placa, pesquisa e datas são as do backend", () => {
    expect(INSPECTION_LIST_SORTS).toEqual(BACKEND_LIST_SORTS);
    expect(INSPECTION_PLATE_MATCHES).toEqual(listInspectionsSchema.shape.plateMatch.unwrap().options);
    expect(INSPECTION_SEARCH_LIMITS).toEqual(BACKEND_SEARCH_LIMITS);
    expect(listInspectionsSchema.safeParse({ dateFrom: INSPECTION_DATE_LIMITS.min, dateTo: INSPECTION_DATE_LIMITS.max }).success).toBe(true);
    expect(listInspectionsSchema.safeParse({ dateFrom: "1989-12-31" }).success).toBe(false);
    expect(listInspectionsSchema.safeParse({ dateTo: "2101-01-01" }).success).toBe(false);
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
    { sort: "updatedAt" },
    { sort: "CREATEDAT" },
    { plateMatch: "contains" },
    { inspectionTypeId: "123" },
    { dateFrom: "2026-02-30" },
    { dateFrom: "01/02/2026" },
    { dateTo: "2026-1-5" },
    { dateFrom: "1989-12-31" },
    { dateTo: "2101-01-01" },
    { dateFrom: "2026-05-02", dateTo: "2026-05-01" },
    { q: "a" },
    { q: "  a  " },
    { q: "a".repeat(101) },
    { q: "ab\u0000c" },
    { q: "ab\u007fc" },
    { limit: Number.NaN },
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
