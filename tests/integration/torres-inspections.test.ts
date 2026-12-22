// @vitest-environment node
import { QueryObserver } from "@tanstack/react-query";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../helpers/fake-browser-storage";
import { createInspectionsServer } from "../helpers/torres-inspections-server";

/**
 * P1.6.2 e P1.6.3 — listagem e detalhe de vistorias no modo Torres, com o servidor REAL sobre dados em memória e o
 * cliente HTTP, o controlador, a identidade e o React Query REAIS. Uma "aba" por teste.
 */

const ORIGIN = "http://localhost:3000";
const PATH = "/api/v1/vistoria/inspections";
const cleanups: Array<() => unknown> = [];

// Cada teste carrega o servidor e o frontend do zero: com a máquina ocupada, o primeiro passa dos 5 s padrão.
vi.setConfig({ testTimeout: 20_000 });

beforeEach(() => {
  vi.stubGlobal("indexedDB", fakeIndexedDb());
  vi.stubGlobal("localStorage", fakeLocalStorage(new Map()));
  vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

/** Navegador: cookies e rede. `hold` segura as respostas da listagem, já processadas pelo servidor. */
function browser(app: FastifyInstance) {
  const jar = new Map<string, string>();
  const requests: string[] = [];
  let held: Promise<void> | null = null;
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const response = await app.inject({
      method: init.method as "GET",
      url,
      headers: {
        ...(init.headers as Record<string, string>),
        ...(init.method === "GET" ? {} : { origin: ORIGIN }),
        ...(jar.size ? { cookie: [...jar].map(([name, value]) => `${name}=${value}`).join("; ") } : {}),
      },
      ...(init.body ? { payload: init.body as string } : {}),
    });
    for (const cookie of [response.headers["set-cookie"] ?? []].flat()) {
      const [pair = "", ...attributes] = String(cookie).split("; ");
      const [name = "", value = ""] = pair.split("=");
      if (attributes.includes("Max-Age=0")) jar.delete(name);
      else jar.set(name, value);
    }
    if (url.startsWith(PATH)) {
      requests.push(url);
      if (held) await held;
    }
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
  });
  return {
    requests,
    hold() {
      let release!: () => void;
      held = new Promise((resolve) => (release = resolve));
      return () => {
        held = null;
        release();
      };
    },
  };
}

async function setup() {
  const server = await createInspectionsServer(ORIGIN);
  cleanups.push(() => server.app.close());
  const net = browser(server.app);
  vi.resetModules();
  const [{ createTorresAuthRuntime }, { createTorresAuthBindings }, api, list, detail, { torresErrorKind }] = await Promise.all([
    import("@/app/torres/torres-auth-runtime"),
    import("@/app/torres/torres-auth-session"),
    import("@/infra/torres-api"),
    import("@/app/torres/torres-inspections"),
    import("@/app/torres/torres-inspection-detail"),
    import("@/core/auth/torres"),
  ]);
  const runtime = createTorresAuthRuntime();
  cleanups.push(() => runtime.dispose());
  const { actions } = createTorresAuthBindings(runtime, api.createTorresAuthApi());
  const vistoria = api.createTorresVistoriaApi();
  /** O que `TorresApp` faz a cada sessão publicada. */
  const identify = async () => {
    const state = runtime.controller.getState();
    if (state.status === "authenticated") await actions.getIdentity(state.session);
  };
  const options = (filters = {}, offset = 0) => list.inspectionsQueryOptions(vistoria, filters, offset);
  return {
    server,
    net,
    runtime,
    actions,
    identify,
    options,
    /** Cliente da API direto, sem a tela (P1.6.6.2). */
    vistoria,
    errorKind: torresErrorKind,
    login: async (email: string) => {
      await actions.login({ email, password: "x" });
      await identify();
    },
    /** Consulta como a tela faz. */
    page: (filters = {}, offset = 0) => runtime.queryClient.fetchQuery(options(filters, offset)),
    detailOptions: (id: string) => detail.inspectionQueryOptions(vistoria, id),
    /** Detalhe como a tela busca: a vistoria ou o tipo do erro. */
    detail: (id: string) => runtime.queryClient.fetchQuery(detail.inspectionQueryOptions(vistoria, id)).catch(torresErrorKind),
    /** Tudo o que há de vistorias na memória da aba. */
    cached: () => JSON.stringify(runtime.queryClient.getQueriesData({ queryKey: list.TORRES_INSPECTIONS_QUERY_KEY })),
  };
}

