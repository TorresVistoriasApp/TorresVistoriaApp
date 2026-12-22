import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  checkChecklistCompletion,
  checklistQueryOptions,
  createChecklistEditor,
  hasUnsavedChecklist,
  summarizeChecklistAnswers,
  summarizeChecklistState,
  type ChecklistAnswer,
  type ChecklistItemState,
} from "@/app/torres/torres-inspection-checklist";
import { ChecklistBlockView, ChecklistItemView, ChecklistNoticeView, ChecklistSummaryView, InspectionChecklistCard } from "@/app/torres/torres-inspection-checklist-page";
import { TorresApiError, type TorresChecklist, type TorresChecklistItem, type TorresChecklistItemInput, type TorresSavedChecklistItem } from "@/infra/torres-api";
import type { TorresApiErrorInit } from "@/infra/torres-api/errors";
import { CHECKLIST_CATALOG as LEGACY_CATALOG } from "@/modules/torres-vistoria/domain/checklist/checklist-catalog";
import { CHECKLIST_CATALOG as SERVER_CATALOG } from "../../../../server/src/modules/vistoria/checklist/checklist-catalog";
import { summarizeChecklist as serverSummarize, type ChecklistStatus } from "../../../../server/src/modules/vistoria/checklist/checklist-input";

/** P1.6.5 — checklist da vistoria: editor (sem React), regras, paridade com o backend e as partes da tela. */

const ID = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const A = { category: "ESTRUTURA", name: "Longarina dianteira" };
const B = { category: "ESTRUTURA", name: "Longarina traseira" };
const item = (name: string, overrides: Partial<TorresChecklistItem> = {}): TorresChecklistItem => ({ name, criteria: "Critério.", status: "PENDENTE", notes: null, rowVersion: 0, updatedAt: null, ...overrides });
const checklist = (overrides: Partial<TorresChecklist> = {}): TorresChecklist => ({
  inspectionId: ID,
  editable: true,
  categories: [{ key: "ESTRUTURA", label: "Estrutura e Longarinas", description: "Integridade.", items: [item(A.name), item(B.name)] }],
  summary: { total: 2, pending: 2, conforme: 0, naoConforme: 0, naoAplicavel: 0, missingNotes: 0, complete: false },
  ...overrides,
});
const failure = (init: Partial<TorresApiErrorInit>) => new TorresApiError({ kind: "http", status: null, code: "TESTE", path: "/vistoria/inspections", ...init });

