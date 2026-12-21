import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  describeConflictValue,
  loadInspectionConflict,
  pendingConflicts,
  resolveInspectionConflict,
  reviewInspectionConflict,
  type InspectionConflictReview,
} from "@/app/torres/torres-inspection-conflict";
import { createInspectionEditor } from "@/app/torres/torres-inspection-edit";
import { InspectionConflictPanel, InspectionEditNoticeView, type InspectionConflictState } from "@/app/torres/torres-inspection-edit-page";
import { prepareInspectionEdit, toInspectionForm, type InspectionFormValues } from "@/app/torres/torres-inspection-form";
import { TorresApiError, type TorresApiErrorKind, type TorresInspection, type TorresInspectionUpdate } from "@/infra/torres-api";

/** P1.6.4.5 — comparação, decisões, nova base do editor e painel de conflito (react-dom/server; interação no navegador). */

const ACCOUNT = "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c";
const TYPE = "00000000-0000-4000-8000-000000000001";
const ORIGINAL: TorresInspection = {
  id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b",
  number: 7,
  status: "DRAFT",
  inspectionTypeId: null,
  responsibleAccountId: ACCOUNT,
  createdByAccountId: ACCOUNT,
  inspectionDate: "2026-12-01",
  inspectionTime: "09:30:00",
  location: "Pátio 2",
  clientName: "Ana",
  clientDocument: "12345678909",
  clientPhone: null,
  clientEmail: null,
  plate: "ABC1D23",
  chassis: null,
  renavam: null,
  brand: "Fiat",
  model: "Argo",
  version: null,
  color: "Prata",
  fuel: null,
  manufactureYear: null,
  modelYear: null,
  mileage: 0,
  situation: null,
  rowVersion: 3,
  createdAt: "2026-12-08T15:00:00.000Z",
  updatedAt: "2026-12-09T15:00:00.000Z",
};
const FORM = toInspectionForm(ORIGINAL);
const server = (changes: Partial<TorresInspection>): TorresInspection => ({ ...ORIGINAL, rowVersion: 4, ...changes });
const local = (changes: Partial<InspectionFormValues>): InspectionFormValues => ({ ...FORM, ...changes });
const review = (mine: Partial<InspectionFormValues>, theirs: Partial<TorresInspection>) => reviewInspectionConflict(ORIGINAL, local(mine), server(theirs));
const apiError = (kind: TorresApiErrorKind, status: number | null = null) => new TorresApiError({ kind, status, code: "TESTE", path: "/vistoria/inspections" });

describe("comparação das três versões", () => {
  it("mudou só aqui: fica o digitado, sem pergunta", () => {
    const result = review({ model: "Pulse" }, {});
    expect(result).toMatchObject({ conflicts: [], updatedFromServer: [], editable: true });
    expect(result.values.model).toBe("Pulse");
  });

  it("mudou só no servidor: vale o do servidor, sem pergunta", () => {
    const result = review({}, { brand: "VW", mileage: 120 });
    expect(result).toMatchObject({ conflicts: [], updatedFromServer: ["brand", "mileage"] });
    expect(result.values).toMatchObject({ brand: "VW", mileage: "120" });
  });

  it("mudou nos dois lados para o mesmo valor (mesmo com escrita diferente): resolvido", () => {
    const result = review({ plate: "xyz-9a88", color: "Azul" }, { plate: "XYZ9A88", color: "Azul" });
    expect(result.conflicts).toEqual([]);
    expect(prepareInspectionEdit(result.current, result.values)).toEqual({ ok: false, reason: "unchanged" });
  });

  it("mudou nos dois lados para valores diferentes: conflito com os dois textos; vários de uma vez", () => {
    const result = review({ color: "Azul", clientName: "Bia", mileage: "" }, { color: "Verde", clientName: "Carla", mileage: 50, brand: "VW" });
    expect(result.conflicts).toEqual([
      { field: "clientName", mine: "Bia", current: "Carla" },
      { field: "color", mine: "Azul", current: "Verde" },
      { field: "mileage", mine: "", current: "50" },
    ]);
    expect(result.updatedFromServer).toEqual(["brand"]);
  });

  it("as entradas não são alteradas", () => {
    const mine = Object.freeze(local({ color: "Azul" }));
    const current = Object.freeze(server({ color: "Verde" }));
    reviewInspectionConflict(Object.freeze({ ...ORIGINAL }), mine, current);
    expect(mine.color).toBe("Azul");
  });
});