describe("dados e escopo", () => {
  it("mostra as vistorias do servidor, da mais nova para a mais antiga; INSPECTOR só as dele", async () => {
    const tab = await setup();
    const admin = tab.server.person("admin@x.test", { X: "SUPER_ADMIN" });
    const inspector = tab.server.person("vistoriador@x.test", { X: "INSPECTOR" });
    tab.server.add("X", admin, { client_name: "Ana" });
    const own = tab.server.add("X", inspector, { client_name: "Bruno", plate: "ABC1D23", brand: "Fiat", model: "Argo", inspection_date: "2026-12-20" });
    tab.server.add("Y", admin, { client_name: "De outra empresa" });

    await tab.login("admin@x.test");
    const all = await tab.page();
    expect(all.items.map((item) => item.clientName)).toEqual(["Bruno", "Ana"]);
    expect(all.page).toEqual({ limit: 25, offset: 0, total: 2 });

    await tab.actions.logout();
    await tab.login("vistoriador@x.test");
    const mine = await tab.page();
    expect(mine.items).toEqual([expect.objectContaining({ id: own.id, plate: "ABC1D23", inspectionDate: "2026-12-20", situation: null })]);
  });

  it("paginação e filtros aceitos pelo servidor; nenhum pedido identifica a empresa", async () => {
    const tab = await setup();
    const id = tab.server.person("a@x.test", { X: "SUPER_ADMIN" });
    for (let i = 1; i <= 30; i += 1) tab.server.add("X", id, { client_name: i % 2 ? "Maria" : "João", plate: `ABC${1000 + i}` });
    tab.server.add("X", id, { client_name: "Maria", status: "ARCHIVED", plate: "XYZ0001" });
    await tab.login("a@x.test");

    expect((await tab.page()).items).toHaveLength(25);
    const second = await tab.page({}, 25);
    expect(second.items.map((item) => item.number)).toEqual([5, 4, 3, 2, 1]);
    expect(second.page).toEqual({ limit: 25, offset: 25, total: 30 });
    expect((await tab.page({ status: "ARCHIVED" })).items.map((item) => item.plate)).toEqual(["XYZ0001"]);
    expect((await tab.page({ status: "COMPLETED" })).page.total).toBe(0);
    expect((await tab.page({ plate: "ABC103" })).items.map((item) => item.plate)).toEqual(["ABC1030"]);
    expect((await tab.page({ clientName: "mari", status: "DRAFT" })).page.total).toBe(15);
    expect(tab.net.requests).toHaveLength(6);
    for (const url of tab.net.requests) {
      expect(url).not.toMatch(/tenant|account|responsible/i);
      expect(url).not.toContain(tab.server.tenants.X);
    }
  });
});

