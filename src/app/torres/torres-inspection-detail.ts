import { describeInspectionsError, formatDay, NOT_INFORMED, TORRES_INSPECTIONS_QUERY_KEY } from "@/app/torres/torres-inspections";
import { torresErrorKind } from "@/core/auth/torres";
import type { TorresInspection, TorresVistoriaApi } from "@/infra/torres-api";
import { formatDateTime, formatKM } from "@/shared/lib/formatters";
import { redactChassis, redactDocument, redactEmail, redactPhone } from "@/shared/lib/pii";

/**
 * Detalhe da vistoria no modo Torres (P1.6.3), sem React e só leitura.
 *
 * Fica só na memória do React Query do modo Torres, sob a chave da listagem, e some com ela em
 * cada fronteira de sessão e de empresa. A empresa nunca é parâmetro.
 */
export function inspectionQueryOptions(api: Pick<TorresVistoriaApi, "getInspection">, id: string) {
  return {
    queryKey: [...TORRES_INSPECTIONS_QUERY_KEY, "detail", id] as const,
    queryFn: ({ signal }: { signal: AbortSignal }) => api.getInspection(id, { signal }),
    retry: false,
    staleTime: 30_000,
  };
}

/** Inexistente, excluída, de outra empresa ou de outro responsável: o servidor não distingue. */
export const isInspectionNotFound = (error: unknown): boolean => torresErrorKind(error) === "not_found";

export function describeInspectionError(error: unknown): string {
  switch (torresErrorKind(error)) {
    case "unauthorized":
    case "session_changed":
    case "network":
    case "unavailable":
    case "rate_limited":
      return describeInspectionsError(error);
    case "forbidden":
      return "Seu acesso não permite ver esta vistoria.";
    default:
      return "Não foi possível carregar a vistoria. Tente novamente.";
  }
}

/** Situações aceitas pelo backend e o nome de cada uma na tela. */
export const SITUATION_LABELS: Readonly<Record<string, string>> = {
  PARTICULAR: "Particular",
  LOJA: "Loja / revenda",
  LEILAO: "Leilão",
  RECUPERADO: "Recuperado",
  SINISTRADO: "Sinistrado",
  ALIENADO: "Alienado",
};

export interface InspectionSection {
  title: string;
  fields: ReadonlyArray<readonly [label: string, value: string]>;
}

/**
 * O que a tela mostra, só com o que a API devolve. Documento, telefone, e-mail e chassi saem
 * mascarados, como no restante do aplicativo (shared/lib/pii.ts). A API ainda não informa o nome do
 * tipo nem das pessoas, só os identificadores: a tela diz isso, em vez de mostrar um código.
 */
export function describeInspectionDetail(inspection: TorresInspection, currentAccountId: string | null): InspectionSection[] {
  const text = (value: string | null) => value || NOT_INFORMED;
  const show = <T extends string | number>(value: T | null, format: (value: T) => string) => (value === null || value === "" ? NOT_INFORMED : format(value));
  const person = (accountId: string) => (accountId === currentAccountId ? "Você" : "Outra pessoa da empresa");

  return [
    {
      title: "Vistoria",
      fields: [
        ["Tipo", inspection.inspectionTypeId ? "Definido (nome ainda não disponível aqui)" : NOT_INFORMED],
        ["Data", show(inspection.inspectionDate, formatDay)],
        ["Hora", show(inspection.inspectionTime, (time) => time.slice(0, 5))],
        ["Local", text(inspection.location)],
        ["Responsável", person(inspection.responsibleAccountId)],
      ],
    },
    {
      title: "Cliente",
      fields: [
        ["Nome", text(inspection.clientName)],
        ["CPF/CNPJ", show(inspection.clientDocument, redactDocument)],
        ["Telefone", show(inspection.clientPhone, redactPhone)],
        ["E-mail", show(inspection.clientEmail, redactEmail)],
      ],
    },
    {
      title: "Veículo",
      fields: [
        ["Placa", text(inspection.plate)],
        ["Chassi", show(inspection.chassis, redactChassis)],
        ["Renavam", text(inspection.renavam)],
        ["Marca", text(inspection.brand)],
        ["Modelo", text(inspection.model)],
        ["Versão", text(inspection.version)],
        ["Cor", text(inspection.color)],
        ["Combustível", text(inspection.fuel)],
        ["Ano de fabricação", show(inspection.manufactureYear, String)],
        ["Ano do modelo", show(inspection.modelYear, String)],
        ["Quilometragem", show(inspection.mileage, formatKM)],
        ["Situação", show(inspection.situation, (situation) => SITUATION_LABELS[situation] ?? situation)],
      ],
    },
    {
      title: "Registro",
      fields: [
        ["Criada por", person(inspection.createdByAccountId)],
        ["Criada em", formatDateTime(inspection.createdAt)],
        ["Atualizada em", formatDateTime(inspection.updatedAt)],
      ],
    },
  ];
}
