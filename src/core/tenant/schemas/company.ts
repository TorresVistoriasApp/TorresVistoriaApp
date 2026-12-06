import { z } from "zod";

const cpfCnpjDigitsRegex = /^(\d{11}|\d{14})$/;

const optionalText = (max: number) =>
  z.string().max(max).optional().nullable().or(z.literal(""));

const optionalCpfCnpj = z
  .string()
  .max(18)
  .optional()
  .nullable()
  .or(z.literal(""))
  .transform((value) => (value ?? "").replace(/\D/g, ""))
  .refine((digits) => !digits || cpfCnpjDigitsRegex.test(digits), {
    message: "Informe um CPF (11 dígitos) ou CNPJ (14 dígitos) válido",
  });

export const companyAddressSchema = z.object({
  address_cep: optionalText(9),
  address_street: optionalText(200),
  address_number: optionalText(20),
  address_complement: optionalText(200),
  address_neighborhood: optionalText(120),
  address_city: optionalText(120),
  address_state: optionalText(2),
});

const hexColor = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "Cor inválida");

const companyIdentityFields = z.object({
  trade_name: z.string().min(2, "Nome fantasia obrigatório").max(200),
  legal_name: optionalText(200),
  document: optionalCpfCnpj,
});

export const companyIdentitySchema = companyIdentityFields.merge(companyAddressSchema);

export const companySchema = companyIdentityFields
  .extend({
    primary_color: hexColor,
    secondary_color: hexColor,
  })
  .merge(companyAddressSchema);

export const settingsSchema = z.object({
  theme_mode: z.literal("light"),
  legal_footer: z.string().max(2000).optional().nullable().or(z.literal("")),
  signature_image_url: z.string().url().optional().nullable().or(z.literal("")),
  watermark_enabled: z.boolean(),
});

export type CompanyInput = z.infer<typeof companySchema>;
/** Valores do formulário (entrada do schema, antes da normalização do documento). */
export type CompanyFormValues = z.input<typeof companySchema>;
export type CompanyIdentityInput = z.infer<typeof companyIdentitySchema>;
export type SettingsInput = z.infer<typeof settingsSchema>;