describe("período, pesquisa geral e ordenação pelo cliente (P1.6.6.2)", () => {
  /** Quatro vistorias da empresa X (datas fora de ordem, uma sem data) e uma da Y que nunca aparece. */
  async function seeded() {
    const tab = await setup();
    const admin = tab.server.person("a@x.test", { X: "SUPER_ADMIN", Y: "SUPER_ADMIN" });
    const type = tab.server.activeType("X");
    const rows = [
      tab.server.add("X", admin, { client_name: "Ana Souza", plate: "ABC1D23", chassis: "9BWZZZ377VT004251", brand: "Fiat", model: "Argo", inspection_date: "2026-02-15", inspection_type_id: type }),
      tab.server.add("X", admin, { client_name: "Bruno", plate: "ABC1D24", brand: "Volkswagen", model: "Gol", inspection_date: "2026-01-10" }),
      tab.server.add("X", admin, { client_name: "Carla & Cia 50%", plate: "XYZ9K87", brand: "Fiat", model: "Mobi", inspection_date: "2026-03-20", inspection_type_id: type }),
      tab.server.add("X", admin, { client_name: "Diego" }),
    ];
    tab.server.add("Y", admin, { client_name: "Ana Souza", brand: "Fiat", inspection_date: "2026-02-15" });
    await tab.login("a@x.test");
    const numbers = async (options: Parameters<typeof tab.vistoria.listInspections>[0]) =>
      (await tab.vistoria.listInspections(options)).items.map((item) => item.number);
    return { tab, type, rows, numbers };
  }

  it("período inclusivo sobre a data da vistoria; sem data fica fora de qualquer período", async () => {
    const { tab, numbers } = await seeded();
    expect(await numbers({ dateFrom: "2026-02-01", dateTo: "2026-03-20" })).toEqual([3, 1]);
    expect(await numbers({ dateFrom: "2026-02-15", dateTo: "2026-02-15" })).toEqual([1]);
    expect(await numbers({ dateFrom: "2026-02-16" })).toEqual([3]);
    expect(await numbers({ dateTo: "2026-01-10" })).toEqual([2]);
    expect(tab.net.requests).toEqual([
      `${PATH}?dateFrom=2026-02-01&dateTo=2026-03-20`,
      `${PATH}?dateFrom=2026-02-15&dateTo=2026-02-15`,
      `${PATH}?dateFrom=2026-02-16`,
      `${PATH}?dateTo=2026-01-10`,
    ]);
  });

  it("pesquisa geral: cliente, marca, modelo, placa e chassi com separadores, número e caracteres especiais; só da empresa ativa", async () => {
    const { tab, numbers } = await seeded();
    expect(await numbers({ q: "fiat" })).toEqual([3, 1]);
    expect(await numbers({ q: "  ana  " })).toEqual([1]);
    expect(await numbers({ q: "gol" })).toEqual([2]);
    expect(await numbers({ q: "abc-1d2" })).toEqual([2, 1]);
    expect(await numbers({ q: "9bw.zzz" })).toEqual([1]);
    expect(await numbers({ q: "50%" })).toEqual([3]);
    expect(await numbers({ q: "& Cia" })).toEqual([3]);
    expect(await numbers({ q: "zz" })).toEqual([1]);
    expect(await numbers({ q: "nada disso" })).toEqual([]);
    expect(tab.net.requests).toEqual([
      `${PATH}?q=fiat`,
      `${PATH}?q=ana`,
      `${PATH}?q=gol`,
      `${PATH}?q=abc-1d2`,
      `${PATH}?q=9bw.zzz`,
      `${PATH}?q=50%25`,
      `${PATH}?q=%26+Cia`,
      `${PATH}?q=zz`,
      `${PATH}?q=nada+disso`,
    ]);
  });

  it("ordenações, placa exata ou pelo começo e tipo da vistoria", async () => {
    const { tab, type, numbers } = await seeded();
    expect(await numbers({})).toEqual([4, 3, 2, 1]);
    expect(await numbers({ sort: "createdAt" })).toEqual([4, 3, 2, 1]);
    expect(await numbers({ sort: "number" })).toEqual([4, 3, 2, 1]);
    expect(await numbers({ sort: "inspectionDate" })).toEqual([3, 1, 2, 4]);
    expect(await numbers({ plate: "ABC1D2" })).toEqual([2, 1]);
    expect(await numbers({ plate: "ABC1D2", plateMatch: "prefix" })).toEqual([2, 1]);
    expect(await numbers({ plate: "ABC1D2", plateMatch: "exact" })).toEqual([]);
    expect(await numbers({ plate: "ABC1D23", plateMatch: "exact" })).toEqual([1]);
    expect(await numbers({ inspectionTypeId: type })).toEqual([3, 1]);
    expect(tab.net.requests.slice(-3)).toEqual([
      `${PATH}?plate=ABC1D2&plateMatch=exact`,
      `${PATH}?plate=ABC1D23&plateMatch=exact`,
      `${PATH}?inspectionTypeId=${type}`,
    ]);
  });

  it("vários filtros juntos com paginação: a página e o total seguem o contrato", async () => {
    const { tab, type, rows } = await seeded();
    const first = await tab.vistoria.listInspections({ q: "fiat", inspectionTypeId: type, dateFrom: "2026-01-01", dateTo: "2026-12-31", sort: "inspectionDate", limit: 1 });
    expect(first.items.map((item) => item.id)).toEqual([rows[2]!.id]);
    expect(first.page).toEqual({ limit: 1, offset: 0, total: 2 });
    const second = await tab.vistoria.listInspections({ q: "fiat", inspectionTypeId: type, dateFrom: "2026-01-01", dateTo: "2026-12-31", sort: "inspectionDate", limit: 1, offset: 1 });
    expect(second.items).toEqual([
      expect.objectContaining({ id: rows[0]!.id, number: 1, plate: "ABC1D23", brand: "Fiat", model: "Argo", inspectionDate: "2026-02-15", inspectionTypeId: type }),
    ]);
    expect(second.page).toEqual({ limit: 1, offset: 1, total: 2 });
    expect(Object.keys(second.items[0]!)).not.toContain("tenantId");
    const past = await tab.vistoria.listInspections({ q: "fiat", limit: 1, offset: 5 });
    expect(past).toEqual({ items: [], page: { limit: 1, offset: 5, total: 2 } });
    expect(tab.net.requests[1]).toBe(`${PATH}?limit=1&offset=1&sort=inspectionDate&inspectionTypeId=${type}&dateFrom=2026-01-01&dateTo=2026-12-31&q=fiat`);
    for (const url of tab.net.requests) {
      expect(url).not.toMatch(/tenant|account|responsible/i);
      expect(url).not.toContain(tab.server.tenants.X);
    }
  });

  it("opcionais vazios não saem; fora do contrato não chega ao servidor", async () => {
    const { tab, numbers } = await seeded();
    expect(await numbers({ q: "   ", plate: "", dateFrom: "", inspectionTypeId: "" })).toEqual([4, 3, 2, 1]);
    expect(tab.net.requests).toEqual([PATH]);
    await expect(tab.vistoria.listInspections({ dateFrom: "2026-03-02", dateTo: "2026-03-01" })).rejects.toBeInstanceOf(RangeError);
    await expect(tab.vistoria.listInspections({ q: "a" })).rejects.toBeInstanceOf(RangeError);
    expect(tab.net.requests).toHaveLength(1);
  });
});

