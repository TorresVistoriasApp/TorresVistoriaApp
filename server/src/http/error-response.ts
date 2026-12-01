/** Formato único de erro da API: `{ error: { code, message, requestId, details? } }`. */
export const ERROR_RESPONSE_SCHEMA_ID = "ErrorResponse";

export const errorResponseSchema = {
  $id: ERROR_RESPONSE_SCHEMA_ID,
  type: "object",
  description: "Envelope padrão de erro.",
  required: ["error"],
  properties: {
    error: {
      type: "object",
      required: ["code", "message", "requestId"],
      properties: {
        code: { type: "string", examples: ["ROUTE_NOT_FOUND"] },
        message: { type: "string", examples: ["Rota não encontrada."] },
        requestId: { type: "string" },
        details: {},
      },
    },
  },
} as const;

export const errorResponseRef = { $ref: `${ERROR_RESPONSE_SCHEMA_ID}#` } as const;

export interface ErrorBody {
  error: {
    code: string;
    message: string;
    requestId: string;
    details?: unknown;
  };
}

export function errorBody(code: string, message: string, requestId: string, details?: unknown): ErrorBody {
  return { error: { code, message, requestId, ...(details === undefined ? {} : { details }) } };
}
