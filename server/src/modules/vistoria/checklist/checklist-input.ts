import { z } from "zod";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { isChecklistCatalogItem } from "./checklist-catalog.ts";

/**
 * Entrada e regras do checklist da vistoria (P1.6.5), validadas com Zod. As mesmas do legado
 * (src/modules/torres-vistoria/schemas/checklist.ts e validateChecklistCompletion):
 * - status: PENDENTE (não avaliado), CONFORME (aprovado), NAO_CONFORME (aprovado com apontamentos), NA (não avaliado);
 * - observação: texto livre de até 1000 caracteres, aparado; vazio → NULL. Aceita quebra de linha;
 * - completo: nenhum item PENDENTE e toda resposta NAO_CONFORME com observação.
 *
 * Empresa, vistoria e conta NÃO existem aqui: vêm do TenantScope e do caminho. Mensagens citam só o campo e a
 * regra, nunca o valor recebido.
 */

export const CHECKLIST_STATUSES = ["PENDENTE", "CONFORME", "NAO_CONFORME", "NA"] as const;
export type ChecklistStatus = (typeof CHECKLIST_STATUSES)[number];
export const CHECKLIST_NOTES_MAX = 1000;
/** Versão do item: 0 = ainda sem resposta gravada (item PENDENTE sem linha). */
export const CHECKLIST_ROW_VERSION_LIMITS = Object.freeze({ min: 0, max: 2_147_483_647 });

/** Observação: CRLF → LF, aparada, vazio → NULL; sem caractere de controle além da quebra de linha. */
const notes = z
  .string()
  .nullable()
  .transform((value) => (value === null ? null : value.replace(/\r\n?/g, "\n").trim() || null))
  .refine((value) => value === null || [...value].length <= CHECKLIST_NOTES_MAX, { error: `Até ${CHECKLIST_NOTES_MAX} caracteres.` })
  // eslint-disable-next-line no-control-regex
  .refine((value) => value === null || !/[\u0000-\u0009\u000b-\u001f\u007f]/.test(value), { error: "Caractere de controle não permitido." });

const saveItemSchema = z
  .object({
    category: z.string().min(1).max(40),
    itemName: z.string().min(1).max(120),
    status: z.enum(CHECKLIST_STATUSES),
    notes,
    rowVersion: z.number().int().min(CHECKLIST_ROW_VERSION_LIMITS.min).max(CHECKLIST_ROW_VERSION_LIMITS.max),
  })
  .strict();

export interface SaveChecklistItemInput {
  category: string;
  itemName: string;
  status: ChecklistStatus;
  notes: string | null;
  /** Versão que a tela mostrava; 0 se o item ainda não tinha resposta gravada. */
  rowVersion: number;
}

function validationError(issues: ReadonlyArray<{ path: PropertyKey[]; code: string; message: string }>): HttpError {
  return new HttpError(
    400,
    "VALIDATION_ERROR",
    "Requisição inválida.",
    issues.map((issue) => ({ location: "body", path: `/${issue.path.map(String).join("/")}`, rule: issue.code, message: issue.message })),
  );
}

export function parseSaveChecklistItem(body: unknown): SaveChecklistItemInput {
  const parsed = saveItemSchema.safeParse(body);
  if (!parsed.success) throw validationError(parsed.error.issues);
  const value = parsed.data;
  if (!isChecklistCatalogItem(value.category, value.itemName)) {
    throw validationError([{ path: ["itemName"], code: "catalog", message: "Item fora do catálogo do checklist." }]);
  }
  return value;
}

/** Resposta de um item, como guardada (ou o padrão, sem linha). */
export interface ChecklistAnswer {
  status: ChecklistStatus;
  notes: string | null;
}

export interface ChecklistSummary {
  total: number;
  pending: number;
  conforme: number;
  naoConforme: number;
  naoAplicavel: number;
  /** Respostas NAO_CONFORME sem observação. */
  missingNotes: number;
  /** Nenhum pendente e nenhuma observação faltando. */
  complete: boolean;
}

/** Resumo e validação da conclusão, iguais aos do legado (validateChecklistCompletion). */
export function summarizeChecklist(answers: readonly ChecklistAnswer[]): ChecklistSummary {
  const count = (status: ChecklistStatus) => answers.filter((answer) => answer.status === status).length;
  const pending = count("PENDENTE");
  const missingNotes = answers.filter((answer) => answer.status === "NAO_CONFORME" && !answer.notes?.trim()).length;
  return {
    total: answers.length,
    pending,
    conforme: count("CONFORME"),
    naoConforme: count("NAO_CONFORME"),
    naoAplicavel: count("NA"),
    missingNotes,
    complete: answers.length > 0 && pending === 0 && missingNotes === 0,
  };
}