/** API falsa: guarda as respostas como o servidor (versão por item) e deixa o teste decidir falhas e atrasos. */
function fakeApi(start = checklist()) {
  const server = new Map(start.categories.flatMap((category) => category.items.map((entry) => [`${category.key}::${entry.name}`, entry] as const)));
  const calls: TorresChecklistItemInput[] = [];
  const next: Array<() => Promise<TorresSavedChecklistItem>> = [];
  const save = async (input: TorresChecklistItemInput): Promise<TorresSavedChecklistItem> => {
    const key = `${input.category}::${input.itemName}`;
    const current = server.get(key)!;
    if (current.rowVersion !== input.rowVersion) throw failure({ status: 409, code: "CHECKLIST_ITEM_VERSION_CONFLICT" });
    const saved = { ...current, status: input.status, notes: input.notes, rowVersion: current.rowVersion + 1, updatedAt: "2026-12-22T10:00:00.000Z" };
    server.set(key, saved);
    return { category: input.category, item: saved, summary: start.summary };
  };
  const api = {
    saveChecklistItem: vi.fn(async (_id: string, input: TorresChecklistItemInput) => {
      calls.push(input);
      const custom = next.shift();
      return custom ? custom() : save(input);
    }),
    getInspectionChecklist: vi.fn(async () => ({
      ...start,
      categories: start.categories.map((category) => ({ ...category, items: category.items.map((entry) => server.get(`${category.key}::${entry.name}`)!) })),
    })),
  };
  /** Outra operação grava o item direto no "servidor". */
  const elsewhere = (name: string, answer: ChecklistAnswer) => {
    const key = `ESTRUTURA::${name}`;
    const current = server.get(key)!;
    server.set(key, { ...current, ...answer, rowVersion: current.rowVersion + 1 });
  };
  return { api, calls, next, server, elsewhere, save };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const stateOf = (editor: ReturnType<typeof createChecklistEditor>, name: string) =>
  editor.getState().categories[0]!.items.find((entry) => entry.name === name)!;

describe("paridade com o backend", () => {
  it("o catálogo do backend é o do legado: mesmas categorias, itens e critérios, na mesma ordem", () => {
    const shape = (catalog: ReadonlyArray<{ key: string; label: string; description: string; items: ReadonlyArray<{ name: string; criteria: string }> }>) =>
      catalog.map(({ key, label, description, items }) => ({ key, label, description, items: items.map(({ name, criteria }) => ({ name, criteria })) }));
    expect(shape(SERVER_CATALOG)).toEqual(shape(LEGACY_CATALOG));
  });

  it("resumo e conclusão: mesma regra no frontend e no backend", () => {
    const statuses: ChecklistStatus[] = ["PENDENTE", "CONFORME", "NAO_CONFORME", "NA"];
    const samples: ChecklistAnswer[][] = [
      [],
      statuses.map((status) => ({ status, notes: null })),
      [{ status: "NAO_CONFORME", notes: " " }, { status: "NAO_CONFORME", notes: "Trincada" }, { status: "CONFORME", notes: null }],
      [{ status: "CONFORME", notes: null }, { status: "NA", notes: "x" }],
    ];
    for (const answers of samples) expect(summarizeChecklistAnswers(answers)).toEqual(serverSummarize(answers));
  });

  it("consulta: chave só com o id (nunca a empresa), sem repetição automática", async () => {
    const getInspectionChecklist = vi.fn(async () => checklist());
    const options = checklistQueryOptions({ getInspectionChecklist }, ID);
    expect(options.queryKey).toEqual(["torres", "vistoria", "inspections", "checklist", ID]);
    expect(options.retry).toBe(false);
    const signal = new AbortController().signal;
    await options.queryFn({ signal });
    expect(getInspectionChecklist).toHaveBeenCalledWith(ID, { signal });
  });
});

describe("editor", () => {
  it("cada escolha salva só aquele item, com a versão do item; o confirmado passa a valer", async () => {
    const { api, calls } = fakeApi();
    const editor = createChecklistEditor(api, checklist());
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    expect(stateOf(editor, A.name)).toMatchObject({ sending: true, local: { status: "CONFORME" } });
    expect(hasUnsavedChecklist(editor.getState())).toBe(true);
    await settle();
    expect(calls).toEqual([{ category: "ESTRUTURA", itemName: A.name, status: "CONFORME", notes: null, rowVersion: 0 }]);
    expect(stateOf(editor, A.name)).toMatchObject({ sending: false, local: null, problem: null, saved: { status: "CONFORME", rowVersion: 1 } });
    expect(stateOf(editor, B.name).saved.rowVersion).toBe(0);
    expect(hasUnsavedChecklist(editor.getState())).toBe(false);
  });

  it("mudanças durante o envio: uma de cada vez por item, e a última sai sobre a versão recém-confirmada", async () => {
    const { api, calls, next, save } = fakeApi();
    let release!: () => void;
    next.push(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return save(calls[0]!);
    });
    const editor = createChecklistEditor(api, checklist());
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    editor.edit(A.category, A.name, { status: "NA", notes: null });
    editor.edit(A.category, A.name, { status: "NAO_CONFORME", notes: "Amassada" });
    expect(calls).toHaveLength(1);
    release();
    await settle();
    await settle();
    expect(calls.map((call) => [call.status, call.rowVersion])).toEqual([
      ["CONFORME", 0],
      ["NAO_CONFORME", 1],
    ]);
    expect(stateOf(editor, A.name)).toMatchObject({ local: null, saved: { status: "NAO_CONFORME", notes: "Amassada", rowVersion: 2 } });
  });

  it("observação digitada não sai até sair do campo; vazia vira null; igual ao salvo não envia", async () => {
    const { api, calls } = fakeApi();
    const editor = createChecklistEditor(api, checklist());
    editor.edit(A.category, A.name, { status: "NA", notes: null });
    await settle();
    editor.edit(A.category, A.name, { status: "NA", notes: "  Sem acesso  " }, { send: false });
    expect(calls).toHaveLength(1);
    expect(hasUnsavedChecklist(editor.getState())).toBe(true);
    editor.commit(A.category, A.name);
    await settle();
    expect(calls[1]).toMatchObject({ notes: "Sem acesso", rowVersion: 1 });
    editor.edit(A.category, A.name, { status: "NA", notes: "Sem acesso\r\n" }, { send: false });
    editor.commit(A.category, A.name);
    await settle();
    expect(calls).toHaveLength(2);
    expect(stateOf(editor, A.name).local).toBeNull();
  });

  it("409 do item: busca a versão atual; diferente → conflito, nada sobrescrito, e a pessoa decide", async () => {
    const { api, calls, elsewhere, server } = fakeApi();
    const editor = createChecklistEditor(api, checklist());
    elsewhere(A.name, { status: "NA", notes: "Outra pessoa" });
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    await settle();
    await settle();
    expect(api.getInspectionChecklist).toHaveBeenCalledTimes(1);
    expect(stateOf(editor, A.name)).toMatchObject({ problem: { kind: "conflict", current: { status: "NA", notes: "Outra pessoa", rowVersion: 1 } }, local: { status: "CONFORME" }, sending: false });
    expect(server.get(`ESTRUTURA::${A.name}`)).toMatchObject({ status: "NA", rowVersion: 1 });
    // Sem decisão, nenhuma nova mudança sai.
    editor.edit(A.category, A.name, { status: "CONFORME", notes: "Conferido" });
    await settle();
    expect(calls).toHaveLength(1);
    expect(checkChecklistCompletion(editor.getState())).toEqual({ ok: false, reason: "unsaved" });

    editor.keepMine(A.category, A.name);
    await settle();
    expect(calls.at(-1)).toMatchObject({ status: "CONFORME", notes: "Conferido", rowVersion: 1 });
    expect(stateOf(editor, A.name)).toMatchObject({ problem: null, local: null, saved: { rowVersion: 2 } });
  });

  it("conflito → usar a do servidor: a resposta local sai, nada é enviado", async () => {
    const { api, calls, elsewhere } = fakeApi();
    const editor = createChecklistEditor(api, checklist());
    elsewhere(A.name, { status: "NA", notes: null });
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    await settle();
    await settle();
    editor.useServer(A.category, A.name);
    expect(stateOf(editor, A.name)).toMatchObject({ local: null, problem: null, saved: { status: "NA", rowVersion: 1 } });
    expect(calls).toHaveLength(1);
  });

  it("409 com o mesmo valor (a tentativa anterior gravou): resolvido sem pergunta", async () => {
    const { api, elsewhere } = fakeApi();
    const editor = createChecklistEditor(api, checklist());
    elsewhere(A.name, { status: "CONFORME", notes: null });
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    await settle();
    await settle();
    expect(stateOf(editor, A.name)).toMatchObject({ problem: null, local: null, saved: { rowVersion: 1 } });
  });

  it.each([
    ["rede", failure({ kind: "network" }), "failed", /comunicar/],
    ["500", failure({ kind: "server", status: 500 }), "failed", /não confirmou/],
    ["503", failure({ kind: "unavailable", status: 503 }), "failed", /indisponível/],
    ["400", failure({ kind: "validation", status: 400 }), "refused", /recusou/],
    ["403", failure({ kind: "forbidden", status: 403 }), "refused", /acesso/],
    ["erro desconhecido", new Error("x"), "failed", /não confirmou/],
  ])("%s: a resposta fica na tela e dá para tentar de novo (nunca sozinho)", async (_label, error, kind, text) => {
    const { api, calls, next } = fakeApi();
    next.push(async () => Promise.reject(error));
    const editor = createChecklistEditor(api, checklist());
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    await settle();
    expect(stateOf(editor, A.name)).toMatchObject({ problem: { kind, message: expect.stringMatching(text) }, local: { status: "CONFORME" } });
    expect(JSON.stringify(editor.getState())).not.toMatch(/TESTE/);
    expect(calls).toHaveLength(1);
    editor.retry(A.category, A.name);
    await settle();
    expect(calls).toHaveLength(2);
    expect(stateOf(editor, A.name)).toMatchObject({ problem: null, saved: { status: "CONFORME" } });
  });

  it.each([
    ["não é mais rascunho", failure({ status: 409, code: "INSPECTION_INVALID_STATE" }), "not_draft"],
    ["404", failure({ kind: "not_found", status: 404 }), "not_found"],
    ["sessão encerrada", failure({ kind: "unauthorized", status: 401 }), "session"],
    ["sessão de outra aba", failure({ kind: "session_changed" }), "session"],
  ])("%s: tudo para, a resposta local fica, e nada mais sai", async (_label, error, reason) => {
    const { api, calls, next } = fakeApi();
    next.push(async () => Promise.reject(error));
    const editor = createChecklistEditor(api, checklist());
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    await settle();
    expect(editor.getState().blocked).toMatchObject({ reason });
    editor.edit(B.category, B.name, { status: "NA", notes: null });
    editor.retry(A.category, A.name);
    await settle();
    expect(calls).toHaveLength(1);
    expect(stateOf(editor, A.name).local).toMatchObject({ status: "CONFORME" });
  });

  it("checklist só para consulta: nada é editado nem enviado", async () => {
    const { api, calls } = fakeApi();
    const editor = createChecklistEditor(api, checklist({ editable: false }));
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    await settle();
    expect(calls).toEqual([]);
    expect(stateOf(editor, A.name).local).toBeNull();
  });

  it("depois de descartado, respostas atrasadas não mudam nada", async () => {
    const { api, next, save, calls } = fakeApi();
    let release!: () => void;
    next.push(async () => {
      await new Promise<void>((resolve) => (release = resolve));
      return save(calls[0]!);
    });
    const editor = createChecklistEditor(api, checklist());
    const listener = vi.fn();
    editor.subscribe(listener);
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    const before = editor.getState();
    listener.mockClear();
    editor.dispose();
    release();
    await settle();
    expect(editor.getState()).toBe(before);
    expect(listener).not.toHaveBeenCalled();
  });

  it("descartado e reativado (StrictMode do React em desenvolvimento): volta a enviar", async () => {
    const { api, calls } = fakeApi();
    const editor = createChecklistEditor(api, checklist());
    editor.dispose();
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    expect(calls).toEqual([]);
    editor.resume();
    editor.edit(A.category, A.name, { status: "CONFORME", notes: null });
    await settle();
    expect(calls).toHaveLength(1);
    expect(stateOf(editor, A.name).saved.status).toBe("CONFORME");
  });

  it("conclusão: exige tudo salvo, nenhum pendente e observação em todo apontamento", async () => {
    const { api } = fakeApi();
    const editor = createChecklistEditor(api, checklist());
    expect(checkChecklistCompletion(editor.getState())).toEqual({ ok: false, reason: "incomplete", pending: 2, missingNotes: 0 });
    editor.edit(A.category, A.name, { status: "NAO_CONFORME", notes: null });
    editor.edit(B.category, B.name, { status: "CONFORME", notes: null });
    await settle();
    expect(checkChecklistCompletion(editor.getState())).toEqual({ ok: false, reason: "incomplete", pending: 0, missingNotes: 1 });
    editor.edit(A.category, A.name, { status: "NAO_CONFORME", notes: "Soldada" });
    await settle();
    expect(checkChecklistCompletion(editor.getState())).toEqual({ ok: true });
    expect(summarizeChecklistState(editor.getState())).toMatchObject({ conforme: 1, naoConforme: 1, complete: true });
  });
});

