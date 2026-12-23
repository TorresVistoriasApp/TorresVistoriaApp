import { randomUUID } from "node:crypto";
import type { FastifyServerOptions } from "fastify";
import type { ApiConfig } from "../../config/env.ts";
import { sanitizeLogObject, scrubString, serializeError } from "./sanitize.ts";

/** Fluxo de destino dos logs (stdout por padrão; testes injetam um coletor). */
export interface LogDestination {
  write(chunk: string): void;
}

const REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,64}$/;

/** Caminho sem query string: parâmetros de URL podem carregar tokens ou dados pessoais. */
export function pathWithoutQuery(url: string): string {
  const index = url.search(/[?#]/);
  return index === -1 ? url : url.slice(0, index);
}

/**
 * Caminhos cujo restante é um código que não vai para o log: o código de verificação da validação pública do laudo
 * (P1.7.4) dá acesso aos dados do laudo a quem o tiver. Comparação sem caixa (o roteamento diferencia, o log não).
 */
const SECRET_PATH_PREFIXES: readonly string[] = Object.freeze(["/api/v1/vistoria/public/laudos/"]);

/** Caminho para o log: sem query string e com os códigos secretos mascarados. */
export function logPath(url: string): string {
  const path = pathWithoutQuery(url);
  const lower = path.toLowerCase();
  const prefix = SECRET_PATH_PREFIXES.find((candidate) => lower.startsWith(candidate));
  return prefix ? `${path.slice(0, prefix.length)}[REDACTED]` : path;
}

/**
 * Identificador de correlação da requisição.
 *
 * Por padrão a API gera o próprio UUID e ignora `x-request-id` do cliente.
 * Só com `trustExternal` (proxy confiável configurado, que define ou
 * sobrescreve o cabeçalho) um valor bem formado é reaproveitado.
 */
export function resolveRequestId(header: string | string[] | undefined, trustExternal: boolean): string {
  if (trustExternal && typeof header === "string" && REQUEST_ID_PATTERN.test(header)) return header;
  return randomUUID();
}

type LogMethodArgs = [unknown, ...unknown[]];

/**
 * Logger estruturado (pino, embutido no Fastify).
 *
 * Toda chamada de log passa por `hooks.logMethod`, que aplica a política de
 * `sanitize.ts` ao objeto e às strings antes da serialização. Assim a proteção
 * não depende de quem escreve o log nem do formato do objeto.
 * O `redact` de cabeçalhos é uma barreira extra e barata.
 */
export function buildLoggerOptions(
  config: Pick<ApiConfig, "logLevel">,
  destination?: LogDestination,
): NonNullable<FastifyServerOptions["logger"]> {
  return {
    level: config.logLevel,
    hooks: {
      logMethod(inputArgs, method) {
        const args = inputArgs as unknown as LogMethodArgs;
        const sanitized = args.map((arg, index) =>
          index === 0 ? sanitizeLogObject(arg) : typeof arg === "string" ? scrubString(arg) : arg,
        );
        return method.apply(this, sanitized as Parameters<typeof method>);
      },
    },
    redact: {
      paths: [
        "req.headers.authorization",
        "req.headers.cookie",
        'req.headers["x-api-key"]',
        'res.headers["set-cookie"]',
      ],
      censor: "[REDACTED]",
    },
    serializers: {
      req: (request: { method: string; url: string }) => ({
        method: request.method,
        path: scrubString(logPath(request.url), 200),
      }),
      res: (reply: { statusCode: number }) => ({ statusCode: reply.statusCode }),
      // O tipo do Fastify exige `stack: string`; sem frames, fica vazio.
      err: (error: unknown) => {
        const serialized = serializeError(error);
        return { ...serialized, stack: serialized.stack ?? "" };
      },
    },
    ...(destination ? { stream: destination } : {}),
  };
}
