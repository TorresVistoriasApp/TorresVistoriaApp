// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../helpers/fake-browser-storage";
import { createInspectionsServer } from "../helpers/torres-inspections-server";

/**
 * P1.6.4.3 — envio da criação com o servidor REAL sobre dados em memória e o cliente HTTP, o controlador da
 * sessão e o React Query REAIS. A tela em si: torres-inspection-create.browser.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const PATH = "/api/v1/vistoria/inspections";
const VALUES = { clientName: "Ana Sigilosa", clientDocument: "123.456.789-09", clientPhone: "(11) 98765-4321", clientEmail: "ana@sigilo.test", plate: "abc-1d23" };
const cleanups: Array<() => unknown> = [];
// Cada teste carrega o servidor e o frontend do zero.
vi.setConfig({ testTimeout: 20_000 });

let disk: Map<string, string>;
let idb: ReturnType<typeof fakeIndexedDb>;
beforeEach(() => {
  disk = new Map();
  idb = fakeIndexedDb();
  vi.stubGlobal("indexedDB", idb);
  vi.stubGlobal("localStorage", fakeLocalStorage(disk));
  vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
});
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

async function setup() {
  const server = await createInspectionsServer(ORIGIN);
  cleanups.push(() => server.app.close());
  const jar = new Map<string, string>();
  const posts: string[] = [];
  /** O servidor já processou a criação; decide como (e quando) a resposta chega. */
  const net: { afterCreate: (() => Promise<void>) | null } = { afterCreate: null };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const response = await server.app.inject({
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
    if (url === PATH && init.method === "POST") {
      posts.push(String(init.body));
      await net.afterCreate?.();
    }
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
  });

  vi.resetModules();
  const [{ createTorresAuthRuntime }, { createTorresAuthBindings }, api, { createInspectionCreator }, catalog] = await Promise.all([
    import("@/app/torres/torres-auth-runtime"),
    import("@/app/torres/torres-auth-session"),
    import("@/infra/torres-api"),
    import("@/app/torres/torres-inspection-create"),
    import("@/app/torres/torres-catalog"),
  ]);
  const runtime = createTorresAuthRuntime();
  cleanups.push(() => runtime.dispose());
  const { actions } = createTorresAuthBindings(runtime, api.createTorresAuthApi());
  const vistoria = api.createTorresVistoriaApi();
  const identify = async () => {
    const state = runtime.controller.getState();
    if (state.status === "authenticated") await actions.getIdentity(state.session);
  };
  return {
    server, net, posts, actions, identify, vistoria,
    create: createInspectionCreator(vistoria),
    types: () => runtime.queryClient.fetchQuery(catalog.activeInspectionTypesQueryOptions(vistoria)),
    login: async (email: string) => {
      await actions.login({ email, password: "x" });
      await identify();
    },
    names: async () => (await vistoria.listInspections()).items.map((item) => item.clientName),
  };
}

it("cria com os dados normalizados, só com os campos preenchidos e sem identificar a empresa", async () => {
  const tab = await setup();
  tab.server.person("a@x.test", { X: "INSPECTOR" });
  await tab.login("a@x.test");
  const outcome = await tab.create(VALUES);
  expect(outcome).toMatchObject({ status: "created", inspection: { status: "DRAFT", number: 1, clientDocument: "12345678909", clientPhone: "11987654321", plate: "ABC1D23", location: null } });
  expect(JSON.parse(tab.posts[0]!)).toEqual({ clientName: "Ana Sigilosa", clientDocument: "12345678909", clientPhone: "11987654321", clientEmail: "ana@sigilo.test", plate: "ABC1D23" });
});

it("tipos: só os da empresa da sessão, inclusive depois de trocar", async () => {
  const tab = await setup();
  tab.server.person("a@x.test", { X: "SUPER_ADMIN", Y: "SUPER_ADMIN" });
  tab.server.activeType("X", "Tipo da X");
  tab.server.activeType("Y", "Tipo da Y");
  await tab.login("a@x.test");
  expect((await tab.types()).map((type) => type.name)).toEqual(["Tipo da X"]);
  await tab.actions.switchTenant(tab.server.tenants.Y);
  await tab.identify();
  expect((await tab.types()).map((type) => type.name)).toEqual(["Tipo da Y"]);
});