describe("estados da consulta", () => {
  it("carregando → erro sem repetir sozinho → nova tentativa traz os dados", async () => {
    const tab = await setup();
    const id = tab.server.person("a@x.test", { X: "SUPER_ADMIN" });
    tab.server.add("X", id, { client_name: "Ana" });
    await tab.login("a@x.test");
    tab.server.state.failing = true;

    const observer = new QueryObserver(tab.runtime.queryClient, tab.options());
    cleanups.push(observer.subscribe(() => undefined));
    expect(observer.getCurrentResult()).toMatchObject({ status: "pending", fetchStatus: "fetching" });
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("error"));
    expect(tab.errorKind(observer.getCurrentResult().error)).toBe("server");
    expect(tab.net.requests).toHaveLength(1);

    tab.server.state.failing = false;
    await observer.refetch();
    expect(observer.getCurrentResult()).toMatchObject({ status: "success", error: null });
    expect(observer.getCurrentResult().data?.items[0]?.clientName).toBe("Ana");
  });

  it("sem vistorias: página vazia, não erro", async () => {
    const tab = await setup();
    tab.server.person("a@x.test", { X: "INSPECTOR" });
    await tab.login("a@x.test");
    expect(await tab.page()).toEqual({ items: [], page: { limit: 25, offset: 0, total: 0 } });
  });
});

