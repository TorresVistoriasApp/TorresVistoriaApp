/**
 * Erro de domínio/aplicação com status HTTP explícito.
 *
 * `message` e `details` são enviados ao cliente: nunca inclua SQL, segredos,
 * dados pessoais ou detalhes internos. Para falhas inesperadas, lance um
 * `Error` comum — o handler central responde 500 com mensagem genérica.
 */
export class HttpError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "HttpError";
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
  }
}
