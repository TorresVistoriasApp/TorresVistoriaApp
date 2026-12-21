import { z } from "zod";
import { SITUATION_LABELS } from "@/app/torres/torres-inspection-detail";
import {
  INSPECTION_CONTENT_FIELDS,
  type TorresInspection,
  type TorresInspectionContentField,
  type TorresInspectionInput,
} from "@/infra/torres-api";

/**
 * Regras do formulário de vistoria no modo Torres (P1.6.4.2), sem React: validação, normalização,
 * comparação e preparo da criação, da edição e do conflito. Funções puras: nada é guardado nem registrado.
 *
 * No formulário todo campo é TEXTO, como nos controles da tela:
 * - ausente (`undefined`): o formulário não cuida do campo, e ele não é enviado;
 * - `""`: vazio, que vira `null` (nunca um texto fictício);
 * - outro texto: o valor, depois de normalizado.
 *
 * As regras são as do backend (server/src/modules/vistoria/inspections/inspection-input.ts), comparadas
 * por teste. Única diferença, por decisão de produto: CPF, CNPJ e telefone vão sem pontuação.
 */

type Field = TorresInspectionContentField;
export type InspectionFormValues = Record<Field, string>;
export type InspectionFormErrors = Partial<Record<Field, string>>;

/** Tamanho máximo dos textos, já normalizados. */
export const INSPECTION_TEXT_LIMITS = {
  location: 300,
  clientName: 200,
  clientDocument: 18,
  clientPhone: 20,
  clientEmail: 254,
  plate: 10,
  chassis: 17,
  renavam: 11,
  brand: 100,
  model: 100,
  version: 100,
  color: 50,
  fuel: 50,
} as const satisfies Partial<Record<Field, number>>;
export const INSPECTION_DATE_RANGE = { min: "1990-01-01", max: "2100-12-31" } as const;
export const INSPECTION_YEAR_RANGE = { min: 1900, max: 2100 } as const;
export const INSPECTION_MAX_MILEAGE = 9_999_999;

const trim = (text: string) => text.trim();
/** Placa, chassi, Renavam e documento: sem os separadores comuns, em maiúsculas. */
const compact = (text: string) => text.replace(/[\s.\-/]/g, "").toUpperCase();

/** Texto do formulário → valor da API. Vazio (depois de normalizado) → `null`. */
const field = (normalize: (text: string) => string, valid: (value: string) => boolean, message: string) =>
  z
    .string({ error: "Valor inválido." })
    .transform((text) => normalize(text) || null)
    .refine((value) => value === null || valid(value), { error: message });

const fits = (value: string, max: number) => [...value].length <= max && !/\p{Cc}/u.test(value);
const text = (name: keyof typeof INSPECTION_TEXT_LIMITS, normalize = trim) => {
  const max = INSPECTION_TEXT_LIMITS[name];
  return field(normalize, (value) => fits(value, max), `Use texto simples, até ${max} caracteres.`);
};
const code = (name: "plate" | "chassis") => {
  const max = INSPECTION_TEXT_LIMITS[name];
  return field(compact, (value) => /^[A-Z0-9]+$/.test(value) && value.length <= max, `Use só letras e números, até ${max} caracteres.`);
};
const integer = (normalize: (text: string) => string, min: number, max: number, message: string) =>
  field(normalize, (value) => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max, message).transform((value) =>
    value === null ? null : Number(value),
  );
const year = () =>
  integer(trim, INSPECTION_YEAR_RANGE.min, INSPECTION_YEAR_RANGE.max, `Informe um ano entre ${INSPECTION_YEAR_RANGE.min} e ${INSPECTION_YEAR_RANGE.max}.`);

function isDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const [fullYear, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const date = new Date(Date.UTC(fullYear, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day && value >= INSPECTION_DATE_RANGE.min && value <= INSPECTION_DATE_RANGE.max;
}

const FIELD_SCHEMAS = {
  inspectionTypeId: field((value) => value.trim().toLowerCase(), (value) => z.guid().safeParse(value).success, "Selecione um tipo da lista."),
  inspectionDate: field(trim, isDate, "Informe uma data válida, entre 1990 e 2100."),
  inspectionTime: field(trim, (value) => /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(value), "Informe uma hora válida."),
  location: text("location"),
  clientName: text("clientName"),
  // CPF e CNPJ numérico: só dígitos. Letras são mantidas (CNPJ alfanumérico), como o backend aceita.
  clientDocument: text("clientDocument", compact),
  // Letra ou outro sinal é recusado: descartá-lo em silêncio mudaria o número (ex.: "ramal 12").
  clientPhone: field(
    (value) => value.replace(/[\s().+\-/]/g, ""),
    (value) => /^\d+$/.test(value) && value.length <= INSPECTION_TEXT_LIMITS.clientPhone,
    `Use só números, até ${INSPECTION_TEXT_LIMITS.clientPhone} dígitos.`,
  ),
  clientEmail: field(
    (value) => value.trim().toLowerCase(),
    (value) => fits(value, INSPECTION_TEXT_LIMITS.clientEmail) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value),
    "Informe um e-mail válido.",
  ),
  plate: code("plate"),
  chassis: code("chassis"),
  renavam: field(compact, (value) => /^\d{1,11}$/.test(value), `Use só números, até ${INSPECTION_TEXT_LIMITS.renavam} dígitos.`),
  brand: text("brand"),
  model: text("model"),
  version: text("version"),
  color: text("color"),
  fuel: text("fuel"),
  manufactureYear: year(),
  modelYear: year(),
  // Ponto só como separador de milhar ("45.210"): "1.5" não pode virar 15.
  mileage: integer(
    (value) => (/^\s*\d{1,3}(\.\d{3})+\s*$/.test(value) ? value.trim().replaceAll(".", "") : value.trim()),
    0,
    INSPECTION_MAX_MILEAGE,
    "Informe um número inteiro, até 9.999.999.",
  ),
  situation: field(trim, (value) => Object.hasOwn(SITUATION_LABELS, value), "Selecione uma situação da lista."),
} as const satisfies Record<Field, z.ZodType<string | number | null>>;

type Value = string | number | null;
type Parsed = { ok: true; value: Value } | { ok: false; message: string };

function parseField(name: Field, input: unknown): Parsed {
  const result = FIELD_SCHEMAS[name].safeParse(input);
  return result.success ? { ok: true, value: result.data } : { ok: false, message: result.error.issues[0]!.message };
}

/** Formulário de uma vistoria nova: tudo vazio. */
export const emptyInspectionForm = (): InspectionFormValues =>
  Object.fromEntries(INSPECTION_CONTENT_FIELDS.map((name) => [name, ""])) as InspectionFormValues;

function toFormText(name: Field, value: Value): string {
  if (value === null) return "";
  // O backend devolve HH:MM:SS; o controle de hora trabalha com HH:MM. Segundos reais são mantidos.
  if (name === "inspectionTime") return String(value).replace(/^(\d{2}:\d{2}):00$/, "$1");
  return String(value);
}

/** Vistoria do servidor → textos do formulário, com os valores completos (sem máscara). */
export const toInspectionForm = (inspection: TorresInspection): InspectionFormValues =>
  Object.fromEntries(INSPECTION_CONTENT_FIELDS.map((name) => [name, toFormText(name, inspection[name])])) as InspectionFormValues;

/** Forma comparável de um texto do formulário: normalizado; se inválido, o próprio texto. */
function comparable(name: Field, formText: string): Value {
  const parsed = parseField(name, formText);
  const value = parsed.ok ? parsed.value : formText;
  return name === "inspectionTime" && typeof value === "string" && value.length === 5 ? `${value}:00` : value;
}
const sameText = (name: Field, a: string, b: string) => a === b || comparable(name, a) === comparable(name, b);

export type InspectionCreation =
  | { ok: true; input: TorresInspectionInput }
  | { ok: false; reason: "invalid"; errors: InspectionFormErrors }
  /** Nenhum campo preenchido: a interface não cria vistoria vazia (o backend aceitaria). */
  | { ok: false; reason: "empty" };

/** Dados da criação: só os campos preenchidos (o backend deixa os demais vazios). */
export function prepareInspectionCreation(values: Partial<InspectionFormValues>): InspectionCreation {
  const input: Partial<Record<Field, Value>> = {};
  const errors: InspectionFormErrors = {};
  for (const name of INSPECTION_CONTENT_FIELDS) {
    if (values[name] === undefined) continue;
    const parsed = parseField(name, values[name]);
    if (!parsed.ok) errors[name] = parsed.message;
    else if (parsed.value !== null) input[name] = parsed.value;
  }
  if (Object.keys(errors).length > 0) return { ok: false, reason: "invalid", errors };
  if (Object.keys(input).length === 0) return { ok: false, reason: "empty" };
  return { ok: true, input: input as TorresInspectionInput };
}

export type InspectionEdit =
  /** `rowVersion` é a da vistoria comparada, e vai à parte: não é conteúdo. */
  | { ok: true; rowVersion: number; changes: TorresInspectionInput }
  | { ok: false; reason: "invalid"; errors: InspectionFormErrors }
  | { ok: false; reason: "unchanged" };

/**
 * Dados da edição: só os campos cujo valor mudou em relação a `original`. Campo esvaziado vai como `null`.
 * Campo em que ninguém mexeu não é validado: um valor antigo fora das regras da tela não impede salvar o resto.
 */
export function prepareInspectionEdit(original: TorresInspection, values: Partial<InspectionFormValues>): InspectionEdit {
  const before = toInspectionForm(original);
  const changes: Partial<Record<Field, Value>> = {};
  const errors: InspectionFormErrors = {};
  for (const name of INSPECTION_CONTENT_FIELDS) {
    const formText = values[name];
    if (formText === undefined || formText === before[name]) continue;
    const parsed = parseField(name, formText);
    if (!parsed.ok) errors[name] = parsed.message;
    else if (!sameText(name, formText, before[name])) changes[name] = parsed.value;
  }
  if (Object.keys(errors).length > 0) return { ok: false, reason: "invalid", errors };
  if (Object.keys(changes).length === 0) return { ok: false, reason: "unchanged" };
  return { ok: true, rowVersion: original.rowVersion, changes: changes as TorresInspectionInput };
}

export interface InspectionRebase {
  /** Formulário sobre a versão atual: o que a pessoa mudou, e o resto como está no servidor. */
  values: InspectionFormValues;
  /** Campos mudados pelos dois lados para valores diferentes. O texto da pessoa fica em `values`. */
  conflicts: ReadonlyArray<{ field: Field; current: string }>;
  /** Só rascunho pode ser editado: a vistoria pode ter sido arquivada nesse meio-tempo. */
  editable: boolean;
}

/**
 * Depois de um conflito de versão: reaplica as edições feitas sobre `original` à versão `current`.
 * Não envia nada: a pessoa confere e salva de novo, com `prepareInspectionEdit(current, ...)`. Se ele
 * responder `unchanged`, o servidor já tem tudo (ex.: a gravação anterior chegou e só a resposta se perdeu).
 */
export function rebaseInspectionEdit(original: TorresInspection, values: Partial<InspectionFormValues>, current: TorresInspection): InspectionRebase {
  if (original.id !== current.id) throw new TypeError("As versões são de vistorias diferentes.");
  const before = toInspectionForm(original);
  const now = toInspectionForm(current);
  const merged = { ...now };
  const conflicts: Array<{ field: Field; current: string }> = [];
  for (const name of INSPECTION_CONTENT_FIELDS) {
    const mine = values[name];
    if (mine === undefined || sameText(name, mine, before[name]) || sameText(name, mine, now[name])) continue;
    merged[name] = mine;
    if (!sameText(name, before[name], now[name])) conflicts.push({ field: name, current: now[name] });
  }
  return { values: merged, conflicts, editable: current.status === "DRAFT" };
}
