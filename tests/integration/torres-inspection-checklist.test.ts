// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../helpers/fake-browser-storage";
import { createInspectionsServer } from "../helpers/torres-inspections-server";

/**
 * P1.6.5 — checklist da vistoria com o servidor REAL (rotas, política, validação, serviço, repositório) sobre dados
 * em memória e o cliente HTTP, o controlador da sessão e o editor do checklist REAIS. RLS, gatilhos e concorrência no
 * PostgreSQL: tests/server/checklist.integration.test.ts. A tela: torres-inspection-checklist.browser.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const ITEM = { category: "ESTRUTURA", name: "Longarina dianteira" };
const OTHER = { category: "PINTURA", name: "Corrosão / oxidação" };
const cleanups: Array<() => unknown> = [];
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
  const puts: Array<Record<string, unknown>> = [];
  /** O servidor já processou a gravação; decide quando a resposta chega. */
  const net: { afterPut: (() => Promise<void>) | null } = { afterPut: null };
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
    // Só a gravação do checklist (a troca de empresa também é PUT).
    if (init.method === "PUT" && url.endsWith("/checklist/items")) {
      puts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      await net.afterPut?.();
    }
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
  });

  vi.resetModules();
  const [{ createTorresAuthRuntime }, { createTorresAuthBindings }, api, checklist] = await Promise.all([
    import("@/app/torres/torres-auth-runtime"),
    import("@/app/torres/torres-auth-session"),
    import("@/infra/torres-api"),
    import("@/app/torres/torres-inspection-checklist"),
  ]);
  const runtime = createTorresAuthRuntime();
  cleanups.push(() => runtime.dispose());
  const { actions } = createTorresAuthBindings(runtime, api.createTorresAuthApi());
  const vistoria = api.createTorresVistoriaApi();
  const identify = async () => {
    const state = runtime.controller.getState();
    if (state.status === "authenticated") await actions.getIdentity(state.session);
  };
  const login = async (email: string) => {
    await actions.login({ email, password: "x" });
    await identify();
  };
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    server, puts, net, actions, identify, login, vistoria, checklist, settle,
    /** Abre o checklist como a tela: do servidor, num editor novo. */
    open: async (id: string) => checklist.createChecklistEditor(vistoria, await vistoria.getInspectionChecklist(id)),
  };
}
type Tab = Awaited<ReturnType<typeof setup>>;
const itemOf = (editor: ReturnType<Tab["checklist"]["createChecklistEditor"]>, entry: { category: string; name: string }) =>
  editor.getState().categories.find((category) => category.key === entry.category)!.items.find((item) => item.name === entry.name)!;

