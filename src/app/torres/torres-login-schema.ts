import { z } from "zod";
import { loginSchema } from "@/core/auth/schemas/auth";

/**
 * Senha: qualquer texto não vazio, como no contrato da API Torres. Conferir
 * complexidade no LOGIN recusaria contas válidas cuja senha não segue a política
 * do fluxo Supabase.
 */
export const torresLoginSchema = loginSchema.extend({ password: z.string().min(1, "Informe a senha.") });
