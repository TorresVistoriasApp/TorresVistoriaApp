import { describeInspectionError, SITUATION_LABELS } from "@/app/torres/torres-inspection-detail";
import { formatDay } from "@/app/torres/torres-inspections";
import { rebaseInspectionEdit, toInspectionForm, type InspectionFormValues } from "@/app/torres/torres-inspection-form";
import { torresErrorKind } from "@/core/auth/torres";
import { INSPECTION_CONTENT_FIELDS, type TorresInspection, type TorresInspectionContentField, type TorresVistoriaApi } from "@/infra/torres-api";

/**
 * Resolução do conflito de versão (409) na edição de rascunho (P1.6.4.5), sem React.
 *
 * Três valores por campo: o da versão aberta (`original`), o atual do servidor (`current`) e o digitado (`local`).
 * - mudou só aqui: fica o digitado;
 * - mudou só no servidor, ou nos dois para o mesmo valor: fica o do servidor;
 * - mudou nos dois para valores diferentes: a pessoa decide, campo a campo. Nada é escolhido sozinho.
 *
 * Nada é enviado aqui: o resultado vira o formulário, com a versão atual, e só o "Salvar" da pessoa envia.
 */

type Field = TorresInspectionContentField;

/** Nome de cada campo na tela (os mesmos rótulos do formulário). */
export const INSPECTION_FIELD_LABELS: Readonly<Record<Field, string>> = {
  inspectionTypeId: "Tipo de vistoria",
  inspectionDate: "Data",
  inspectionTime: "Hora",
  location: "Local",
  clientName: "Nome do cliente",
  clientDocument: "CPF/CNPJ",
  clientPhone: "Telefone",
  clientEmail: "E-mail",
  plate: "Placa",
  chassis: "Chassi",
  renavam: "Renavam",
  brand: "Marca",
  model: "Modelo",
  version: "Versão",
  color: "Cor",
  fuel: "Combustível",
  manufactureYear: "Ano de fabricação",
  modelYear: "Ano do modelo",
  mileage: "Quilometragem",
  situation: "Situação",
};

export interface InspectionFieldConflict {
  field: Field;
  /** Texto digitado aqui. */
  mine: string;
  /** Texto atual do servidor. */
  current: string;
}

export interface InspectionConflictReview {
  /** Versão atual do servidor: a base do próximo envio. */
  current: TorresInspection;
  /** Formulário reconciliado, com o texto digitado nos campos em conflito (até a decisão). */
  values: InspectionFormValues;
  /** Mudados nos dois lados para valores diferentes. */
  conflicts: readonly InspectionFieldConflict[];
  /** Mudados no servidor e que passam a valer aqui sem pergunta (só no servidor, ou igual nos dois lados). */
  updatedFromServer: readonly Field[];
  /** Só rascunho pode ser editado: a vistoria pode ter mudado de estado. */
  editable: boolean;
}

/** Compara as três versões. `local` não é alterado. */
export function reviewInspectionConflict(original: TorresInspection, local: InspectionFormValues, current: TorresInspection): InspectionConflictReview {
  const rebased = rebaseInspectionEdit(original, local, current);
  const before = toInspectionForm(original);
  const now = toInspectionForm(current);
  const conflicted = new Set(rebased.conflicts.map(({ field }) => field));
  return {
    current,
    values: rebased.values,
    conflicts: rebased.conflicts.map(({ field, current: text }) => ({ field, mine: local[field], current: text })),
    updatedFromServer: INSPECTION_CONTENT_FIELDS.filter((name) => before[name] !== now[name] && !conflicted.has(name)),
    editable: rebased.editable,
  };
}

export type InspectionConflictChoice = "mine" | "server";
export type InspectionConflictChoices = Partial<Record<Field, InspectionConflictChoice>>;

/** Campos em conflito ainda sem decisão. */
export const pendingConflicts = (review: InspectionConflictReview, choices: InspectionConflictChoices): Field[] =>
  review.conflicts.filter(({ field }) => choices[field] !== "mine" && choices[field] !== "server").map(({ field }) => field);

export type InspectionConflictResolution =
  | { ok: true; current: TorresInspection; values: InspectionFormValues }
  | { ok: false; reason: "pending"; pending: Field[] }
  | { ok: false; reason: "not_editable" };

/** Formulário final: o reconciliado, com cada conflito como a pessoa decidiu. Sem todas as decisões, nada. */
export function resolveInspectionConflict(review: InspectionConflictReview, choices: InspectionConflictChoices): InspectionConflictResolution {
  if (!review.editable) return { ok: false, reason: "not_editable" };
  const pending = pendingConflicts(review, choices);
  if (pending.length > 0) return { ok: false, reason: "pending", pending };
  const values = { ...review.values };
  for (const { field, mine, current } of review.conflicts) values[field] = choices[field] === "mine" ? mine : current;
  return { ok: true, current: review.current, values };
}

/** Texto de um valor para comparar na tela: vazio, tipo e situação pelo nome, data no formato brasileiro. */
export function describeConflictValue(field: Field, text: string, typeNames: ReadonlyMap<string, string>): string {
  if (text.trim() === "") return "Vazio";
  if (field === "inspectionTypeId") return typeNames.get(text) ?? "Tipo sem nome disponível (pode não estar mais ativo)";
  if (field === "situation") return SITUATION_LABELS[text] ?? text;
  if (field === "inspectionDate" && /^\d{4}-\d{2}-\d{2}$/.test(text)) return formatDay(text);
  if (field === "inspectionTime") return text.replace(/^(\d{2}:\d{2}):00$/, "$1");
  return text;
}

export type InspectionConflictLoad =
  | { status: "review"; review: InspectionConflictReview }
  | { status: "failed"; message: string; sessionEnded: boolean };

/**
 * Busca a versão atual no servidor, sempre pela rede (o cliente descarta a resposta que chega depois de a sessão
 * mudar), e compara. Falha não mexe em nada: dá para buscar de novo.
 */
export async function loadInspectionConflict(
  api: Pick<TorresVistoriaApi, "getInspection">,
  original: TorresInspection,
  local: InspectionFormValues,
  signal?: AbortSignal,
): Promise<InspectionConflictLoad> {
  let current: TorresInspection;
  try {
    current = await api.getInspection(original.id, signal ? { signal } : {});
  } catch (error) {
    const kind = torresErrorKind(error);
    const sessionEnded = kind === "unauthorized" || kind === "session_changed";
    const reason = sessionEnded
      ? "Sua sessão terminou ou mudou em outra aba."
      : kind === "not_found"
        ? "A vistoria não foi encontrada: ela pode ter sido excluída ou não estar mais disponível para a sua conta."
        : kind === "network" || kind === "unavailable" || kind === "rate_limited" || kind === "forbidden"
          ? describeInspectionError(error)
          : "Tente novamente.";
    return { status: "failed", message: `Não foi possível buscar a versão atual. ${reason} O que você digitou continua nesta tela.`, sessionEnded };
  }
  return { status: "review", review: reviewInspectionConflict(original, local, current) };
}
