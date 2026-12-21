import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  describeInspection,
  describeInspectionsError,
  inspectionsPagination,
  inspectionsQueryOptions,
  parseInspectionTextFilters,
} from "@/app/torres/torres-inspections";
import { InspectionsResults, type InspectionsResultsProps } from "@/app/torres/torres-inspections-page";
import { TorresApiError, type TorresApiErrorKind, type TorresInspectionPage, type TorresInspectionSummary } from "@/infra/torres-api";

/** P1.6.2 — lógica e telas da listagem (react-dom/server; o projeto não tem jsdom). */

const EMPTY: TorresInspectionSummary = {
  id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b",
  number: 7,
  status: "DRAFT",
  inspectionTypeId: null,
  responsibleAccountId: "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c",
  inspectionDate: null,
  clientName: null,
  plate: null,
  brand: null,
  model: null,
  situation: null,
  createdAt: "2026-12-08T12:00:00.000Z",
  updatedAt: "2026-12-08T12:00:00.000Z",
};
const page = (items: TorresInspectionSummary[], meta: Partial<TorresInspectionPage["page"]> = {}): TorresInspectionPage => ({
  items,
  page: { limit: 25, offset: 0, total: items.length, ...meta },
});
const apiError = (kind: TorresApiErrorKind) => new TorresApiError({ kind, status: null, code: `TESTE_${kind}`, path: "/vistoria/inspections" });
const render = (props: Partial<InspectionsResultsProps>) =>
  renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(InspectionsResults, { data: undefined, error: null, filtered: false, onPage: vi.fn(), onRetry: vi.fn(), ...props })),
  );

describe("consulta", () => {
  it("chave só com página e filtros (nunca a empresa); sinal repassado; sem repetição automática", async () => {
    const api = { listInspections: vi.fn(async () => page([])) };
    const options = inspectionsQueryOptions(api, { status: "DRAFT", plate: "ABC" }, 50);
    expect(options.queryKey).toEqual(["torres", "vistoria", "inspections", { limit: 25, offset: 50, status: "DRAFT", plate: "ABC" }]);
    expect(options.retry).toBe(false);
    const signal = new AbortController().signal;
    await options.queryFn({ signal });
    expect(api.listInspections).toHaveBeenCalledWith({ limit: 25, offset: 50, status: "DRAFT", plate: "ABC", signal });
  });

  it("textos: placa normalizada como no backend, vazio sem filtro, placa impossível recusada", () => {
    expect(parseInspectionTextFilters({ plate: " abc-1d23 ", clientName: "  Ana  " })).toEqual({ ok: true, filters: { plate: "ABC1D23", clientName: "Ana" } });
    expect(parseInspectionTextFilters({ plate: " - ", clientName: "  " })).toEqual({ ok: true, filters: {} });
    for (const plate of ["ABC%", "ABÇ", "ABCDEFGHIJK"]) expect(parseInspectionTextFilters({ plate, clientName: "" }).ok, plate).toBe(false);
  });

  it("paginação: não oferece página além do limite do backend", () => {
    expect(inspectionsPagination(page([EMPTY], { offset: 25, total: 60 }))).toMatchObject({ from: 26, previousOffset: 0, nextOffset: 50, beyondLimit: false });
    expect(inspectionsPagination(page([EMPTY], { offset: 9_975, total: 20_000 }))).toMatchObject({ nextOffset: 10_000, beyondLimit: false });
    expect(inspectionsPagination(page([EMPTY], { offset: 10_000, total: 20_000 }))).toMatchObject({ nextOffset: null, beyondLimit: true });
  });

  it("erros: mensagem própria, sem detalhe técnico", () => {
    expect(describeInspectionsError(apiError("forbidden"))).toBe("Seu acesso não permite ver as vistorias desta empresa.");
    expect(describeInspectionsError(apiError("invalid_response"))).toBe("Não foi possível carregar as vistorias. Tente novamente.");
    expect(describeInspectionsError(apiError("network"))).toMatch(/Verifique sua conexão/);
    expect(describeInspectionsError(apiError("server"))).not.toContain("TESTE_");
  });
});

describe("apresentação", () => {
  it('campos vazios: "Não informado"; preenchidos em parte: só o que existe', () => {
    expect(describeInspection(EMPTY).fields.map(([, value]) => value)).toEqual(Array(4).fill("Não informado"));
    expect(Object.fromEntries(describeInspection({ ...EMPTY, model: "Argo" }).fields).Veículo).toBe("Argo");
  });

  it("a data não muda de dia com o fuso do aparelho", () => {
    expect(Object.fromEntries(describeInspection({ ...EMPTY, inspectionDate: "2026-12-01" }).fields)["Data da vistoria"]).toBe("01/12/2026");
  });

  it("carregando, vazia (com e sem filtro) e página além do fim", () => {
    expect(render({})).toContain("Carregando vistorias…");
    expect(render({ data: page([]) })).toContain("Ainda não há vistorias para mostrar.");
    expect(render({ data: page([]), filtered: true })).toContain("Nenhuma vistoria corresponde aos filtros.");
    expect(render({ data: page([], { offset: 50, total: 3 }) })).toContain("Voltar ao início");
  });

  it("erro: mensagem e nova tentativa, sem mostrar a lista anterior", () => {
    const markup = render({ data: page([{ ...EMPTY, clientName: "Ana" }]), error: apiError("server") });
    expect(markup).toContain("Tentar novamente");
    expect(markup).not.toContain("Ana");
  });

  it("lista: dados, status e posição; o título de cada item leva ao detalhe dele", () => {
    const markup = render({ data: page([{ ...EMPTY, clientName: "Ana <b>", plate: "ABC1D23", brand: "Fiat", model: "Argo" }], { total: 30 }) });
    for (const text of ["Vistoria nº 7", "Rascunho", "ABC1D23", "Fiat Argo", "Ana &lt;b&gt;", "Não informado", "Mostrando 1–1 de 30"]) expect(markup).toContain(text);
    expect(markup.match(/<a\b/g)).toHaveLength(1);
    expect(markup).toMatch(new RegExp(`<a[^>]*href="/vistorias/${EMPTY.id}"[^>]*>Vistoria nº 7</a>`));
    expect(markup).toMatch(/<button[^>]*disabled=""[^>]*>Anterior<\/button>/);
    expect(markup).toMatch(/<button(?![^>]*disabled="")[^>]*>Próxima<\/button>/);
  });
});