describe("decisões", () => {
  const conflicted = () => review({ color: "Azul", clientName: "Bia", model: "Pulse" }, { color: "Verde", clientName: "Carla", brand: "VW", rowVersion: 9 });

  it("sem todas as decisões, nada é resolvido nem escolhido sozinho", () => {
    const result = conflicted();
    expect(resolveInspectionConflict(result, {})).toEqual({ ok: false, reason: "pending", pending: ["clientName", "color"] });
    expect(resolveInspectionConflict(result, { color: "mine" })).toEqual({ ok: false, reason: "pending", pending: ["clientName"] });
    expect(pendingConflicts(result, { color: "mine", clientName: "server" })).toEqual([]);
  });

  it("manter a minha e usar a do servidor; o resto como decidido acima, sobre a versão mais recente", () => {
    const resolved = resolveInspectionConflict(conflicted(), { color: "server", clientName: "mine" });
    expect(resolved).toMatchObject({ ok: true, values: { color: "Verde", clientName: "Bia", model: "Pulse", brand: "VW" } });
    if (!resolved.ok) throw new Error();
    expect(prepareInspectionEdit(resolved.current, resolved.values)).toEqual({ ok: true, rowVersion: 9, changes: { clientName: "Bia", model: "Pulse" } });
  });

  it("não é mais rascunho: não há o que resolver", () => {
    expect(resolveInspectionConflict(review({ color: "Azul" }, { status: "ARCHIVED" }), {})).toEqual({ ok: false, reason: "not_editable" });
  });

  it("valores mostrados pelo nome e sem código", () => {
    const names = new Map([[TYPE, "Cautelar"]]);
    expect(describeConflictValue("inspectionTypeId", TYPE, names)).toBe("Cautelar");
    expect(describeConflictValue("inspectionTypeId", "00000000-0000-4000-8000-000000000999", names)).toMatch(/^Tipo sem nome disponível/);
    expect(describeConflictValue("situation", "LEILAO", names)).toBe("Leilão");
    expect(describeConflictValue("inspectionDate", "2026-12-01", names)).toBe("01/12/2026");
    expect(describeConflictValue("inspectionTime", "09:30:00", names)).toBe("09:30");
    expect(describeConflictValue("color", " ", names)).toBe("Vazio");
  });
});

describe("busca da versão atual", () => {
  it("compara com o que veio do servidor, pelo id aberto; repassa o sinal", async () => {
    const api = { getInspection: vi.fn(async () => server({ color: "Verde" })) };
    const signal = new AbortController().signal;
    const loaded = await loadInspectionConflict(api, ORIGINAL, local({ color: "Azul" }), signal);
    expect(api.getInspection).toHaveBeenCalledWith(ORIGINAL.id, { signal });
    expect(loaded).toMatchObject({ status: "review", review: { conflicts: [{ field: "color" }] } });
  });

  it.each([
    ["rede", apiError("network"), false, /Verifique sua conexão/],
    ["503", apiError("unavailable", 503), false, /indisponível/],
    ["500", apiError("server", 500), false, /Tente novamente/],
    ["404", apiError("not_found", 404), false, /não foi encontrada/],
    ["401", apiError("unauthorized", 401), true, /sessão terminou/],
    ["sessão de outra aba", apiError("session_changed"), true, /sessão terminou/],
    ["outra vistoria na resposta", new Error("Vistoria diferente da pedida."), false, /Tente novamente/],
  ])("%s: falha explicada, os dados locais citados como preservados, sem código técnico", async (_label, error, sessionEnded, text) => {
    const loaded = await loadInspectionConflict({ getInspection: async () => Promise.reject(error) }, ORIGINAL, local({ clientName: "Bia" }));
    expect(loaded).toEqual({ status: "failed", message: expect.stringMatching(text), sessionEnded });
    if (loaded.status === "failed") expect(loaded.message).toMatch(/O que você digitou continua nesta tela\.$/);
    expect(JSON.stringify(loaded)).not.toMatch(/TESTE|Bia/);
  });

  it("vistoria diferente da aberta: recusada", async () => {
    const other = { ...server({}), id: "00000000-0000-4000-8000-000000000123" };
    await expect(loadInspectionConflict({ getInspection: async () => other }, ORIGINAL, FORM)).rejects.toThrow(TypeError);
  });
});

