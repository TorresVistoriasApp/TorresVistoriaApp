import { z } from "zod";

export const inspectionTypeSchema = z.object({
  name: z.string().min(2, "Nome obrigatório").max(120),
  amount: z.coerce.number().min(0, "Valor inválido").max(999_999),
  is_active: z.boolean().default(true),
  sort_order: z.coerce.number().int().min(0).default(0),
});

// Zod 4 aplica `.default()` mesmo após `.partial()`; sem padrões aqui, uma atualização
// parcial não reativa o tipo nem zera a ordem (comportamento do Zod 3).
export const inspectionTypeUpdateSchema = inspectionTypeSchema.partial().extend({
  is_active: z.boolean().optional(),
  sort_order: z.coerce.number().int().min(0).optional(),
});

export type InspectionTypeInput = z.infer<typeof inspectionTypeSchema>;
/** Valores do formulário (entrada do schema, antes de coerção e defaults). */
export type InspectionTypeFormValues = z.input<typeof inspectionTypeSchema>;
export type InspectionTypeUpdateInput = z.infer<typeof inspectionTypeUpdateSchema>;
