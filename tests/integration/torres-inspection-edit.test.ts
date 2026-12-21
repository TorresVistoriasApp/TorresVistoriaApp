// @vitest-environment node
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../helpers/fake-browser-storage";
import { createInspectionsServer } from "../helpers/torres-inspections-server";

/**
 * P1.6.4.4 — carregamento e envio da edição com o servidor REAL sobre dados em memória e o cliente HTTP, o
 * controlador da sessão e o React Query REAIS. A tela em si: torres-inspection-edit.browser.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const PATH = "/api/v1/vistoria/inspections";
const PERSONAL = { client_name: "Ana Sigilosa", client_document: "12345678909", client_phone: "11987654321", client_email: "ana@sigilo.test", plate: "ABC1D23" };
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
  const patches: Array<Record<string, unknown>> = [];
  const gets: string[] = [];
  /** O servidor já processou o pedido; decide como (e quando) a resposta chega. */
  const net: { afterPatch: (() => Promise<void>) | null; afterGet: (() => Promise<void>) | null } = { afterPatch: null, afterGet: null };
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
    if (init.method === "PATCH") {
      patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      await net.afterPatch?.();
    } else if (url.startsWith(`${PATH}/`)) {
      gets.push(url);
      await net.afterGet?.();
    }
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
  });

  vi.resetModules();
  const [{ createTorresAuthRuntime }, { createTorresAuthBindings }, api, { createInspectionEditor }, form, detail] = await Promise.all([
    import("@/app/torres/torres-auth-runtime"),
    import("@/app/torres/torres-auth-session"),
    import("@/infra/torres-api"),
    import("@/app/torres/torres-inspection-edit"),
    import("@/app/torres/torres-inspection-form"),
    import("@/app/torres/torres-inspection-detail"),
  ]);
  const runtime = createTorresAuthRuntime();
  cleanups.push(() => runtime.dispose());
  const { actions } = createTorresAuthBindings(runtime, api.createTorresAuthApi());
  const vistoria = api.createTorresVistoriaApi();
  const identify = async () => {
    const state = runtime.controller.getState();
    if (state.status === "authenticated") await actions.getIdentity(state.session);
  };
  const load = (id: string) => runtime.queryClient.fetchQuery({ ...detail.inspectionQueryOptions(vistoria, id), staleTime: 0 });
  return {
    server, net, patches, gets, actions, vistoria, identify, load,
    cached: (id: string) => runtime.queryClient.getQueryData(detail.inspectionQueryOptions(vistoria, id).queryKey),
    /** Abre para edição, como a tela: dados do servidor, editor e textos do formulário. */
    open: async (id: string) => {
      const inspection = await load(id);
      return { editor: createInspectionEditor(vistoria, inspection), form: form.toInspectionForm(inspection) };
    },
    login: async (email: string) => {
      await actions.login({ email, password: "x" });
      await identify();
    },
  };
}
type Tab = Awaited<ReturnType<typeof setup>>;

/** Muda a sessão desta aba. */
async function change(tab: Tab, how: string) {
  if (how === "troca de empresa") {
    await tab.actions.switchTenant(tab.server.tenants.Y);
    return tab.identify();
  }
  await tab.actions.logout();
  if (how === "outra conta") await tab.login("b@x.test");
}

