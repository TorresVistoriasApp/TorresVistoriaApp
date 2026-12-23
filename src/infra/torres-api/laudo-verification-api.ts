import { z } from "zod";
import { createTorresApiClient, type TorresApiClient } from "@/infra/torres-api/http-client";

/**
 * Validação pública do laudo na API própria (P1.7.4), sem sessão.
 *
 * Contrato (server/src/modules/laudo-verification/laudo-verification.routes.ts):
 * - GET /api/v1/vistoria/public/laudos/:code, sem querystring e sem sessão (`session: "none"`).
 * - 200 `{ valid: false }`: código inválido OU inexistente (o servidor não diferencia).
 * - 200 `{ valid: true, laudoNumber, issuedAt, companyName, inspectionDate, integrity }`; `integrity` é `OK`
 *   (PDF gravado conferido), `FALHA` (PDF diferente do registrado) ou `INDISPONIVEL` (não deu para conferir).
 * - Erros: 429 (limite por IP), 503 (indisponível), 5xx. Viram `TorresApiError`, nunca "laudo não encontrado".
 *
 * Código fora do formato (o mesmo do CHECK do banco, conferido por teste com o padrão do servidor) nem sai daqui:
 * a resposta é `{ valid: false }`, igual à do servidor. Nenhum campo fora do contrato é aceito (`strict`).
 */

export const VISTORIA_PUBLIC_LAUDOS_PATH = "/vistoria/public/laudos";

/** Formato do código de verificação impresso no laudo (ex.: TV-K7M2-9XQH-4NWP). */
export const TORRES_VERIFICATION_CODE_PATTERN = /^TV-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;

export const TORRES_LAUDO_INTEGRITY_STATES = ["OK", "FALHA", "INDISPONIVEL"] as const;
export type TorresLaudoIntegrity = (typeof TORRES_LAUDO_INTEGRITY_STATES)[number];

export const torresLaudoVerificationSchema = z.discriminatedUnion("valid", [
  z.strictObject({ valid: z.literal(false) }),
  z.strictObject({
    valid: z.literal(true),
    laudoNumber: z.string().regex(/^TV-\d{4}-\d{6,10}$/),
    issuedAt: z.iso.datetime(),
    // Mesmo limite do CHECK tenants_display_name_check.
    companyName: z.string().min(1).max(200).nullable(),
    inspectionDate: z.iso.date().nullable(),
    integrity: z.enum(TORRES_LAUDO_INTEGRITY_STATES),
  }),
]);

export type TorresLaudoVerification = z.infer<typeof torresLaudoVerificationSchema>;

export interface TorresLaudoVerificationApi {
  /** Valida o laudo pelo código de verificação. Sem sessão; formato inválido nem chega ao servidor. */
  validateLaudo(code: string, options?: { signal?: AbortSignal }): Promise<TorresLaudoVerification>;
}

const NOT_FOUND: TorresLaudoVerification = Object.freeze({ valid: false as const });

export function createTorresLaudoVerificationApi(client: TorresApiClient = createTorresApiClient()): TorresLaudoVerificationApi {
  return {
    async validateLaudo(code, { signal } = {}) {
      if (typeof code !== "string" || !TORRES_VERIFICATION_CODE_PATTERN.test(code)) return NOT_FOUND;
      return client.request("GET", `${VISTORIA_PUBLIC_LAUDOS_PATH}/${code}`, {
        parse: (body) => torresLaudoVerificationSchema.parse(body),
        // Rota pública: nunca exige nem declara a sessão desta aba.
        session: "none",
        ...(signal ? { signal } : {}),
      });
    },
  };
}
