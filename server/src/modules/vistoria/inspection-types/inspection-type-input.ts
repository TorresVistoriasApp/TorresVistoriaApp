import { z } from "zod";
import { HttpError } from "../../../shared/errors/http-error.ts";

/**
 * Entrada do cadastro e da edição do catálogo (P1.7.5), com as MESMAS regras do banco (CHECKs de
 * create-vistoria-inspection-types), conferidas antes de qualquer consulta:
 * - `name`: aparado nas pontas; 1 a 120 caracteres (contados em UTF-16, o que é mais estrito que o `char_length`
 *   do banco e igual ao contrato de leitura); sem caracteres de controle. Nome repetido na empresa (sem diferenciar
 *   maiúsculas) é decidido pelo índice único do banco (409).
 * - `price`: decimal em TEXTO com exatamente 2 casas, sem sinal e sem zeros à esquerda (ex.: "350.00", "0.00"),
 *   até 10 dígitos inteiros, como `numeric(12,2)` e como a leitura devolve. Nunca número JSON (sem arredondamento
 *   de ponto flutuante).
 * Empresa, ativo/inativo e ordem não são entrada: a empresa vem da sessão, e os demais ficam como estão.
 */

export const INSPECTION_TYPE_NAME_MAX = 120;
export const INSPECTION_TYPE_PRICE_PATTERN = /^(?:0|[1-9]\d{0,9})\.\d{2}$/;
export const INSPECTION_TYPE_FIELDS = ["name", "price"] as const;

// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;

const nameSchema = z
  .string()
  .transform((value) => value.trim())
  .pipe(
    z
      .string()
      .min(1, "obrigatório")
      .max(INSPECTION_TYPE_NAME_MAX, `no máximo ${INSPECTION_TYPE_NAME_MAX} caracteres`)
      .refine((value) => !CONTROL_CHARS.test(value), "não pode ter caracteres de controle"),
  );

const priceSchema = z.string().regex(INSPECTION_TYPE_PRICE_PATTERN, "decimal com 2 casas, sem sinal (ex.: 350.00)");

const createSchema = z.strictObject({ name: nameSchema, price: priceSchema });
const updateSchema = z
  .strictObject({ name: nameSchema.optional(), price: priceSchema.optional() })
  .refine((value) => value.name !== undefined || value.price !== undefined, "informe ao menos um campo");

export interface CreateInspectionTypeInput {
  name: string;
  price: string;
}

export interface UpdateInspectionTypeInput {
  name?: string;
  price?: string;
}

function validationError(issues: z.core.$ZodIssue[]): HttpError {
  return new HttpError(
    400,
    "VALIDATION_ERROR",
    "Requisição inválida.",
    issues.map((issue) => ({ location: "body", path: `/${issue.path.map(String).join("/")}`, rule: issue.code, message: issue.message })),
  );
}

export function parseCreateInspectionType(body: unknown): CreateInspectionTypeInput {
  const parsed = createSchema.safeParse(body ?? {});
  if (!parsed.success) throw validationError(parsed.error.issues);
  return { name: parsed.data.name, price: parsed.data.price };
}

export function parseUpdateInspectionType(body: unknown): UpdateInspectionTypeInput {
  const parsed = updateSchema.safeParse(body ?? {});
  if (!parsed.success) throw validationError(parsed.error.issues);
  return {
    ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
    ...(parsed.data.price !== undefined ? { price: parsed.data.price } : {}),
  };
}
