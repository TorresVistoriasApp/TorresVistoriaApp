import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { createInspectionEditor } from "@/app/torres/torres-inspection-edit";
import { InspectionEditNoticeView, InspectionNotEditable, type InspectionEditNotice } from "@/app/torres/torres-inspection-edit-page";
import { TorresInspectionFields, type InspectionTypesState } from "@/app/torres/torres-inspection-fields";
import { toInspectionForm } from "@/app/torres/torres-inspection-form";
import { TorresApiError, type TorresInspection, type TorresInspectionUpdate } from "@/infra/torres-api";
import type { TorresApiErrorInit } from "@/infra/torres-api/errors";

/** P1.6.4.4 — envio, avisos e campos da edição (react-dom/server; interação no teste de navegador). */

const TYPE = "00000000-0000-4000-8000-000000000001";
const ACCOUNT = "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c";
const SAVED: TorresInspection = {
  id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b",
  number: 7,
  status: "DRAFT",
  inspectionTypeId: TYPE,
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
  brand: null,
  model: null,
  version: null,
  color: null,
  fuel: null,
  manufactureYear: null,
  modelYear: null,
  mileage: 0,
  situation: null,
  rowVersion: 3,
  createdAt: "2026-12-08T15:00:00.000Z",
  updatedAt: "2026-12-09T15:00:00.000Z",
};
const FORM = toInspectionForm(SAVED);
const failure = (init: Partial<TorresApiErrorInit>) => new TorresApiError({ kind: "http", status: null, code: "TESTE", path: "/vistoria/inspections", ...init });
const conflict = () => failure({ status: 409, code: "INSPECTION_VERSION_CONFLICT" });
/** Como o servidor: aplica o que veio e avança a versão. */
const apply = async (_id: string, { rowVersion, ...changes }: TorresInspectionUpdate): Promise<TorresInspection> => ({ ...SAVED, ...changes, rowVersion: rowVersion + 1 });
const editorWith = (updateInspection: (id: string, input: TorresInspectionUpdate) => Promise<TorresInspection> = apply) => {
  const api = { updateInspection: vi.fn(updateInspection) };
  return { api, editor: createInspectionEditor(api, SAVED) };
};

