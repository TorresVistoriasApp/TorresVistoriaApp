import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresVistoriaApi, torresInspectionTypePageSchema } from "@/infra/torres-api/vistoria-api";

/** P1.4.4.2 — cliente do catálogo de tipos de vistoria (contrato do backend), com `fetch` simulado. */

const TYPE_1 = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const TYPE_2 = "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c";
const PAGE = {
  items: [
    { id: TYPE_1, name: "Vistoria Cautelar", price: "350.00", sortOrder: 1 },
    { id: TYPE_2, name: "Vistoria Leilão", price: "280.50", sortOrder: 2 },
  ],
  page: { limit: 20, offset: 0, total: 2 },
};

const session = () => ({ id: "44444444-4444-4444-8444-444444444444", isCurrent: () => true });

function setup(responder: (url: string, init: RequestInit) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn<FetchLike>(async (url, init) => {
    calls.push({ url, init });
    return responder(url, init);
  });
  const client = createTorresApiClient({ baseUrl: "", fetch, session });
  return { api: createTorresVistoriaApi(client), client, calls, fetch };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function rejection(promise: Promise<unknown>): Promise<TorresApiError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(TorresApiError);
    return error as TorresApiError;
  }
  throw new Error("deveria ter lançado");
}

describe("listInspectionTypes", () => {
  it("GET /api/v1/vistoria/inspection-types com paginação na query, cookie, sem empresa e sem corpo", async () => {
    const { api, calls } = setup(() => json(200, PAGE));
    const signal = new AbortController().signal;
    expect(await api.listInspectionTypes({ limit: 20, offset: 40, sort: "name", signal })).toEqual(PAGE);
    expect(calls).toHaveLength(1);
    const [{ url, init }] = calls;
    expect(url).toBe("/api/v1/vistoria/inspection-types?limit=20&offset=40&sort=name");
    expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store", redirect: "error" });
    expect(init.body).toBeUndefined();
    expect(init.signal).toBe(signal);
    expect(url).not.toMatch(/tenant/i);
  });

  it("sem opções: nenhum parâmetro (o backend aplica os padrões)", async () => {
    const { api, calls } = setup(() => json(200, { items: [], page: { limit: 50, offset: 0, total: 0 } }));
    expect(await api.listInspectionTypes()).toEqual({ items: [], page: { limit: 50, offset: 0, total: 0 } });
    expect(calls[0]!.url).toBe("/api/v1/vistoria/inspection-types");
  });

  it.each([{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { offset: -1 }, { offset: 10_001 }, { sort: "price" }])(
    "opção fora do contrato (%j) → RangeError sem requisição",
    async (options) => {
      const { api, fetch } = setup(() => json(200, PAGE));
      await expect(api.listInspectionTypes(options as never)).rejects.toBeInstanceOf(RangeError);
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["preço sem 2 casas", { ...PAGE, items: [{ ...PAGE.items[0], price: "350" }] }],
    ["preço numérico", { ...PAGE, items: [{ ...PAGE.items[0], price: 350 }] }],
    ["id inválido", { ...PAGE, items: [{ ...PAGE.items[0], id: "1" }] }],
    ["tipo repetido", { ...PAGE, items: [PAGE.items[0], PAGE.items[0]] }],
    ["página maior que o limite", { ...PAGE, page: { limit: 1, offset: 0, total: 2 } }],
    ["sem page", { items: PAGE.items }],
    ["ordem negativa", { ...PAGE, items: [{ ...PAGE.items[0], sortOrder: -1 }] }],
  ])("resposta fora do contrato (%s) → invalid_response", async (_label, body) => {
    const { api } = setup(() => json(200, body));
    expect((await rejection(api.listInspectionTypes())).kind).toBe("invalid_response");
  });

  it("campos extras são descartados pelo contrato (ex.: tenantId nunca chega à tela)", () => {
    const parsed = torresInspectionTypePageSchema.parse({ ...PAGE, items: [{ ...PAGE.items[0], tenantId: "x" }] });
    expect(Object.keys(parsed.items[0]!)).toEqual(["id", "name", "price", "sortOrder"]);
  });

  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [400, "validation"],
    [503, "unavailable"],
  ] as const)("HTTP %i → %s", async (status, kind) => {
    const { api } = setup(() => json(status, { error: { code: "X", message: "Mensagem.", requestId: "r1" } }));
    expect((await rejection(api.listInspectionTypes())).kind).toBe(kind);
  });

  it("falha de rede → network (nunca sucesso)", async () => {
    const fetch = vi.fn<FetchLike>(async () => {
      throw new TypeError("Failed to fetch");
    });
    const api = createTorresVistoriaApi(createTorresApiClient({ baseUrl: "", fetch, session }));
    expect((await rejection(api.listInspectionTypes())).kind).toBe("network");
  });
});

describe("cliente HTTP: opção query", () => {
  it("codifica nomes e valores; omite undefined; o caminho continua sem '?'", async () => {
    const { client, calls } = setup(() => json(200, {}));
    await client.request("GET", "/vistoria/inspection-types", { parse: (body) => body, query: { a: "x y&z", n: 3, vazio: undefined } });
    expect(calls[0]!.url).toBe("/api/v1/vistoria/inspection-types?a=x+y%26z&n=3");
    expect(() => client.url("/vistoria/inspection-types?limit=1")).toThrow(TypeError);
  });

  it.each(["tenantId", "tenant_id", "activeTenantId", "TENANTID", "x_tenant_id"])("nome que identifica empresa (%s) → TypeError, sem requisição", async (name) => {
    const { client, fetch } = setup(() => json(200, {}));
    await expect(client.request("GET", "/vistoria/inspection-types", { parse: (body) => body, query: { [name]: "x" } })).rejects.toThrow(
      /empresa nunca é parâmetro/,
    );
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each(["1limit", "lim-it", "a b", "", "x".repeat(41)])("nome inválido (%j) ou número não finito → TypeError", async (name) => {
    const { client, fetch } = setup(() => json(200, {}));
    await expect(client.request("GET", "/vistoria/x", { parse: (body) => body, query: { [name]: "1" } })).rejects.toThrow(TypeError);
    await expect(client.request("GET", "/vistoria/x", { parse: (body) => body, query: { limit: Number.NaN } })).rejects.toThrow(TypeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("o cliente do catálogo não importa Supabase", () => {
    const source = readFileSync(path.resolve(__dirname, "../../../src/infra/torres-api/vistoria-api.ts"), "utf8");
    expect(source).not.toMatch(/supabase/i);
  });
});