describe("editor depois do conflito", () => {
  const conflict = () => Object.assign(apiError("http", 409), { code: "INSPECTION_VERSION_CONFLICT" });
  function setup() {
    const responses: Array<(input: TorresInspectionUpdate) => Promise<TorresInspection>> = [async () => Promise.reject(conflict())];
    const api = { updateInspection: vi.fn(async (_id: string, input: TorresInspectionUpdate) => responses.shift()!(input)) };
    return { api, responses, editor: createInspectionEditor(api, ORIGINAL) };
  }

  it("só a ação explícita libera; o próximo envio usa a versão adotada; nada sai sozinho", async () => {
    const { api, responses, editor } = setup();
    await editor.save(local({ color: "Azul" }));
    expect(editor.save(local({ color: "Azul" }))).toBeNull();
    const current = server({ color: "Verde", rowVersion: 5 });
    expect(editor.adopt(current)).toBe(true);
    expect(api.updateInspection).toHaveBeenCalledTimes(1);
    responses.push(async ({ rowVersion, ...changes }) => ({ ...current, ...changes, rowVersion: rowVersion + 1 }));
    expect(await editor.save(local({ color: "Azul" }))).toMatchObject({ status: "saved", inspection: { rowVersion: 6 } });
    expect(api.updateInspection).toHaveBeenLastCalledWith(ORIGINAL.id, { rowVersion: 5, color: "Azul" });
  });

  it("novo 409 depois da resolução: tranca de novo, e o ciclo se repete", async () => {
    const { responses, editor } = setup();
    await editor.save(local({ color: "Azul" }));
    editor.adopt(server({ rowVersion: 5 }));
    responses.push(async () => Promise.reject(conflict()));
    expect(await editor.save(local({ color: "Azul" }))).toEqual({ status: "conflict", reason: "changed", unconfirmed: false });
    expect(editor.save(local({ color: "Azul" }))).toBeNull();
    expect(editor.adopt(server({ rowVersion: 6 }))).toBe(true);
    expect(editor.original().rowVersion).toBe(6);
  });

  it.each([
    ["outra vistoria", { ...server({}), id: "00000000-0000-4000-8000-000000000123" }],
    ["não é mais rascunho", server({ status: "ARCHIVED" })],
    ["versão que não é mais nova", server({ rowVersion: 3 })],
  ])("recusa adotar %s, sem mudar nada", async (_label, current) => {
    const { editor } = setup();
    await editor.save(local({ color: "Azul" }));
    expect(editor.adopt(current)).toBe(false);
    expect(editor.original()).toBe(ORIGINAL);
    expect(editor.save(local({ color: "Azul" }))).toBeNull();
  });

  it("com envio em andamento, não adota", () => {
    const api = { updateInspection: vi.fn(() => new Promise<TorresInspection>(() => undefined)) };
    const editor = createInspectionEditor(api, ORIGINAL);
    void editor.save(local({ color: "Azul" }));
    expect(editor.adopt(server({ rowVersion: 9 }))).toBe(false);
  });
});