describe("envio", () => {
  it("só os campos modificados, normalizados, com a versão aberta; campo esvaziado vai como null", async () => {
    const { api, editor } = editorWith();
    const outcome = await editor.save({ ...FORM, plate: "xyz-9a88", location: "", mileage: "45.210", clientPhone: "(11) 98765-4321" });
    expect(outcome).toMatchObject({ status: "saved", inspection: { rowVersion: 4 } });
    expect(api.updateInspection.mock.calls).toEqual([[SAVED.id, { rowVersion: 3, plate: "XYZ9A88", location: null, mileage: 45210, clientPhone: "11987654321" }]]);
  });

  it("sem alteração, ou só com diferença de escrita: nenhuma requisição, e não tranca", async () => {
    const { api, editor } = editorWith();
    expect(await editor.save(FORM)).toEqual({ status: "unchanged", unconfirmed: false });
    expect(await editor.save({ ...FORM, plate: "abc-1d23", clientDocument: "123.456.789-09" })).toEqual({ status: "unchanged", unconfirmed: false });
    expect(api.updateInspection).not.toHaveBeenCalled();
    expect(await editor.save({ ...FORM, model: "Argo" })).toMatchObject({ status: "saved" });
  });

  it("inválido não sai, e não tranca", async () => {
    const { api, editor } = editorWith();
    expect(await editor.save({ ...FORM, plate: "%", clientEmail: "x" })).toEqual({ status: "invalid", errors: { plate: expect.any(String), clientEmail: expect.any(String) } });
    expect(api.updateInspection).not.toHaveBeenCalled();
    expect(await editor.save({ ...FORM, plate: "XYZ9A88" })).toMatchObject({ status: "saved" });
  });

  it("depois de salvar, uma nova edição parte da versão salva", async () => {
    const { api, editor } = editorWith();
    await editor.save({ ...FORM, model: "Argo" });
    expect(editor.original()).toMatchObject({ model: "Argo", rowVersion: 4 });
    await editor.save({ ...toInspectionForm(editor.original()), color: "Prata" });
    expect(api.updateInspection).toHaveBeenLastCalledWith(SAVED.id, { rowVersion: 4, color: "Prata" });
  });

  it("envios simultâneos: só o primeiro sai", async () => {
    let finish!: (inspection: TorresInspection) => void;
    const { api, editor } = editorWith(() => new Promise((resolve) => (finish = resolve)));
    const values = { ...FORM, model: "Argo" };
    const first = editor.save(values);
    expect([editor.save(values), editor.save(values)]).toEqual([null, null]);
    finish(SAVED);
    expect(await first).toMatchObject({ status: "saved" });
    expect(api.updateInspection).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["rede", failure({ kind: "network" })],
    ["500", failure({ kind: "server", status: 500 })],
    ["502 do proxy", failure({ kind: "server", status: 502 })],
    ["503", failure({ kind: "unavailable", status: 503 })],
    ["200 fora do contrato", failure({ kind: "invalid_response", status: 200 })],
    ["200 depois de a sessão mudar", failure({ kind: "session_changed", status: 200 })],
    ["erro desconhecido", new Error("x")],
  ])("%s: sem confirmação; repetir é possível, com a MESMA versão", async (_label, error) => {
    const { api, editor } = editorWith(async () => Promise.reject(error));
    const values = { ...FORM, clientName: "Bia" };
    const outcome = await editor.save(values);
    expect(outcome).toEqual({ status: "failed", message: expect.stringMatching(/Não dá para saber se as alterações foram salvas/) });
    expect(JSON.stringify(outcome)).not.toMatch(/TESTE|Bia|criad/);
    expect(api.updateInspection).toHaveBeenCalledTimes(1); // nunca repete sozinho
    await editor.save(values);
    expect(api.updateInspection.mock.calls[1]).toEqual([SAVED.id, { rowVersion: 3, clientName: "Bia" }]);
  });

  it.each([
    ["400 com campos", failure({ kind: "validation", status: 400, details: [{ location: "body", path: "/plate", rule: "custom", message: "x" }] }), { errors: { plate: "Valor não aceito pelo servidor." }, sessionEnded: false }],
    ["400 sem campos", failure({ kind: "validation", status: 400 }), { errors: {}, sessionEnded: false }],
    ["401", failure({ kind: "unauthorized", status: 401 }), { errors: {}, sessionEnded: true }],
    ["403", failure({ kind: "forbidden", status: 403 }), { errors: {}, sessionEnded: false }],
    ["404", failure({ kind: "not_found", status: 404 }), { errors: {}, sessionEnded: false }],
    ["409 de sessão", failure({ kind: "session_changed", status: 409 }), { errors: {}, sessionEnded: true }],
    ["409 sem código conhecido", failure({ status: 409 }), { errors: {}, sessionEnded: false }],
    ["422", failure({ status: 422, code: "INSPECTION_TYPE_UNAVAILABLE" }), { errors: { inspectionTypeId: expect.any(String) }, sessionEnded: false }],
    ["429", failure({ kind: "rate_limited", status: 429 }), { errors: {}, sessionEnded: false }],
  ])("%s: recusa clara, com texto de edição e sem código técnico; dá para enviar de novo", async (_label, error, expected) => {
    const { api, editor } = editorWith(async () => Promise.reject(error));
    const outcome = await editor.save({ ...FORM, clientName: "Bia" });
    expect(outcome).toMatchObject({ status: "refused", message: expect.stringMatching(/\.$/), ...expected });
    expect(JSON.stringify(outcome)).not.toMatch(/TESTE|Bia|criad|criar/);
    await editor.save({ ...FORM, clientName: "Bia" });
    expect(api.updateInspection).toHaveBeenCalledTimes(2);
  });
});

describe("conflito (409)", () => {
  it.each([
    ["INSPECTION_VERSION_CONFLICT", "changed"],
    ["INSPECTION_INVALID_STATE", "not_draft"],
  ])("%s: tranca o envio e mantém a versão aberta", async (code, reason) => {
    const { api, editor } = editorWith(async () => Promise.reject(failure({ status: 409, code })));
    expect(await editor.save({ ...FORM, clientName: "Bia" })).toEqual({ status: "conflict", reason, unconfirmed: false });
    expect(editor.save({ ...FORM, clientName: "Bia" })).toBeNull();
    expect(editor.original()).toBe(SAVED);
    expect(api.updateInspection).toHaveBeenCalledTimes(1);
  });

  it("depois de uma tentativa sem resposta, avisa que o conflito pode ser com ela mesma", async () => {
    const errors = [failure({ kind: "network" }), conflict()];
    const { editor } = editorWith(async () => Promise.reject(errors.shift()));
    await editor.save({ ...FORM, clientName: "Bia" });
    expect(await editor.save(FORM)).toEqual({ status: "unchanged", unconfirmed: true });
    expect(await editor.save({ ...FORM, clientName: "Bia" })).toEqual({ status: "conflict", reason: "changed", unconfirmed: true });
  });
});