it("tipo que deixou de valer (422): nada é criado, e corrigir permite enviar", async () => {
  const tab = await setup();
  tab.server.person("a@x.test", { X: "INSPECTOR" });
  await tab.login("a@x.test");
  expect(await tab.create({ ...VALUES, inspectionTypeId: tab.server.activeType("Y") })).toMatchObject({ status: "refused", errors: { inspectionTypeId: expect.any(String) } });
  expect(await tab.names()).toEqual([]);
  expect(await tab.create(VALUES)).toMatchObject({ status: "created" });
});

it("cliques repetidos: uma vistoria", async () => {
  const tab = await setup();
  tab.server.person("a@x.test", { X: "INSPECTOR" });
  await tab.login("a@x.test");
  await Promise.all([tab.create(VALUES), tab.create(VALUES), tab.create(VALUES)]);
  expect(tab.posts).toHaveLength(1);
  expect(await tab.names()).toEqual(["Ana Sigilosa"]);
});

it("a resposta se perde depois de o servidor gravar: incerto, sem repetir, e a listagem mostra a vistoria", async () => {
  const tab = await setup();
  tab.server.person("a@x.test", { X: "INSPECTOR" });
  await tab.login("a@x.test");
  tab.net.afterCreate = async () => Promise.reject(new TypeError("Failed to fetch"));
  expect(await tab.create(VALUES)).toEqual({ status: "uncertain" });
  expect(tab.create(VALUES)).toBeNull();
  expect(tab.posts).toHaveLength(1);
  expect(await tab.names()).toEqual(["Ana Sigilosa"]);
});

describe.each(["troca de empresa", "logout", "outra conta"])("%s com a criação a caminho", (change) => {
  it("a vistoria fica só na empresa de origem, e a resposta é descartada", async () => {
    const tab = await setup();
    tab.server.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    tab.server.person("b@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
    await tab.login("a@x.test");
    let release!: () => void;
    const answered = new Promise<void>((resolve) => (release = resolve));
    tab.net.afterCreate = () => answered;
    const pending = tab.create(VALUES);
    await vi.waitFor(() => expect(tab.posts).toHaveLength(1));

    if (change === "troca de empresa") {
      await tab.actions.switchTenant(tab.server.tenants.Y);
      await tab.identify();
    } else {
      await tab.actions.logout();
      if (change === "outra conta") await tab.login("b@x.test");
    }
    release();
    // Nenhum dado da vistoria chega a quem chamou.
    expect(await pending).toEqual({ status: "uncertain" });
    if (change !== "logout") expect(await tab.names()).toEqual([]);

    if (change === "troca de empresa") await tab.actions.switchTenant(tab.server.tenants.X);
    else {
      if (change === "outra conta") await tab.actions.logout();
      await tab.login("a@x.test");
    }
    await tab.identify();
    expect(await tab.names()).toEqual(["Ana Sigilosa"]);
  });
});

it("dados pessoais: fora do armazenamento, do console e do log do servidor", async () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  const tab = await setup();
  tab.server.person("a@x.test", { X: "INSPECTOR" });
  await tab.login("a@x.test");
  await tab.create({ ...VALUES, inspectionTypeId: tab.server.activeType("Y") });
  tab.net.afterCreate = async () => Promise.reject(new TypeError("Failed to fetch"));
  await tab.create(VALUES);
  const stored = JSON.stringify([...disk]) + JSON.stringify((await idb.databases()).map(({ name }) => idb.dump(name!)));
  const printed = JSON.stringify(spies.map((spy) => spy.mock.calls));
  vi.restoreAllMocks();
  expect(tab.server.logs.join("")).toContain("request completed");
  for (const value of ["Sigilosa", "12345678909", "123.456", "11987654321", "98765", "ana@sigilo.test", "ABC1D23"]) {
    expect(stored).not.toContain(value);
    expect(printed).not.toContain(value);
    expect(tab.server.logs.join("")).not.toContain(value);
  }
});