/** Vistoriador da empresa X (com acesso à Y) e uma vistoria dele. */
async function withInspection(fields: Parameters<Tab["server"]["add"]>[2] = {}) {
  const tab = await setup();
  const account = tab.server.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
  tab.server.person("b@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
  tab.server.person("admin@x.test", { X: "SUPER_ADMIN" });
  const row = tab.server.add("X", account, fields);
  await tab.login("a@x.test");
  return { tab, row, account };
}

it("carrega os 45 itens, responde e relê: o que foi salvo volta; empresa e conta vêm da sessão", async () => {
  const { tab, row, account } = await withInspection();
  const first = await tab.vistoria.getInspectionChecklist(row.id);
  expect(first).toMatchObject({ inspectionId: row.id, editable: true, summary: { total: 45, pending: 45 } });
  expect(first.categories.map((category) => category.key)).toEqual(["ESTRUTURA", "PINTURA", "VIDROS", "IDENTIFICACAO", "MECANICA", "ELETRICA", "LATARIA", "DOCUMENTACAO"]);

  const editor = await tab.open(row.id);
  editor.edit(ITEM.category, ITEM.name, { status: "NAO_CONFORME", notes: "Amassada; Reparada — Reparo visível" });
  editor.edit(OTHER.category, OTHER.name, { status: "CONFORME", notes: null });
  await tab.settle();
  expect(tab.puts).toEqual([
    { category: "ESTRUTURA", itemName: ITEM.name, status: "NAO_CONFORME", notes: "Amassada; Reparada — Reparo visível", rowVersion: 0 },
    { category: "PINTURA", itemName: OTHER.name, status: "CONFORME", notes: null, rowVersion: 0 },
  ]);
  expect(tab.server.checklist).toEqual([
    expect.objectContaining({ tenant_id: tab.server.tenants.X, inspection_id: row.id, item_name: ITEM.name, row_version: 1, updated_by: account }),
    expect.objectContaining({ tenant_id: tab.server.tenants.X, item_name: OTHER.name, status: "CONFORME" }),
  ]);
  editor.dispose();

  // Sair e voltar: um editor novo, do servidor, com o que foi salvo.
  const again = await tab.open(row.id);
  expect(itemOf(again, ITEM)).toMatchObject({ saved: { status: "NAO_CONFORME", notes: "Amassada; Reparada — Reparo visível", rowVersion: 1 }, local: null });
  expect(tab.checklist.summarizeChecklistState(again.getState())).toMatchObject({ pending: 43, naoConforme: 1, conforme: 1, missingNotes: 0 });
  // A versão da vistoria não mudou.
  expect(row.row_version).toBe(1);
});

it("409: outra operação gravou o item; a versão atual aparece, nada é sobrescrito, e só a decisão envia", async () => {
  const { tab, row } = await withInspection();
  const editor = await tab.open(row.id);
  // Outra pessoa respondeu o item depois de a tela abrir.
  tab.server.checklist.push({ tenant_id: tab.server.tenants.X, inspection_id: row.id, category: ITEM.category, item_name: ITEM.name, status: "NA", notes: "Outra pessoa", row_version: 1, updated_at: new Date().toISOString(), updated_by: "x" });
  editor.edit(ITEM.category, ITEM.name, { status: "CONFORME", notes: null });
  await tab.settle();
  expect(itemOf(editor, ITEM)).toMatchObject({ problem: { kind: "conflict", current: { status: "NA", notes: "Outra pessoa", rowVersion: 1 } }, local: { status: "CONFORME" } });
  expect(tab.server.checklist[0]).toMatchObject({ status: "NA", row_version: 1 });
  expect(tab.puts).toHaveLength(1);

  editor.keepMine(ITEM.category, ITEM.name);
  await tab.settle();
  expect(tab.puts.at(-1)).toMatchObject({ status: "CONFORME", rowVersion: 1 });
  expect(tab.server.checklist[0]).toMatchObject({ status: "CONFORME", notes: null, row_version: 2 });
});

it("só rascunho: arquivada → editor bloqueado e checklist só para consulta; nada gravado", async () => {
  const { tab, row } = await withInspection();
  const editor = await tab.open(row.id);
  row.status = "ARCHIVED";
  editor.edit(ITEM.category, ITEM.name, { status: "CONFORME", notes: null });
  await tab.settle();
  expect(editor.getState().blocked).toMatchObject({ reason: "not_draft" });
  expect(tab.server.checklist).toEqual([]);
  expect(await tab.vistoria.getInspectionChecklist(row.id)).toMatchObject({ editable: false });
});

it("isolamento e permissões: outra empresa e outro responsável não leem nem gravam; SUPER_ADMIN grava a do vistoriador", async () => {
  const tab = await setup();
  const a = tab.server.person("a@x.test", { X: "INSPECTOR" });
  const b = tab.server.person("b@x.test", { X: "INSPECTOR" });
  tab.server.person("admin@x.test", { X: "SUPER_ADMIN" });
  tab.server.person("y@x.test", { Y: "SUPER_ADMIN" });
  const ofA = tab.server.add("X", a);
  const ofB = tab.server.add("X", b);
  const fail = (promise: Promise<unknown>) => promise.then(() => null, (error: { kind: string; status: number }) => error);
  const answer = { category: ITEM.category, itemName: ITEM.name, status: "CONFORME" as const, notes: null, rowVersion: 0 };

  await tab.login("a@x.test");
  expect(await fail(tab.vistoria.getInspectionChecklist(ofB.id))).toMatchObject({ kind: "not_found", status: 404 });
  expect(await fail(tab.vistoria.saveChecklistItem(ofB.id, answer))).toMatchObject({ kind: "not_found", status: 404 });
  expect(await tab.vistoria.saveChecklistItem(ofA.id, answer)).toMatchObject({ item: { rowVersion: 1 } });
  await tab.actions.logout();

  await tab.login("y@x.test");
  expect(await fail(tab.vistoria.getInspectionChecklist(ofA.id))).toMatchObject({ kind: "not_found" });
  expect(await fail(tab.vistoria.saveChecklistItem(ofA.id, { ...answer, rowVersion: 1, status: "NA" }))).toMatchObject({ kind: "not_found" });
  await tab.actions.logout();

  await tab.login("admin@x.test");
  expect(await tab.vistoria.saveChecklistItem(ofB.id, answer)).toMatchObject({ item: { rowVersion: 1 } });
  expect(tab.server.checklist.map((item) => [item.inspection_id, item.tenant_id, item.status])).toEqual([
    [ofA.id, tab.server.tenants.X, "CONFORME"],
    [ofB.id, tab.server.tenants.X, "CONFORME"],
  ]);
});

it("o cliente não envia empresa nem conta; o servidor recusa item fora do catálogo e campo a mais", async () => {
  const { tab, row } = await withInspection();
  await tab.vistoria.saveChecklistItem(row.id, { category: ITEM.category, itemName: ITEM.name, status: "NA", notes: null, rowVersion: 0, tenantId: tab.server.tenants.Y } as never);
  expect(Object.keys(tab.puts[0]!).sort()).toEqual(["category", "itemName", "notes", "rowVersion", "status"]);
  const fail = (promise: Promise<unknown>) => promise.then(() => null, (error: { kind: string; status: number; invalidFields: readonly string[] }) => error);
  const invented = await fail(tab.vistoria.saveChecklistItem(row.id, { category: "ESTRUTURA", itemName: "Inventado", status: "NA", notes: null, rowVersion: 0 }));
  expect(invented).toMatchObject({ kind: "validation", status: 400 });
  expect(invented!.invalidFields).toContain("itemName");
});

describe.each(["troca de empresa", "logout", "outra conta"])("%s durante o salvamento", (how) => {
  it("a resposta é descartada pela tela, e a gravação fica só na empresa de origem", async () => {
    const { tab, row } = await withInspection();
    const editor = await tab.open(row.id);
    let release!: () => void;
    const answered = new Promise<void>((resolve) => (release = resolve));
    tab.net.afterPut = () => answered;
    editor.edit(ITEM.category, ITEM.name, { status: "NAO_CONFORME", notes: "Sigilosa observação" });
    await vi.waitFor(() => expect(tab.puts).toHaveLength(1));
    if (how === "troca de empresa") {
      await tab.actions.switchTenant(tab.server.tenants.Y);
      await tab.identify();
    } else {
      await tab.actions.logout();
      if (how === "outra conta") await tab.login("b@x.test");
    }
    release();
    await tab.settle();
    expect(editor.getState().blocked).toMatchObject({ reason: "session" });
    expect(itemOf(editor, ITEM).saved.rowVersion).toBe(0);
    expect(tab.server.checklist).toEqual([expect.objectContaining({ tenant_id: tab.server.tenants.X, inspection_id: row.id, row_version: 1 })]);
  });
});

it("dados: fora do armazenamento, do console e do log do servidor", async () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  const { tab, row } = await withInspection();
  const editor = await tab.open(row.id);
  editor.edit(ITEM.category, ITEM.name, { status: "NAO_CONFORME", notes: "Observação Sigilosa 123" });
  await tab.settle();
  const stored = JSON.stringify([...disk]) + JSON.stringify((await idb.databases()).map(({ name }) => idb.dump(name!)));
  const printed = JSON.stringify(spies.map((spy) => spy.mock.calls));
  vi.restoreAllMocks();
  expect(tab.server.logs.join("")).toContain("request completed");
  for (const text of [stored, printed, tab.server.logs.join("")]) expect(text).not.toContain("Sigilosa");
});