/** Vistoriador da empresa X, com uma vistoria dele. */
async function withInspection(fields: Parameters<Tab["server"]["add"]>[2] = {}) {
  const tab = await setup();
  const account = tab.server.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
  tab.server.person("b@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
  const row = tab.server.add("X", account, fields);
  await tab.login("a@x.test");
  return { tab, row };
}

it("carrega os valores completos e salva só o que mudou; o resto fica como estava", async () => {
  const { tab, row } = await withInspection({ ...PERSONAL, inspection_date: "2026-12-01", inspection_time: "09:30:00", mileage: 0, brand: "Fiat" });
  const before = { ...row };
  const { editor, form } = await tab.open(row.id);
  expect(form).toMatchObject({ clientName: "Ana Sigilosa", clientDocument: "12345678909", clientPhone: "11987654321", inspectionTime: "09:30", mileage: "0", model: "" });

  const outcome = await editor.save({ ...form, plate: "xyz-9a88", brand: "", modelYear: "2025", situation: "LEILAO", clientDocument: "123.456.789-09" });
  expect(outcome).toMatchObject({ status: "saved", inspection: { plate: "XYZ9A88", brand: null, modelYear: 2025, clientName: "Ana Sigilosa", rowVersion: 2, status: "DRAFT", number: before.number } });
  expect(tab.patches).toEqual([{ rowVersion: 1, plate: "XYZ9A88", brand: null, modelYear: 2025, situation: "LEILAO" }]);
  const immutable = ["id", "tenant_id", "number", "status", "responsible_account_id", "created_by_account_id", "created_at"];
  for (const column of [...immutable, "client_name", "client_document", "inspection_date", "inspection_time", "mileage"]) expect(row[column], column).toEqual(before[column]);
});

it("tipo inativo: preservado ao editar outro campo; pode ser retirado; voltar a ele depois é recusado (422)", async () => {
  const inactive = randomUUID();
  const { tab, row } = await withInspection({ inspection_type_id: inactive });
  const { editor, form } = await tab.open(row.id);
  expect(form.inspectionTypeId).toBe(inactive);
  expect(await editor.save({ ...form, color: "Prata" })).toMatchObject({ status: "saved", inspection: { inspectionTypeId: inactive, color: "Prata" } });
  expect(await editor.save({ ...form, color: "Prata", inspectionTypeId: "" })).toMatchObject({ status: "saved", inspection: { inspectionTypeId: null } });
  expect(await editor.save({ ...form, color: "Prata" })).toMatchObject({ status: "refused", errors: { inspectionTypeId: expect.any(String) } });
  expect(tab.patches).toEqual([{ rowVersion: 1, color: "Prata" }, { rowVersion: 2, inspectionTypeId: null }, { rowVersion: 3, inspectionTypeId: inactive }]);
});

it("409: a alteração feita em outro lugar fica, e reenviar não a sobrescreve", async () => {
  const { tab, row } = await withInspection({ client_name: "Original" });
  const { editor, form } = await tab.open(row.id);
  await tab.vistoria.updateInspection(row.id, { rowVersion: 1, clientName: "De outro lugar" });
  await tab.load(row.id); // o cache recebe a versão nova; o editor continua na que foi aberta
  const mine = { ...form, clientName: "Minha" };
  expect(await editor.save(mine)).toEqual({ status: "conflict", reason: "changed", unconfirmed: false });
  expect(editor.save(mine)).toBeNull();
  expect(row).toMatchObject({ client_name: "De outro lugar", row_version: 2 });
  expect(tab.patches.map((patch) => patch.rowVersion)).toEqual([1, 1]);
});

it("deixou de ser rascunho depois de aberta: conflito de estado, e nada muda", async () => {
  const { tab, row } = await withInspection({ client_name: "Original" });
  const { editor, form } = await tab.open(row.id);
  row.status = "ARCHIVED";
  expect(await editor.save({ ...form, clientName: "Minha" })).toMatchObject({ status: "conflict", reason: "not_draft" });
  expect(row.client_name).toBe("Original");
});

it("a resposta se perde depois de gravar: repetir dá conflito, e não grava duas vezes", async () => {
  const { tab, row } = await withInspection();
  const { editor, form } = await tab.open(row.id);
  tab.net.afterPatch = async () => Promise.reject(new TypeError("Failed to fetch"));
  expect(await editor.save({ ...form, model: "Argo" })).toMatchObject({ status: "failed" });
  tab.net.afterPatch = null;
  expect(await editor.save({ ...form, model: "Argo" })).toEqual({ status: "conflict", reason: "changed", unconfirmed: true });
  expect(row).toMatchObject({ model: "Argo", row_version: 2 });
});

it("500: sem confirmação; quando o servidor volta, o mesmo envio salva", async () => {
  const { tab, row } = await withInspection();
  const { editor, form } = await tab.open(row.id);
  tab.server.state.failing = true;
  expect(await editor.save({ ...form, model: "Argo" })).toMatchObject({ status: "failed" });
  tab.server.state.failing = false;
  expect(await editor.save({ ...form, model: "Argo" })).toMatchObject({ status: "saved", inspection: { rowVersion: 2 } });
});

it("isolamento: vistoria de outra empresa ou de outro responsável não abre", async () => {
  const tab = await setup();
  const a = tab.server.person("a@x.test", { X: "INSPECTOR" });
  const b = tab.server.person("b@x.test", { X: "INSPECTOR" });
  const rows = [tab.server.add("Y", a, PERSONAL), tab.server.add("X", b, PERSONAL)];
  await tab.login("a@x.test");
  for (const row of rows) {
    await expect(tab.open(row.id)).rejects.toMatchObject({ kind: "not_found" });
    expect(tab.cached(row.id)).toBeUndefined();
  }
});

describe.each(["troca de empresa", "logout", "outra conta"])("%s", (how) => {
  it("durante o carregamento: os dados não chegam a quem pediu nem ao cache", async () => {
    const { tab, row } = await withInspection(PERSONAL);
    let release!: () => void;
    const answered = new Promise<void>((resolve) => (release = resolve));
    tab.net.afterGet = () => answered;
    const pending = tab.open(row.id).then(
      () => "carregou",
      () => "descartado",
    );
    await vi.waitFor(() => expect(tab.gets).toHaveLength(1));
    await change(tab, how);
    release();
    expect(await pending).toBe("descartado");
    expect(tab.cached(row.id)).toBeUndefined();
  });

  it("durante o salvamento: grava só na empresa de origem, e a resposta é descartada", async () => {
    const { tab, row } = await withInspection(PERSONAL);
    const { editor, form } = await tab.open(row.id);
    let release!: () => void;
    const answered = new Promise<void>((resolve) => (release = resolve));
    tab.net.afterPatch = () => answered;
    const pending = editor.save({ ...form, model: "Argo" })!;
    await vi.waitFor(() => expect(tab.patches).toHaveLength(1));
    await change(tab, how);
    release();
    const outcome = await pending;
    expect(outcome.status).toBe("failed");
    expect(JSON.stringify(outcome)).not.toMatch(/Sigilosa|ABC1D23|Argo/);
    expect(row).toMatchObject({ model: "Argo", row_version: 2, tenant_id: tab.server.tenants.X });
    expect(tab.cached(row.id)).toBeUndefined();
  });
});

it.each(["troca de empresa", "outra conta"])("depois de %s, o editor antigo não grava a vistoria do escopo anterior", async (how) => {
  const { tab, row } = await withInspection(PERSONAL);
  const { editor, form } = await tab.open(row.id);
  await change(tab, how);
  // Pior caso: o editor ainda vivo. O servidor não encontra a vistoria no escopo novo.
  expect(await editor.save({ ...form, model: "Argo" })).toMatchObject({ status: "refused", message: expect.stringContaining("não encontrada") });
  expect(row).toMatchObject({ row_version: 1 });
});

it("dados pessoais: fora do armazenamento, do console e do log do servidor", async () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  const { tab, row } = await withInspection(PERSONAL);
  const { editor, form } = await tab.open(row.id);
  await editor.save({ ...form, clientName: "Bia Reservada" });
  row.row_version = 9;
  expect(await editor.save({ ...form, clientName: "Bia Secreta" })).toMatchObject({ status: "conflict" });
  const stored = JSON.stringify([...disk]) + JSON.stringify((await idb.databases()).map(({ name }) => idb.dump(name!)));
  const printed = JSON.stringify(spies.map((spy) => spy.mock.calls));
  vi.restoreAllMocks();
  const logs = tab.server.logs.join("");
  expect(logs).toContain("request completed");
  for (const value of [...Object.values(PERSONAL), "Bia"]) for (const text of [stored, printed, logs]) expect(text).not.toContain(value);
});