describe("tela", () => {
  const stateItem = (overrides: Partial<ChecklistItemState> = {}): ChecklistItemState => ({
    category: A.category,
    name: A.name,
    criteria: "Sem deformação.",
    saved: item(A.name),
    local: null,
    sending: false,
    problem: null,
    ...overrides,
  });
  const editorStub = { edit: vi.fn(), commit: vi.fn(), keepMine: vi.fn(), useServer: vi.fn(), retry: vi.fn() };
  const render = (props: { item: ChecklistItemState; disabled?: boolean }) =>
    renderToStaticMarkup(createElement(ChecklistItemView, { disabled: false, editor: editorStub, ...props }));

  it("item: nome, critério, status e as três escolhas do legado", () => {
    const markup = render({ item: stateItem() });
    for (const text of ["Longarina dianteira", "Sem deformação.", "Pendente", "Aprovado", "Apontamento", "N/A"]) expect(markup).toContain(text);
    expect(markup).not.toContain("Voltar para pendente");
  });

  it("apontamento sem observação: opções do item e aviso de que falta", () => {
    const markup = render({ item: stateItem({ saved: item(A.name, { status: "NAO_CONFORME", rowVersion: 1 }) }) });
    expect(markup).toContain("Aprovado com Apontamentos");
    expect(markup).toContain("Informe o apontamento identificado.");
    expect(markup).toContain("Voltar para pendente");
  });

  it("salvando, falha com nova tentativa e conflito com as duas escolhas", () => {
    expect(render({ item: stateItem({ sending: true }) })).toContain("Salvando…");
    const failed = render({ item: stateItem({ local: { status: "CONFORME", notes: null }, problem: { kind: "failed", message: "Falhou." } }) });
    expect(failed).toMatch(/Falhou\.[\s\S]*Tentar de novo/);
    const conflict = render({ item: stateItem({ local: { status: "CONFORME", notes: null }, problem: { kind: "conflict", current: item(A.name, { status: "NA", notes: "Outra", rowVersion: 2 }) } }) });
    for (const text of ["Este item foi alterado em outro lugar", "Valor atual: Não Avaliado — Outra", "Manter minha resposta", "Usar a do servidor"]) expect(conflict).toContain(text);
  });

  it("só para consulta: controles desligados", () => {
    expect(render({ item: stateItem(), disabled: true }).match(/disabled=""/g)!.length).toBeGreaterThanOrEqual(3);
  });

  it("resumo, avisos de conclusão e bloqueio", () => {
    const summary = renderToStaticMarkup(createElement(ChecklistSummaryView, { summary: summarizeChecklistAnswers([{ status: "CONFORME", notes: null }, { status: "PENDENTE", notes: null }]), unsaved: true }));
    expect(summary).toContain("1 de 2 itens avaliados");
    expect(summary).toContain("há respostas não salvas");
    const incomplete = renderToStaticMarkup(createElement(ChecklistNoticeView, { notice: { kind: "incomplete", pending: 3, missingNotes: 1 } }));
    expect(incomplete).toMatch(/3 itens pendentes[\s\S]*1 item com apontamento precisa de observação/);
    expect(renderToStaticMarkup(createElement(ChecklistNoticeView, { notice: { kind: "unsaved" } }))).toContain("Há respostas ainda não salvas");
    const block = renderToStaticMarkup(createElement(ChecklistBlockView, { block: { reason: "session", message: "Sessão." }, onSession: vi.fn() }));
    expect(block).toMatch(/Sessão\.[\s\S]*será descartado ao verificar[\s\S]*Verificar minha sessão/);
  });

  it("cartão do detalhe: resumo e caminho; consulta quando não é rascunho", async () => {
    const { MemoryRouter } = await import("react-router-dom");
    const card = (data: TorresChecklist | undefined, error: unknown = null) =>
      renderToStaticMarkup(createElement(MemoryRouter, null, createElement(InspectionChecklistCard, { inspectionId: ID, checklist: data, error, onRetry: vi.fn() })));
    expect(card(undefined)).toContain("Carregando checklist…");
    expect(card(checklist())).toMatch(/0 de 2 itens avaliados[\s\S]*2 pendentes[\s\S]*Preencher checklist/);
    expect(card(checklist({ editable: false }))).toContain("Ver checklist");
    expect(card(checklist({ summary: { total: 2, pending: 0, conforme: 2, naoConforme: 0, naoAplicavel: 0, missingNotes: 0, complete: true } }))).toContain("checklist completo");
    expect(card(undefined, new Error("x"))).toContain("Não foi possível carregar o checklist.");
  });
});