describe("troca de empresa, de conta e saída", () => {
  it("troca de empresa: a memória é esvaziada e a nova mostra só o que é dela", async () => {
    const tab = await setup();
    const id = tab.server.person("a@x.test", { X: "SUPER_ADMIN", Y: "SUPER_ADMIN" });
    tab.server.add("X", id, { client_name: "Cliente da X" });
    tab.server.add("Y", id, { client_name: "Cliente da Y" });
    await tab.login("a@x.test");
    await tab.page();
    expect(tab.cached()).toContain("Cliente da X");

    await tab.actions.switchTenant(tab.server.tenants.Y);
    expect(tab.cached()).toBe("[]");
    await tab.identify();
    expect((await tab.page()).items.map((item) => item.clientName)).toEqual(["Cliente da Y"]);
    expect(tab.cached()).not.toContain("Cliente da X");
  });

  it("resposta da empresa anterior que chega depois da troca é descartada", async () => {
    const tab = await setup();
    const id = tab.server.person("a@x.test", { X: "SUPER_ADMIN", Y: "SUPER_ADMIN" });
    tab.server.add("X", id, { client_name: "Cliente da X" });
    tab.server.add("Y", id, { client_name: "Cliente da Y" });
    await tab.login("a@x.test");
    const release = tab.net.hold();
    // Pelo cache (como a tela) e direto no cliente, sem o cancelamento do React Query.
    const viaCache = tab.page().then(
      () => "dados",
      () => "descartada",
    );
    const direct = tab
      .options()
      .queryFn({ signal: new AbortController().signal })
      .then(() => "dados", tab.errorKind);
    await vi.waitFor(() => expect(tab.net.requests).toHaveLength(2));

    await tab.actions.switchTenant(tab.server.tenants.Y);
    await tab.identify();
    release();
    expect(await viaCache).toBe("descartada");
    expect(await direct).toBe("session_changed");
    expect(tab.cached()).not.toContain("Cliente da X");
    expect((await tab.page()).items.map((item) => item.clientName)).toEqual(["Cliente da Y"]);
  });

  it("saída e entrada de outra conta da mesma empresa: nada da anterior fica na memória", async () => {
    const tab = await setup();
    const a = tab.server.person("a@x.test", { X: "INSPECTOR" });
    const b = tab.server.person("b@x.test", { X: "INSPECTOR" });
    tab.server.add("X", a, { client_name: "Cliente de A" });
    tab.server.add("X", b, { client_name: "Cliente de B" });
    await tab.login("a@x.test");
    expect((await tab.page()).items.map((item) => item.clientName)).toEqual(["Cliente de A"]);

    await tab.actions.logout();
    expect(tab.cached()).toBe("[]");
    // Sem sessão, o pedido nem sai.
    const sent = tab.net.requests.length;
    expect(await tab.page().then(() => "dados", tab.errorKind)).toBe("session_changed");
    expect(tab.net.requests).toHaveLength(sent);

    await tab.login("b@x.test");
    expect((await tab.page()).items.map((item) => item.clientName)).toEqual(["Cliente de B"]);
    expect(tab.cached()).not.toContain("Cliente de A");
  });
});

