import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { activeInspectionTypesQueryOptions } from "@/app/torres/torres-catalog";
import { createInspectionCreator } from "@/app/torres/torres-inspection-create";
import { InspectionCreateNoticeView, type InspectionCreateNotice } from "@/app/torres/torres-inspection-create-page";
import { TorresInspectionFields, type InspectionTypesState } from "@/app/torres/torres-inspection-fields";
import { emptyInspectionForm } from "@/app/torres/torres-inspection-form";
import { confirmDiscard, registerDiscardGuard } from "@/app/torres/torres-unsaved-changes";
import { TorresApiError, type TorresInspection, type TorresInspectionType } from "@/infra/torres-api";
import type { TorresApiErrorInit } from "@/infra/torres-api/errors";

/** P1.6.4.3 — envio, avisos e campos da criação (react-dom/server; interação no teste de navegador). */

const SAVED = { id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b", number: 7 } as TorresInspection;
const FILLED = { ...emptyInspectionForm(), clientName: "Ana", clientDocument: "123.456.789-09" };
const failure = (init: Partial<TorresApiErrorInit>) => new TorresApiError({ kind: "http", status: null, code: "TESTE", path: "/vistoria/inspections", ...init });
const creatorWith = (createInspection: () => Promise<TorresInspection>) => {
  const api = { createInspection: vi.fn(createInspection) };
  return { api, create: createInspectionCreator(api) };
};

describe("envio", () => {
  it("prepara os dados e devolve a vistoria criada; depois disso não envia mais", async () => {
    const { api, create } = creatorWith(async () => SAVED);
    expect(await create(FILLED)).toEqual({ status: "created", inspection: SAVED });
    expect(api.createInspection).toHaveBeenCalledWith({ clientName: "Ana", clientDocument: "12345678909" });
    expect(create(FILLED)).toBeNull();
    expect(api.createInspection).toHaveBeenCalledTimes(1);
  });

  it("vazio ou inválido não sai, e não tranca o próximo envio", async () => {
    const { api, create } = creatorWith(async () => SAVED);
    expect(await create(emptyInspectionForm())).toEqual({ status: "empty" });
    expect(await create({ ...FILLED, plate: "%" })).toMatchObject({ status: "invalid", errors: { plate: expect.any(String) } });
    expect(api.createInspection).not.toHaveBeenCalled();
    expect(await create(FILLED)).toMatchObject({ status: "created" });
  });

  it("envios simultâneos: só o primeiro sai", async () => {
    let finish!: (inspection: TorresInspection) => void;
    const { api, create } = creatorWith(() => new Promise((resolve) => (finish = resolve)));
    const first = create(FILLED);
    expect([create(FILLED), create(FILLED)]).toEqual([null, null]);
    finish(SAVED);
    expect(await first).toMatchObject({ status: "created" });
    expect(api.createInspection).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["rede", failure({ kind: "network" })],
    ["cancelada", failure({ kind: "aborted" })],
    ["500", failure({ kind: "server", status: 500 })],
    ["502 do proxy", failure({ kind: "server", status: 502 })],
    ["503", failure({ kind: "unavailable", status: 503 })],
    ["201 fora do contrato", failure({ kind: "invalid_response", status: 201 })],
    ["201 depois de a sessão mudar", failure({ kind: "session_changed", status: 201 })],
    ["erro desconhecido", new Error("x")],
  ])("%s: resultado incerto, e nunca há segundo envio", async (_label, error) => {
    const { api, create } = creatorWith(async () => Promise.reject(error));
    expect(await create(FILLED)).toEqual({ status: "uncertain" });
    expect(create(FILLED)).toBeNull();
    expect(api.createInspection).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["400 com campos", failure({ kind: "validation", status: 400, details: [{ location: "body", path: "/plate", rule: "custom", message: "x" }] }), { errors: { plate: "Valor não aceito pelo servidor." }, sessionEnded: false }],
    ["400 sem campos", failure({ kind: "validation", status: 400 }), { errors: {}, sessionEnded: false }],
    ["401", failure({ kind: "unauthorized", status: 401 }), { errors: {}, sessionEnded: true }],
    ["403", failure({ kind: "forbidden", status: 403 }), { errors: {}, sessionEnded: false }],
    ["409 de sessão", failure({ kind: "session_changed", status: 409 }), { errors: {}, sessionEnded: true }],
    ["422", failure({ status: 422, code: "INSPECTION_TYPE_UNAVAILABLE" }), { errors: { inspectionTypeId: expect.any(String) }, sessionEnded: false }],
    ["429", failure({ kind: "rate_limited", status: 429 }), { errors: {}, sessionEnded: false }],
    ["413", failure({ status: 413 }), { errors: {}, sessionEnded: false }],
  ])("%s: recusa clara, sem código técnico, e um novo envio é possível", async (_label, error, expected) => {
    const { api, create } = creatorWith(async () => Promise.reject(error));
    const outcome = await create(FILLED);
    expect(outcome).toMatchObject({ status: "refused", message: expect.stringMatching(/\.$/), ...expected });
    expect(JSON.stringify(outcome)).not.toMatch(/TESTE|Ana|123456/);
    await create(FILLED);
    expect(api.createInspection).toHaveBeenCalledTimes(2);
  });
});

const type = (index: number): TorresInspectionType => ({ id: `00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, name: `Tipo ${index}`, price: "1.00", sortOrder: 0 });

describe("tipos para escolher", () => {
  it("percorre todas as páginas, sem empresa e sem repetir tipo", async () => {
    const all = Array.from({ length: 230 }, (_, index) => type(index));
    const listInspectionTypes = vi.fn(async ({ limit = 0, offset = 0 } = {}) => ({ items: all.slice(offset, offset + limit), page: { limit, offset, total: all.length } }));
    const options = activeInspectionTypesQueryOptions({ listInspectionTypes });
    expect(await options.queryFn({ signal: new AbortController().signal })).toEqual(all);
    expect(listInspectionTypes).toHaveBeenCalledTimes(3);
    expect(JSON.stringify([options.queryKey, listInspectionTypes.mock.calls])).not.toMatch(/tenant/i);
  });

  it("página vazia encerra, mesmo com o total dizendo que há mais", async () => {
    const listInspectionTypes = vi.fn(async () => ({ items: [], page: { limit: 100, offset: 0, total: 5 } }));
    expect(await activeInspectionTypesQueryOptions({ listInspectionTypes }).queryFn({ signal: new AbortController().signal })).toEqual([]);
    expect(listInspectionTypes).toHaveBeenCalledTimes(1);
  });
});

describe("campos", () => {
  const render = (types: InspectionTypesState) =>
    renderToStaticMarkup(createElement(TorresInspectionFields, { register: ((name: string) => ({ name })) as never, errors: { plate: { type: "x", message: "Placa ruim." } }, types }));
  it("tipos: carregando, falha, nenhum ativo e lista", () => {
    expect(render({ status: "loading" })).toMatch(/<select[^>]*disabled=""[^>]*name="inspectionTypeId"/);
    const failed = render({ status: "error", message: "Falhou.", onRetry: vi.fn() });
    expect(failed).toContain("Falhou.");
    expect(failed).toContain("Carregar tipos de novo");
    expect(render({ status: "ready", types: [] })).toContain("Esta empresa não tem tipos de vistoria ativos.");
    const ready = render({ status: "ready", types: [type(1)] });
    expect(ready).toContain(`<option value="${type(1).id}">Tipo 1</option>`);
    expect(ready).not.toMatch(/<select[^>]*disabled=""[^>]*name="inspectionTypeId"/);
  });

  it("o erro fica ligado ao campo", () => {
    const markup = render({ status: "loading" });
    const input = /<input[^>]*name="plate"[^>]*>/.exec(markup)![0];
    const errorId = /aria-describedby="([^"]+)"/.exec(input)![1];
    expect(input).toContain('aria-invalid="true"');
    expect(markup).toMatch(new RegExp(`<p id="${errorId}"[^>]*role="alert">Placa ruim\\.</p>`));
  });
});

describe("avisos", () => {
  const render = (notice: InspectionCreateNotice | null) => renderToStaticMarkup(createElement(InspectionCreateNoticeView, { notice, onCheckList: vi.fn(), onSession: vi.fn() }));
  it("incerto: diz que pode existir e leva à listagem, sem oferecer novo envio", () => {
    const markup = render({ kind: "uncertain" });
    expect(markup).toContain("a vistoria pode ter sido criada");
    expect(markup).toContain("Conferir em Vistorias");
    expect(markup).not.toMatch(/tentar novamente|enviar de novo|criar vistoria/i);
  });
  it("recusa: mensagem; sessão encerrada oferece verificar", () => {
    expect(render({ kind: "error", message: "Recusado.", sessionEnded: false })).not.toContain("<button");
    expect(render({ kind: "error", message: "Recusado.", sessionEnded: true })).toContain("Verificar minha sessão");
    expect(render(null)).toBe("");
  });
});

describe("descarte", () => {
  it("sem formulário aberto, segue; com um, vale a resposta dele; retirado, segue", async () => {
    expect(await confirmDiscard()).toBe(true);
    const old = registerDiscardGuard(async () => true);
    const remove = registerDiscardGuard(async () => false);
    old(); // a tela anterior sai depois de a nova entrar: não retira a nova
    expect(await confirmDiscard()).toBe(false);
    remove();
    expect(await confirmDiscard()).toBe(true);
  });
});
