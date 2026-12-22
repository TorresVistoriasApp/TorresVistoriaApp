import { z } from "zod";
import { HttpError } from "../../../shared/errors/http-error.ts";

/**
 * Avaliação técnica da vistoria (P1.6.10): parecer e observações técnicas, como no laudo do legado
 * (src/modules/torres-vistoria/schemas/vistoria.ts). Editável só no rascunho; obrigatória para concluir.
 *
 * - Parecer: APROVADO, APROVADO_COM_OBSERVACOES ou REPROVADO (os do legado); `null` limpa.
 * - Observações: texto livre de várias linhas, aparado, até 5000 caracteres (limite do legado), sem caractere de
 *   controle além da quebra de linha; vazio → `null`. Para concluir, pelo menos 10 caracteres (regra do legado).
 * - `rowVersion`: versão esperada da avaliação (0 = ainda não gravada), concorrência otimista.
 * Empresa, conta e vistoria nunca vêm do corpo.
 */

export const INSPECTION_OPINIONS = ["APROVADO", "APROVADO_COM_OBSERVACOES", "REPROVADO"] as const;
export type InspectionOpinion = (typeof INSPECTION_OPINIONS)[number];
export const TECHNICAL_NOTES_LIMITS = Object.freeze({ completionMin: 10, max: 5000 });
export const ASSESSMENT_ROW_VERSION_LIMITS = Object.freeze({ min: 0, max: 2_147_483_647 });

// eslint-disable-next-line no-control-regex
const CONTROL_EXCEPT_NEWLINE = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/;

const technicalNotes = z
  .string()
  .nullable()
  .transform((value) => {
    if (value === null) return null;
    const normalized = value.replace(/\r\n?/g, "\n").trim();
    return normalized === "" ? null : normalized;
  })
  .refine((value) => value === null || ([...value].length <= TECHNICAL_NOTES_LIMITS.max && !CONTROL_EXCEPT_NEWLINE.test(value)), {
    message: `deve ter até ${TECHNICAL_NOTES_LIMITS.max} caracteres, sem caracteres de controle além da quebra de linha`,
  });

export const saveAssessmentSchema = z
  .object({
    opinion: z.enum(INSPECTION_OPINIONS).nullable(),
    technicalNotes,
    rowVersion: z.number().int().min(ASSESSMENT_ROW_VERSION_LIMITS.min).max(ASSESSMENT_ROW_VERSION_LIMITS.max),
  })
  .strict();

export interface SaveAssessmentInput {
  opinion: InspectionOpinion | null;
  technicalNotes: string | null;
  rowVersion: number;
}

export function parseSaveAssessment(body: unknown): SaveAssessmentInput {
  const parsed = saveAssessmentSchema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpError(
      400,
      "VALIDATION_ERROR",
      "Requisição inválida.",
      parsed.error.issues.map((issue) => ({ location: "body" as const, path: `/${issue.path.map(String).join("/")}`, rule: issue.code, message: issue.message })),
    );
  }
  return parsed.data;
}

/** Conclusão: a versão esperada da VISTORIA. */
export const completeInspectionSchema = z.object({ rowVersion: z.number().int().min(1).max(2_147_483_647) }).strict();

export function parseCompleteInspection(body: unknown): number {
  const parsed = completeInspectionSchema.safeParse(body ?? {});
  if (!parsed.success) {
    throw new HttpError(
      400,
      "VALIDATION_ERROR",
      "Requisição inválida.",
      parsed.error.issues.map((issue) => ({ location: "body" as const, path: `/${issue.path.map(String).join("/")}`, rule: issue.code, message: issue.message })),
    );
  }
  return parsed.data.rowVersion;
}
