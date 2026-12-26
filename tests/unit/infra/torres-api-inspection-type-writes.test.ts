import { describe, expect, it, vi } from "vitest";
import {
  INSPECTION_TYPE_NAME_MAX as SERVER_NAME_MAX,
  INSPECTION_TYPE_PRICE_PATTERN as SERVER_PRICE_PATTERN,
} from "../../../server/src/modules/vistoria/inspection-types/inspection-type-input.ts";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import {
  createTorresVistoriaApi,
  INSPECTION_TYPE_NAME_MAX,
  INSPECTION_TYPE_NAME_TAKEN,
  INSPECTION_TYPE_PRICE_PATTERN,
} from "@/infra/torres-api/vistoria-api";

/** P1.7.5 — cliente do cadastro e da edição do catálogo (contrato do backend), com `fetch` simulado. */

const TYPE_ID = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const SESSION_ID = "44444444-4444-4444-8444-444444444444";
const TYPE = { id: TYPE_ID, name: "Vistoria Cautelar", price: "350.00", sortOrder: 0 };

const session = () => ({ id: SESSION_ID, isCurrent: () => true });

function setup(responder: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn<FetchLike>(async (url, init) => {
    calls.push({ url, init });
    return responder(url, init);
  });
  const client = createTorresApiClient({ baseUrl: "", fetch, session });
  return { api: createTorresVistoriaApi(client), calls, fetch };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const bodyOf = (init: RequestInit) => JSON.parse(String(init.body)) as unknown;

async function rejection(promise: Promise<unknown>): Promise<TorresApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TorresApiError);
    return error as TorresApiError;
  }
  throw new Error("deveria ter lançado");
}

describe("regras do cliente = regras do backend", () => {
  it("mesmo limite do nome e mesmo padrão do preço do servidor", () => {
    expect(INSPECTION_TYPE_NAME_MAX).toBe(SERVER_NAME_MAX);
    expect(INSPECTION_TYPE_PRICE_PATTERN.source).toBe(SERVER_PRICE_PATTERN.source);
    expect(INSPECTION_TYPE_PRICE_PATTERN.flags).toBe(SERVER_PRICE_PATTERN.flags);
  });
});

describe("createInspectionType", () => {
  it("POST /api/v1/vistoria/inspection-types com só nome (aparado) e preço; sessão declarada; sem empresa", async () => {
    const { api, calls } = setup(() => json(201, TYPE));
    expect(await api.createInspectionType({ name: "  Vistoria Cautelar ", price: "350.00" })).toEqual(TYPE);
    expect(calls).toHaveLength(1);
    const [{ url, init }] = calls;
    expect(url).toBe("/api/v1/vistoria/inspection-types");
    expect(init.method).toBe("POST");
    expect(bodyOf(init)).toEqual({ name: "Vistoria Cautelar", price: "350.00" });
    expect(new Headers(init.headers).get("x-torres-session")).toBe(SESSION_ID);
    expect(String(init.body)).not.toMatch(/tenant|isActive|sortOrder/i);
  });

  it("campos extras do chamador nunca saem", async () => {
    const { api, calls } = setup(() => json(201, TYPE));
    await api.createInspectionType({ name: "Vistoria Cautelar", price: "350.00", tenantId: "x", isActive: false } as never);
    expect(bodyOf(calls[0]!.init)).toEqual({ name: "Vistoria Cautelar", price: "350.00" });
  });

  it.each([
    ["nome vazio", { name: "  ", price: "1.00" }],
    ["nome longo", { name: "x".repeat(121), price: "1.00" }],
    ["nome com quebra de linha", { name: "a\nb", price: "1.00" }],
    ["sem preço", { name: "A" }],
    ["preço com vírgula", { name: "A", price: "1,00" }],
    ["preço numérico", { name: "A", price: 1 }],
    ["preço negativo", { name: "A", price: "-1.00" }],
  ])("entrada inválida (%s) → RangeError sem requisição", async (_label, input) => {
    const { api, fetch } = setup(() => json(201, TYPE));
    await expect(api.createInspectionType(input as never)).rejects.toBeInstanceOf(RangeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("409 de nome repetido: TorresApiError com o código do backend (não é sessão trocada)", async () => {
    const { api } = setup(() => json(409, { error: { code: INSPECTION_TYPE_NAME_TAKEN, message: "Já existe.", requestId: "r1" } }));
    const error = await rejection(api.createInspectionType({ name: "A", price: "1.00" }));
    expect(error.code).toBe(INSPECTION_TYPE_NAME_TAKEN);
    expect(error.kind).not.toBe("session_changed");
  });

  it("403 → forbidden; resposta fora do contrato → invalid_response", async () => {
    const forbidden = setup(() => json(403, { error: { code: "FORBIDDEN", message: "Acesso negado.", requestId: "r2" } }));
    expect((await rejection(forbidden.api.createInspectionType({ name: "A", price: "1.00" }))).kind).toBe("forbidden");
    for (const body of [{ ...TYPE, price: 350 }, { ...TYPE, name: "" }, { ...TYPE, id: "1" }]) {
      const invalid = setup(() => json(201, body));
      const error = await rejection(invalid.api.createInspectionType({ name: "A", price: "1.00" }));
      expect(error.kind, JSON.stringify(body)).toBe("invalid_response");
    }
  });
});

describe("updateInspectionType", () => {
  it("PATCH /api/v1/vistoria/inspection-types/:id só com os campos presentes", async () => {
    const { api, calls } = setup(() => json(200, { ...TYPE, price: "410.00" }));
    expect(await api.updateInspectionType(TYPE_ID, { price: "410.00" })).toEqual({ ...TYPE, price: "410.00" });
    expect(calls[0]!.url).toBe(`/api/v1/vistoria/inspection-types/${TYPE_ID}`);
    expect(calls[0]!.init.method).toBe("PATCH");
    expect(bodyOf(calls[0]!.init)).toEqual({ price: "410.00" });
  });

  it("nenhum campo, id inválido ou entrada inválida → sem requisição", async () => {
    const { api, fetch } = setup(() => json(200, TYPE));
    await expect(api.updateInspectionType(TYPE_ID, {})).rejects.toBeInstanceOf(RangeError);
    await expect(api.updateInspectionType(TYPE_ID, { name: "" })).rejects.toBeInstanceOf(RangeError);
    expect((await rejection(api.updateInspectionType("../inspections", { name: "A" }))).kind).toBe("not_found");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("tipo diferente do pedido na resposta → invalid_response; 404 → not_found", async () => {
    const other = setup(() => json(200, { ...TYPE, id: "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c" }));
    expect((await rejection(other.api.updateInspectionType(TYPE_ID, { name: "A" }))).kind).toBe("invalid_response");
    const missing = setup(() => json(404, { error: { code: "INSPECTION_TYPE_NOT_FOUND", message: "Não encontrado.", requestId: "r3" } }));
    const error = await rejection(missing.api.updateInspectionType(TYPE_ID, { name: "A" }));
    expect(error).toMatchObject({ kind: "not_found", code: "INSPECTION_TYPE_NOT_FOUND" });
  });
});
