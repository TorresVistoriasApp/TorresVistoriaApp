import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { describeInspectionDetail, describeInspectionError, inspectionQueryOptions } from "@/app/torres/torres-inspection-detail";
import { InspectionDetailView, type InspectionDetailViewProps } from "@/app/torres/torres-inspection-detail-page";
import { TorresApiError, type TorresApiErrorKind, type TorresInspection } from "@/infra/torres-api";

/** P1.6.3 — lógica e telas do detalhe (react-dom/server; o projeto não tem jsdom). */

const ME = "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c";
const OTHER = "8d3b2e40-5c6f-4a7b-8c1d-2e3f4a5b6c7d";
const EMPTY: TorresInspection = {
  id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b",
  number: 7,
  status: "DRAFT",
  inspectionTypeId: null,
  responsibleAccountId: ME,
  createdByAccountId: OTHER,
  inspectionDate: null,
  inspectionTime: null,
  location: null,
  clientName: null,
  clientDocument: null,
  clientPhone: null,
  clientEmail: null,
  plate: null,
  chassis: null,
  renavam: null,
  brand: null,
  model: null,
  version: null,
  color: null,
  fuel: null,
  manufactureYear: null,
  modelYear: null,
  mileage: null,
  situation: null,
  rowVersion: 3,
  createdAt: "2026-12-08T15:00:00.000Z",
  updatedAt: "2026-12-09T15:00:00.000Z",
};
const FULL: TorresInspection = {
  ...EMPTY,
  inspectionTypeId: OTHER,
  inspectionDate: "2026-12-01",
  inspectionTime: "09:30:00",
  location: "Pátio 2",
  clientName: "Ana",
  clientDocument: "123.456.789-09",
  clientPhone: "(11) 98765-4321",
  clientEmail: "ana.souza@exemplo.test",
  plate: "ABC1D23",
  chassis: "9BWZZZ377VT004251",
  renavam: "12345678901",
  brand: "Fiat",
  model: "Argo",
  version: "Drive",
  color: "Prata",
  fuel: "Flex",
  manufactureYear: 2024,
  modelYear: 2025,
  mileage: 0,
  situation: "LEILAO",
};
const values = (inspection: TorresInspection) =>
  Object.fromEntries(describeInspectionDetail(inspection, ME).flatMap(({ title, fields }) => fields.map(([label, value]) => [`${title}/${label}`, value])));
const apiError = (kind: TorresApiErrorKind) => new TorresApiError({ kind, status: null, code: `TESTE_${kind}`, path: "/vistoria/inspections" });
const render = (props: Partial<InspectionDetailViewProps>) =>
  renderToStaticMarkup(createElement(InspectionDetailView, { data: undefined, error: null, currentAccountId: ME, onRetry: vi.fn(), ...props }));

describe("consulta", () => {
  it("chave só com o id (nunca a empresa); sinal repassado; sem repetição automática", async () => {
    const api = { getInspection: vi.fn(async () => EMPTY) };
    const options = inspectionQueryOptions(api, EMPTY.id);
    expect(options.queryKey).toEqual(["torres", "vistoria", "inspections", "detail", EMPTY.id]);
    expect(options.retry).toBe(false);
    const signal = new AbortController().signal;
    await options.queryFn({ signal });
    expect(api.getInspection).toHaveBeenCalledWith(EMPTY.id, { signal });
  });
});

describe("campos", () => {
  it("mostra tudo o que a API devolve, formatado; dados pessoais mascarados; zero não é vazio", () => {
    expect(values(FULL)).toMatchObject({
      "Vistoria/Tipo": "Definido (nome ainda não disponível aqui)",
      "Vistoria/Data": "01/12/2026",
      "Vistoria/Hora": "09:30",
      "Vistoria/Local": "Pátio 2",
      "Vistoria/Responsável": "Você",
      "Cliente/Nome": "Ana",
      "Cliente/CPF/CNPJ": "***.456.789-**",
      "Cliente/Telefone": "(11) 9****-4321",
      "Cliente/E-mail": "an*****@exemplo.test",
      "Veículo/Placa": "ABC1D23",
      "Veículo/Chassi": "9BWZ•••••••••4251",
      "Veículo/Renavam": "12345678901",
      "Veículo/Marca": "Fiat",
      "Veículo/Modelo": "Argo",
      "Veículo/Versão": "Drive",
      "Veículo/Cor": "Prata",
      "Veículo/Combustível": "Flex",
      "Veículo/Ano de fabricação": "2024",
      "Veículo/Ano do modelo": "2025",
      "Veículo/Quilometragem": "0 km",
      "Veículo/Situação": "Leilão",
      "Registro/Criada por": "Outra pessoa da empresa",
    });
  });

  it('rascunho vazio: "Não informado" em todo campo que pode faltar', () => {
    const { "Vistoria/Responsável": _r, "Registro/Criada por": _p, "Registro/Criada em": _c, "Registro/Atualizada em": _u, ...optional } = values(EMPTY);
    expect(Object.keys(optional)).toHaveLength(20);
    expect(new Set(Object.values(optional))).toEqual(new Set(["Não informado"]));
  });
});

describe("telas", () => {
  it("carregando", () => {
    expect(render({})).toContain("Carregando vistoria…");
  });

  it("dados em seções, sem valor pessoal completo nem identificador interno, e sem nenhuma ação", () => {
    const markup = render({ data: FULL });
    for (const text of ["Vistoria nº 7", "Rascunho", "Cliente", "Veículo", "Registro", "ABC1D23"]) expect(markup).toContain(text);
    for (const hidden of [FULL.clientDocument!, FULL.clientPhone!, FULL.clientEmail!, FULL.chassis!, ME, OTHER, FULL.id]) expect(markup).not.toContain(hidden);
    expect(markup).not.toMatch(/<(button|input|form|a)\b/);
  });

  it("não encontrada: mensagem única, sem nova tentativa nem dados anteriores", () => {
    const markup = render({ data: FULL, error: apiError("not_found") });
    expect(markup).toContain("Vistoria não encontrada");
    expect(markup).not.toContain("Tentar novamente");
    expect(markup).not.toContain("ABC1D23");
  });

  it("erro: mensagem sem detalhe técnico e nova tentativa, sem dados anteriores", () => {
    const markup = render({ data: FULL, error: apiError("server") });
    expect(markup).toContain("Não foi possível carregar a vistoria. Tente novamente.");
    expect(markup).toContain("Tentar novamente</button>");
    expect(markup).not.toMatch(/TESTE_|ABC1D23/);
    expect(describeInspectionError(apiError("forbidden"))).toBe("Seu acesso não permite ver esta vistoria.");
    expect(describeInspectionError(apiError("network"))).toMatch(/Verifique sua conexão/);
  });
});
