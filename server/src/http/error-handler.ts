import type {
  FastifyError,
  FastifyInstance,
  FastifyReply,
  FastifyRequest,
  preHandlerAsyncHookHandler,
} from "fastify";
import { errorBody } from "./error-response.ts";
import { HttpError } from "../shared/errors/http-error.ts";

const CLIENT_ERROR_CODES: Record<number, { code: string; message: string }> = {
  400: { code: "BAD_REQUEST", message: "Requisição inválida." },
  401: { code: "UNAUTHORIZED", message: "Autenticação necessária." },
  403: { code: "FORBIDDEN", message: "Acesso negado." },
  404: { code: "NOT_FOUND", message: "Recurso não encontrado." },
  405: { code: "METHOD_NOT_ALLOWED", message: "Método não permitido." },
  406: { code: "NOT_ACCEPTABLE", message: "Formato de resposta não suportado." },
  413: { code: "PAYLOAD_TOO_LARGE", message: "Corpo da requisição muito grande." },
  415: { code: "UNSUPPORTED_MEDIA_TYPE", message: "Tipo de conteúdo não suportado." },
  429: { code: "TOO_MANY_REQUESTS", message: "Muitas requisições. Tente novamente em instantes." },
};

const INTERNAL_MESSAGE = "Erro interno do servidor.";

export interface ErrorHandlingOptions {
  /** Só em development: devolve a mensagem original de erros 500. Stack nunca é enviada. */
  exposeInternalMessages: boolean;
  /** Executado antes do 404 (ex.: rate limit, para conter varredura de rotas). */
  notFoundPreHandler?: preHandlerAsyncHookHandler;
}

/**
 * Registra o tratamento central de erros e de rota inexistente.
 * Deve ser chamado na instância raiz (fora de plugins encapsulados).
 */
export function registerErrorHandling(app: FastifyInstance, options: ErrorHandlingOptions): void {
  app.setErrorHandler((error: FastifyError, request, reply) => {
    if (error.validation) {
      const details = error.validation.map((issue) => ({
        location: error.validationContext ?? "request",
        path: issue.instancePath || "/",
        rule: issue.keyword,
        message: issue.message ?? "valor inválido",
      }));
      request.log.info({ code: "VALIDATION_ERROR", issues: details.length }, "request validation failed");
      return reply
        .status(400)
        .send(errorBody("VALIDATION_ERROR", "Requisição inválida.", request.id, details));
    }

    if (error instanceof HttpError) {
      if (error.statusCode >= 500) request.log.error({ err: error }, "http error");
      else request.log.info({ code: error.code, statusCode: error.statusCode }, "http error");
      return reply
        .status(error.statusCode)
        .send(errorBody(error.code, error.message, request.id, error.details));
    }

    const statusCode = error.statusCode ?? 500;
    if (statusCode >= 400 && statusCode < 500) {
      const known = CLIENT_ERROR_CODES[statusCode] ?? { code: "CLIENT_ERROR", message: "Requisição inválida." };
      request.log.info({ code: known.code, statusCode, fastifyCode: error.code }, "client error");
      return reply.status(statusCode).send(errorBody(known.code, known.message, request.id));
    }

    if (statusCode === 503) {
      // Timeout do handler (FST_ERR_HANDLER_TIMEOUT) ou servidor encerrando.
      request.log.warn({ err: error, statusCode }, "service unavailable");
      return reply
        .status(503)
        .send(errorBody("SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.", request.id));
    }

    request.log.error({ err: error }, "unhandled error");
    const message = options.exposeInternalMessages && error.message ? error.message : INTERNAL_MESSAGE;
    return reply.status(500).send(errorBody("INTERNAL_ERROR", message, request.id));
  });

  const notFound = (request: FastifyRequest, reply: FastifyReply) => {
    reply.status(404).send(errorBody("ROUTE_NOT_FOUND", "Rota não encontrada.", request.id));
  };
  if (options.notFoundPreHandler) {
    app.setNotFoundHandler({ preHandler: options.notFoundPreHandler }, notFound);
  } else {
    app.setNotFoundHandler(notFound);
  }
}
