import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createTorresDashboardApi } from "@/infra/torres-api/dashboard-api";
import { TorresApiError } from "@/infra/torres-api/errors";
import { createTorresApiClient, type FetchLike } from "@/infra/torres-api/http-client";

/** P1.7.2 — cliente dos indicadores do Dashboard (contrato homologado na P1.7.1), com `fetch` simulado. */

const SUMMARY = { scope: "TENANT", inspections: { total: 6, draft: 3, completed: 2, archived: 1 } };
const months = (year: number, counts: Record<number, number> = {}) =>
  Array.from({ length: 12 }, (_, i) => ({ month: `${year}-${String(i + 1).padStart(2, "0")}`, inspections: counts[i + 1] ?? 0 }));
const MONTHLY = { scope: "OWN", year: 2026, months: months(2026, { 1: 2, 12: 1 }) };
const BRANDS = { scope: "TENANT", items: [{ brand: "Fiat", count: 3 }, { brand: "Volkswagen", count: 2 }], others: 0, unknown: 1, total: 6 };

const session = () => ({ id: "44444444-4444-4444-8444-444444444444", isCurrent: () => true });

function setup(responder: (url: string) => Response) {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = vi.fn<FetchLike>(async (url, init) => {
    calls.push({ url, init });
    return responder(url);
  });
  return { api: createTorresDashboardApi(createTorresApiClient({ baseUrl: "", fetch, session })), calls, fetch };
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

describe("pedidos: caminhos, cookie, sem identidade", () => {
  it("summary e brands: GET sem query; monthly: só ?year", async () => {
    const { api, calls } = setup((url) => json(200, url.includes("summary") ? SUMMARY : url.includes("brands") ? BRANDS : MONTHLY));
    const signal = new AbortController().signal;
    expect(await api.getSummary({ signal })).toEqual(SUMMARY);
    expect(await api.getMonthly(2026, { signal })).toEqual(MONTHLY);
    expect(await api.getBrands({ signal })).toEqual(BRANDS);
    expect(calls.map((call) => call.url)).toEqual([
      "/api/v1/vistoria/dashboard/summary",
      "/api/v1/vistoria/dashboard/monthly?year=2026",
      "/api/v1/vistoria/dashboard/brands",
    ]);
    for (const { url, init } of calls) {
      expect(init).toMatchObject({ method: "GET", credentials: "include", cache: "no-store", redirect: "error" });
      expect(init.body).toBeUndefined();
      expect(init.signal).toBe(signal);
      expect(url).not.toMatch(/tenant|account|responsible|scope/i);
    }
  });

  it.each([1999, 2101, 2026.5, Number.NaN])("ano fora da faixa (%s) → RangeError sem requisição", async (year) => {
    const { api, fetch } = setup(() => json(200, MONTHLY));
    await expect(api.getMonthly(year)).rejects.toBeInstanceOf(RangeError);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("anos-limite aceitos (2000 e 2100)", async () => {
    for (const year of [2000, 2100]) {
      const { api, calls } = setup(() => json(200, { scope: "TENANT", year, months: months(year) }));
      expect((await api.getMonthly(year)).year).toBe(year);
      expect(calls[0]!.url).toBe(`/api/v1/vistoria/dashboard/monthly?year=${year}`);
    }
  });
});

describe("respostas fora do contrato → invalid_response (nunca um indicador inventado)", () => {
  it.each([
    ["totais que não somam", "summary", { ...SUMMARY, inspections: { total: 9, draft: 3, completed: 2, archived: 1 } }],
    ["escopo desconhecido", "summary", { ...SUMMARY, scope: "ALL" }],
    ["contagem negativa", "summary", { ...SUMMARY, inspections: { total: -1, draft: -1, completed: 0, archived: 0 } }],
    ["11 meses", "monthly", { ...MONTHLY, months: MONTHLY.months.slice(1) }],
    ["meses fora de ordem", "monthly", { ...MONTHLY, months: [...MONTHLY.months].reverse() }],
    ["meses de outro ano", "monthly", { ...MONTHLY, months: months(2025) }],
    ["ano diferente do pedido", "monthly", { scope: "OWN", year: 2025, months: months(2025) }],
    ["marcas que não somam o total", "brands", { ...BRANDS, total: 99 }],
    ["mais de 10 marcas", "brands", { ...BRANDS, items: Array.from({ length: 11 }, (_, i) => ({ brand: `M${i}`, count: 1 })), unknown: 0, total: 11 }],
    ["marca vazia", "brands", { ...BRANDS, items: [{ brand: "", count: 5 }], unknown: 1, total: 6 }],
  ])("%s", async (_label, endpoint, body) => {
    const { api } = setup(() => json(200, body));
    const call = endpoint === "summary" ? api.getSummary() : endpoint === "brands" ? api.getBrands() : api.getMonthly(2026);
    expect((await rejection(call)).kind).toBe("invalid_response");
  });

  it("campos extras do servidor são descartados", async () => {
    const { api } = setup(() => json(200, { ...SUMMARY, tenantId: "x", responsibleAccountId: "y" }));
    expect(await api.getSummary()).toEqual(SUMMARY);
  });
});

describe("erros do backend", () => {
  it.each([
    [401, "unauthorized"],
    [403, "forbidden"],
    [400, "validation"],
    [429, "rate_limited"],
    [503, "unavailable"],
  ] as const)("%i → %s", async (status, kind) => {
    const { api } = setup(() => json(status, { error: { code: "X", message: "m", requestId: "r" } }));
    expect((await rejection(api.getSummary())).kind).toBe(kind);
  });
});

describe("arquitetura", () => {
  it("sem Supabase e sem identidade nos pedidos", () => {
    const source = readFileSync(path.resolve(__dirname, "../../../src/infra/torres-api/dashboard-api.ts"), "utf8");
    expect(source).not.toMatch(/supabase/i);
    expect(source).not.toMatch(/query:\s*\{[^}]*(tenant|account|responsible)/i);
  });
});