describe("tela", () => {
  const conflicted = (): InspectionConflictReview => review({ color: "Azul", clientName: "Bia", model: "Pulse" }, { color: "Verde", clientName: "Carla", brand: "VW" });
  const render = (state: InspectionConflictState | null) =>
    renderToStaticMarkup(
      createElement(InspectionConflictPanel, { state, typeNames: new Map(), onChoose: vi.fn(), onApply: vi.fn(), onRetry: vi.fn(), onOpenCurrent: vi.fn(), onSession: vi.fn() }),
    );
  const applyButton = (markup: string) => /<button[^>]*>Aplicar ao formulário<\/button>/.exec(markup)![0];

  it("conflitos com os dois valores; aplicar travado até decidir tudo; campos sem conflito sem diferença exibida", () => {
    const markup = render({ phase: "review", review: conflicted(), choices: {} });
    for (const text of ["Nome do cliente", "Cor", "Manter minha alteração", "Usar o valor atual do servidor", "Bia", "Carla", "Azul", "Verde", "Falta decidir 2 campos."]) {
      expect(markup).toContain(text);
    }
    expect(markup).toContain("Atualizados com a versão atual, sem conflito: Marca.");
    expect(markup).not.toMatch(/Pulse|VW|Fiat|Argo|checked=""/);
    expect(applyButton(markup)).toContain('disabled=""');
  });

  it("uma decisão falta; depois, todos resolvidos e aplicar liberado", () => {
    expect(render({ phase: "review", review: conflicted(), choices: { color: "mine" } })).toContain("Falta decidir 1 campo.");
    const done = render({ phase: "review", review: conflicted(), choices: { color: "mine", clientName: "server" } });
    expect(done).toContain("Todos os conflitos foram resolvidos.");
    expect(done.match(/checked=""/g)).toHaveLength(2);
    expect(applyButton(done)).not.toContain("disabled=\"\"");
    expect(done).toContain("Para enviar, clique depois em Salvar alterações.");
  });

  it("carregando, falha (com nova busca ou verificação de sessão) e vistoria que não é mais rascunho", () => {
    expect(render({ phase: "loading" })).toContain("Buscando a versão atual…");
    expect(render({ phase: "failed", message: "Falhou.", sessionEnded: false })).toMatch(/Falhou\.[\s\S]*Buscar de novo/);
    expect(render({ phase: "failed", message: "Falhou.", sessionEnded: true })).toContain("Verificar minha sessão");
    const archived = render({ phase: "review", review: review({ color: "Azul" }, { status: "ARCHIVED" }), choices: {} });
    expect(archived).toContain("Esta vistoria não é mais um rascunho");
    expect(archived).not.toContain("Aplicar ao formulário");
    expect(render(null)).toBe("");
  });

  it("aviso do 409: oferece buscar a versão atual só quando há o que reconciliar; depois de aplicar, lembra de salvar", () => {
    const notice = (props: object) =>
      renderToStaticMarkup(createElement(InspectionEditNoticeView, { onOpenCurrent: vi.fn(), onSession: vi.fn(), notice: { status: "conflict", reason: "changed", unconfirmed: false }, ...props }));
    expect(notice({ onFetchCurrent: vi.fn() })).toContain("Buscar a versão atual");
    expect(notice({})).not.toContain("Buscar a versão atual");
    expect(notice({ onFetchCurrent: vi.fn(), notice: { status: "conflict", reason: "not_draft", unconfirmed: false } })).not.toContain("Buscar a versão atual");
    expect(notice({ notice: { status: "rebased", pending: true } })).toContain("Nada foi salvo ainda");
    expect(notice({ notice: { status: "rebased", pending: false } })).toContain("Não há alterações para salvar.");
  });
});
