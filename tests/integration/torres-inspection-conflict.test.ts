// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeIndexedDb, fakeLocalStorage } from "../helpers/fake-browser-storage";
import { createInspectionsServer } from "../helpers/torres-inspections-server";

/**
 * P1.6.4.5 — conflito de versão resolvido com o servidor REAL sobre dados em memória e o cliente HTTP, o controlador
 * da sessão e o React Query REAIS: 409, busca da versão atual, decisões, nova base e novo envio só quando pedido.
 * A tela em si: torres-inspection-conflict.browser.test.ts.
 */

const ORIGIN = "http://localhost:3000";
const PATH = "/api/v1/vistoria/inspections";
const PERSONAL = { client_name: "Ana Sigilosa", client_document: "12345678909", client_email: "ana@sigilo.test", plate: "ABC1D23" };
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
  const patches: Array<Record<string, unknown>> = [];
  const gets: string[] = [];
  /** O servidor já respondeu a busca do detalhe; decide quando a resposta chega. */
  const net: { afterGet: (() => Promise<void>) | null } = { afterGet: null };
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
    if (init.method === "PATCH") patches.push(JSON.parse(String(init.body)) as Record<string, unknown>);
    else if (url.startsWith(`${PATH}/`)) {
      gets.push(url);
      await net.afterGet?.();
    }
    return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode, headers: { "content-type": "application/json" } });
  });

  vi.resetModules();
  const [{ createTorresAuthRuntime }, { createTorresAuthBindings }, api, { createInspectionEditor }, form, conflict] = await Promise.all([
    import("@/app/torres/torres-auth-runtime"),
    import("@/app/torres/torres-auth-session"),
    import("@/infra/torres-api"),
    import("@/app/torres/torres-inspection-edit"),
    import("@/app/torres/torres-inspection-form"),
    import("@/app/torres/torres-inspection-conflict"),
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
  return {
    server, net, patches, gets, actions, identify, login, conflict, vistoria,
    /** Abre para edição, como a tela. */
    open: async (id: string) => {
      const inspection = await vistoria.getInspection(id);
      return { inspection, editor: createInspectionEditor(vistoria, inspection), form: form.toInspectionForm(inspection) };
    },
  };
}
type Tab = Awaited<ReturnType<typeof setup>>;

async function withInspection(fields: Parameters<Tab["server"]["add"]>[2] = {}) {
  const tab = await setup();
  const account = tab.server.person("a@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
  tab.server.person("b@x.test", { X: "INSPECTOR", Y: "INSPECTOR" });
  const row = tab.server.add("X", account, { ...PERSONAL, color: "Prata", brand: "Fiat", model: "Argo", location: "Pátio 2", ...fields });
  await tab.login("a@x.test");
  return { tab, row };
}

/** Outra pessoa salva antes: a versão aberta fica velha. */
const changeElsewhere = (row: Record<string, unknown>, fields: Record<string, unknown>) => Object.assign(row, fields, { row_version: Number(row.row_version) + 1 });

it("ciclo completo: 409, versão atual, decisões, nova base; só o salvar seguinte envia, com a versão nova", async () => {
  const { tab, row } = await withInspection();
  const { inspection, editor, form } = await tab.open(row.id);
  const mine = { ...form, clientName: "Bia", color: "Azul", model: "Pulse", location: "Pátio 9" };
  changeElsewhere(row, { client_name: "Carla", color: "Verde", brand: "VW", location: "Pátio 9" });

  expect(await editor.save(mine)).toMatchObject({ status: "conflict", reason: "changed" });
  expect(tab.patches).toHaveLength(1);
  const loaded = await tab.conflict.loadInspectionConflict(tab.vistoria, inspection, mine);
  if (loaded.status !== "review") throw new Error(loaded.status);
  const { review } = loaded;
  expect(review.conflicts.map(({ field }) => field)).toEqual(["clientName", "color"]);
  // "location" mudou igual nos dois lados: resolvido, sem pergunta.
  expect(review.updatedFromServer).toEqual(["location", "brand"]);
  expect(tab.conflict.resolveInspectionConflict(review, { color: "server" })).toMatchObject({ ok: false, reason: "pending" });

  const resolved = tab.conflict.resolveInspectionConflict(review, { clientName: "mine", color: "server" });
  if (!resolved.ok) throw new Error(resolved.reason);
  expect(editor.adopt(resolved.current)).toBe(true);
  expect(tab.patches).toHaveLength(1); // decidir e aplicar não envia
  expect(row).toMatchObject({ client_name: "Carla", model: "Argo", row_version: 2 });

  expect(await editor.save(resolved.values)).toMatchObject({ status: "saved", inspection: { clientName: "Bia", color: "Verde", brand: "VW", model: "Pulse", location: "Pátio 9", rowVersion: 3 } });
  expect(tab.patches).toEqual([
    { rowVersion: 1, clientName: "Bia", color: "Azul", model: "Pulse", location: "Pátio 9" },
    { rowVersion: 2, clientName: "Bia", model: "Pulse" },
  ]);
  // O que não mudou em lado nenhum continua como estava.
  expect(row).toMatchObject({ client_document: "12345678909", plate: "ABC1D23", tenant_id: tab.server.tenants.X, status: "DRAFT" });
});

it("novo 409 depois de resolver: o fluxo se repete, sobre a versão ainda mais nova", async () => {
  const { tab, row } = await withInspection();
  const { inspection, editor, form } = await tab.open(row.id);
  const mine = { ...form, color: "Azul" };
  changeElsewhere(row, { color: "Verde" });
  await editor.save(mine);
  const first = await tab.conflict.loadInspectionConflict(tab.vistoria, inspection, mine);
  if (first.status !== "review") throw new Error();
  const resolved = tab.conflict.resolveInspectionConflict(first.review, { color: "mine" });
  if (!resolved.ok) throw new Error();
  editor.adopt(resolved.current);
  changeElsewhere(row, { color: "Amarelo" });
  expect(await editor.save(resolved.values)).toMatchObject({ status: "conflict", reason: "changed" });

  const second = await tab.conflict.loadInspectionConflict(tab.vistoria, editor.original(), resolved.values);
  if (second.status !== "review") throw new Error();
  expect(second.review.conflicts).toEqual([{ field: "color", mine: "Azul", current: "Amarelo" }]);
  const again = tab.conflict.resolveInspectionConflict(second.review, { color: "mine" });
  if (!again.ok) throw new Error();
  editor.adopt(again.current);
  expect(await editor.save(again.values)).toMatchObject({ status: "saved", inspection: { color: "Azul", rowVersion: 4 } });
  expect(tab.patches.map((patch) => patch.rowVersion)).toEqual([1, 2, 3]);
});

it("arquivada depois do conflito: a busca mostra que não é mais rascunho, e nada é liberado", async () => {
  const { tab, row } = await withInspection();
  const { inspection, editor, form } = await tab.open(row.id);
  changeElsewhere(row, { color: "Verde", status: "ARCHIVED" });
  await editor.save({ ...form, color: "Azul" });
  const loaded = await tab.conflict.loadInspectionConflict(tab.vistoria, inspection, { ...form, color: "Azul" });
  expect(loaded).toMatchObject({ status: "review", review: { editable: false } });
  if (loaded.status !== "review") throw new Error();
  expect(editor.adopt(loaded.review.current)).toBe(false);
  expect(editor.save({ ...form, color: "Azul" })).toBeNull();
});

it("falha ao buscar (500): os dados locais ficam, e buscar de novo funciona", async () => {
  const { tab, row } = await withInspection();
  const { inspection, editor, form } = await tab.open(row.id);
  const mine = Object.freeze({ ...form, color: "Azul" });
  changeElsewhere(row, { color: "Verde" });
  await editor.save(mine);
  tab.server.state.failing = true;
  expect(await tab.conflict.loadInspectionConflict(tab.vistoria, inspection, mine)).toMatchObject({ status: "failed", sessionEnded: false });
  expect(editor.save(mine)).toBeNull();
  tab.server.state.failing = false;
  expect(await tab.conflict.loadInspectionConflict(tab.vistoria, inspection, mine)).toMatchObject({ status: "review", review: { conflicts: [{ field: "color", mine: "Azul" }] } });
  expect(tab.patches).toHaveLength(1);
});

describe.each(["troca de empresa", "logout", "outra conta"])("%s durante a busca da versão atual", (how) => {
  it("a resposta é descartada, sem dado da vistoria, e nada é enviado", async () => {
    const { tab, row } = await withInspection();
    const { inspection, editor, form } = await tab.open(row.id);
    const mine = { ...form, color: "Azul" };
    changeElsewhere(row, { color: "Verde" });
    await editor.save(mine);
    let release!: () => void;
    const answered = new Promise<void>((resolve) => (release = resolve));
    tab.net.afterGet = () => answered;
    const pending = tab.conflict.loadInspectionConflict(tab.vistoria, inspection, mine);
    await vi.waitFor(() => expect(tab.gets).toHaveLength(2));
    if (how === "troca de empresa") {
      await tab.actions.switchTenant(tab.server.tenants.Y);
      await tab.identify();
    } else {
      await tab.actions.logout();
      if (how === "outra conta") await tab.login("b@x.test");
    }
    release();
    const loaded = await pending;
    expect(loaded).toMatchObject({ status: "failed", sessionEnded: true });
    expect(JSON.stringify(loaded)).not.toMatch(/Verde|Sigilosa|ABC1D23/);
    expect(editor.save(mine)).toBeNull();
    expect(tab.patches).toHaveLength(1);
    expect(row).toMatchObject({ color: "Verde", row_version: 2 });
  });
});

it("isolamento: com a sessão em outra empresa, a vistoria da anterior não é encontrada nem comparada", async () => {
  const { tab, row } = await withInspection();
  const { inspection, editor, form } = await tab.open(row.id);
  changeElsewhere(row, { color: "Verde" });
  await editor.save({ ...form, color: "Azul" });
  await tab.actions.switchTenant(tab.server.tenants.Y);
  await tab.identify();
  const loaded = await tab.conflict.loadInspectionConflict(tab.vistoria, inspection, { ...form, color: "Azul" });
  expect(loaded).toEqual({ status: "failed", message: expect.stringContaining("não foi encontrada"), sessionEnded: false });
  expect(JSON.stringify(loaded)).not.toMatch(/Verde|Sigilosa/);
});

it("dados pessoais: fora do armazenamento, do console e do log do servidor", async () => {
  const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
  const { tab, row } = await withInspection();
  const { inspection, editor, form } = await tab.open(row.id);
  const mine = { ...form, clientName: "Bia Reservada" };
  changeElsewhere(row, { client_name: "Carla Secreta" });
  await editor.save(mine);
  const loaded = await tab.conflict.loadInspectionConflict(tab.vistoria, inspection, mine);
  if (loaded.status !== "review") throw new Error();
  const resolved = tab.conflict.resolveInspectionConflict(loaded.review, { clientName: "mine" });
  if (!resolved.ok) throw new Error();
  editor.adopt(resolved.current);
  await editor.save(resolved.values);
  const stored = JSON.stringify([...disk]) + JSON.stringify((await idb.databases()).map(({ name }) => idb.dump(name!)));
  const printed = JSON.stringify(spies.map((spy) => spy.mock.calls));
  vi.restoreAllMocks();
  const logs = tab.server.logs.join("");
  expect(logs).toContain("request completed");
  for (const value of [...Object.values(PERSONAL), "Bia Reservada", "Carla Secreta"]) for (const text of [stored, printed, logs]) expect(text).not.toContain(value);
});