describe("detalhe", () => {
  it("vistoria da lista: os dados completos do servidor", async () => {
    const tab = await setup();
    const id = tab.server.person("a@x.test", { X: "INSPECTOR" });
    tab.server.add("X", id, { client_name: "Ana", client_document: "12345678909", inspection_time: "09:30:00", mileage: 0, situation: "LOJA" });
    await tab.login("a@x.test");
    const [item] = (await tab.page()).items;
    expect(await tab.detail(item!.id)).toMatchObject({
      id: item!.id,
      number: 1,
      clientName: "Ana",
      clientDocument: "12345678909",
      inspectionTime: "09:30:00",
      mileage: 0,
      situation: "LOJA",
      location: null,
      responsibleAccountId: id,
      createdByAccountId: id,
      rowVersion: 1,
    });
    expect(tab.net.requests.at(-1)).toBe(`${PATH}/${item!.id}`);
  });

  it("de outra empresa, de outro responsável, excluída ou inexistente: a mesma recusa, sem dados", async () => {
    const tab = await setup();
    const a = tab.server.person("a@x.test", { X: "INSPECTOR" });
    const b = tab.server.person("b@x.test", { X: "INSPECTOR" });
    const refused = [
      tab.server.add("Y", a, { client_name: "Sigiloso" }).id,
      tab.server.add("X", b, { client_name: "Sigiloso" }).id,
      tab.server.add("X", a, { client_name: "Sigiloso", deleted_at: "2026-12-01T00:00:00.000Z" }).id,
      "00000000-0000-4000-8000-000000000999",
      "abc",
    ];
    await tab.login("a@x.test");
    for (const id of refused) expect(await tab.detail(id), id).toBe("not_found");
    expect(tab.cached()).not.toContain("Sigiloso");
  });

  it("erro sem repetir sozinho; a nova tentativa traz os dados", async () => {
    const tab = await setup();
    const id = tab.server.person("a@x.test", { X: "SUPER_ADMIN" });
    const row = tab.server.add("X", id, { client_name: "Ana" });
    await tab.login("a@x.test");
    tab.server.state.failing = true;
    const observer = new QueryObserver(tab.runtime.queryClient, tab.detailOptions(row.id));
    cleanups.push(observer.subscribe(() => undefined));
    expect(observer.getCurrentResult().status).toBe("pending");
    await vi.waitFor(() => expect(observer.getCurrentResult().status).toBe("error"));
    expect(tab.errorKind(observer.getCurrentResult().error)).toBe("server");
    expect(tab.net.requests).toHaveLength(1);
    tab.server.state.failing = false;
    await observer.refetch();
    expect(observer.getCurrentResult().data?.clientName).toBe("Ana");
  });

  it.each(["troca de empresa", "logout", "outra conta"])("%s com o detalhe a caminho: a resposta é descartada e nada fica na memória", async (change) => {
    const tab = await setup();
    const a = tab.server.person("a@x.test", { X: "SUPER_ADMIN", Y: "SUPER_ADMIN" });
    tab.server.person("b@x.test", { X: "INSPECTOR" });
    const row = tab.server.add("X", a, { client_name: "Cliente da X" });
    const open = tab.server.add("X", a, { client_name: "Já aberta na X" });
    await tab.login("a@x.test");
    expect(await tab.detail(open.id)).toMatchObject({ clientName: "Já aberta na X" });

    const release = tab.net.hold();
    // Pelo cache (como a tela) e direto no cliente, sem o cancelamento do React Query.
    const viaCache = tab.runtime.queryClient.fetchQuery(tab.detailOptions(row.id)).then(
      () => "dados",
      () => "descartada",
    );
    const direct = tab
      .detailOptions(row.id)
      .queryFn({ signal: new AbortController().signal })
      .then(() => "dados", tab.errorKind);
    await vi.waitFor(() => expect(tab.net.requests).toHaveLength(3));

    if (change === "troca de empresa") {
      await tab.actions.switchTenant(tab.server.tenants.Y);
      await tab.identify();
    } else {
      await tab.actions.logout();
      if (change === "outra conta") await tab.login("b@x.test");
    }
    release();
    expect(await viaCache).toBe("descartada");
    expect(await direct).toBe("session_changed");
    expect(tab.cached()).toBe("[]");
    // O mesmo endereço, agora: sem sessão nem sai; em outra empresa ou conta, não existe.
    expect(await tab.detail(row.id)).toBe(change === "logout" ? "session_changed" : "not_found");
  });
});