describe("tipo atual", () => {
  const type = (id: string, name: string) => ({ id, name, price: "1.00", sortOrder: 0 });
  const select = (types: InspectionTypesState, currentTypeId: string | null = TYPE) =>
    /<select[^>]*name="inspectionTypeId"[\s\S]*?<\/select>/.exec(
      renderToStaticMarkup(createElement(TorresInspectionFields, { register: ((name: string) => ({ name })) as never, errors: {}, types, currentTypeId })),
    )![0];
  const other = type("00000000-0000-4000-8000-000000000002", "Outro");

  it("aparece sempre, na mesma posição e uma vez só: carregando, com falha, ativo ou inativo", () => {
    const states: Array<[InspectionTypesState, string]> = [
      [{ status: "loading" }, "Tipo atual (carregando o nome…)"],
      [{ status: "error", message: "x", onRetry: vi.fn() }, "Tipo atual (nome indisponível)"],
      [{ status: "ready", types: [other] }, "Tipo atual (não está mais ativo)"],
      [{ status: "ready", types: [] }, "Tipo atual (não está mais ativo)"],
      [{ status: "ready", types: [other, type(TYPE, "Cautelar")] }, "Cautelar"],
    ];
    for (const [state, label] of states) {
      const markup = select(state);
      expect(markup).toMatch(/<option value="">[^<]*<\/option><option value="00000000-0000-4000-8000-000000000001">/);
      expect(markup).toContain(`<option value="${TYPE}">${label}</option>`);
      expect(markup.split(`value="${TYPE}"`)).toHaveLength(2);
    }
  });

  it("só pode ser trocado ou retirado com a lista carregada", () => {
    expect(select({ status: "loading" })).toContain('disabled=""');
    expect(select({ status: "error", message: "x", onRetry: vi.fn() })).toContain('disabled=""');
    expect(select({ status: "ready", types: [] })).not.toContain('disabled=""');
    expect(select({ status: "ready", types: [] }, null)).toContain('disabled=""');
  });
});

describe("avisos", () => {
  const render = (notice: InspectionEditNotice | null) => renderToStaticMarkup(createElement(InspectionEditNoticeView, { notice, onOpenCurrent: vi.fn(), onSession: vi.fn() }));

  it("conflito: diz que mudou em outro lugar e que nada foi salvo; não oferece sobrescrever", () => {
    const markup = render({ status: "conflict", reason: "changed", unconfirmed: false });
    for (const text of ["A vistoria foi alterada em outro lugar", "a sua não foi salva", "O que você digitou continua abaixo", "Ver a versão atual"]) expect(markup).toContain(text);
    expect(markup).not.toMatch(/tentativa anterior|sobrescrever mesmo|salvar de novo/i);
    expect(render({ status: "conflict", reason: "changed", unconfirmed: true })).toContain("tentativa anterior");
    expect(render({ status: "conflict", reason: "not_draft", unconfirmed: false })).toContain("não é mais um rascunho");
  });

  it("sem alterações não é erro; recusa e falha são; sessão encerrada oferece verificar", () => {
    expect(render({ status: "unchanged", unconfirmed: false })).toMatch(/role="status"[\s\S]*Nenhuma alteração para salvar\./);
    expect(render({ status: "unchanged", unconfirmed: true })).toContain("Ver a versão atual");
    expect(render({ status: "failed", message: "Falhou." })).toMatch(/role="alert"[\s\S]*Falhou\./);
    expect(render({ status: "refused", message: "Recusado.", errors: {}, sessionEnded: false })).not.toContain("<button");
    expect(render({ status: "refused", message: "Recusado.", errors: {}, sessionEnded: true })).toContain("Verificar minha sessão");
    expect(render(null)).toBe("");
  });

  it.each(["COMPLETED", "ARCHIVED"] as const)("%s: explica, sem formulário nem dados", (status) => {
    const markup = renderToStaticMarkup(createElement(InspectionNotEditable, { inspection: { ...SAVED, status } }));
    expect(markup).toContain("Só vistorias em rascunho podem ser editadas.");
    expect(markup).not.toMatch(/<(form|input|button)\b|Ana|ABC1D23/);
  });
});
