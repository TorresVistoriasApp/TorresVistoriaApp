import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance } from "fastify";
import type { ApiConfig } from "../config/env.ts";
import { HttpError } from "../shared/errors/http-error.ts";

/**
 * Cabeçalhos de segurança HTTP (helmet) para uma API JSON.
 *
 * A API não serve HTML: a CSP global nega tudo (`default-src 'none'`) e
 * proíbe enquadramento. Exceção documentada: as rotas `/docs` (Swagger UI,
 * só fora de production) recebem a CSP própria do @fastify/swagger-ui
 * (`staticCSP`), que libera apenas os scripts/estilos do pacote. Essa
 * exceção fica restrita ao escopo do plugin de docs e não altera as demais rotas.
 *
 * HSTS é enviado em todos os ambientes: navegadores o ignoram em http (local)
 * e ele protege quando houver TLS. Nenhuma diretiva é afrouxada em development.
 */
export async function registerSecurityHeaders(app: FastifyInstance): Promise<void> {
  await app.register(helmet, {
    global: true,
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        "default-src": ["'none'"],
        "base-uri": ["'none'"],
        "form-action": ["'none'"],
        "frame-ancestors": ["'none'"],
      },
    },
    crossOriginResourcePolicy: { policy: "same-origin" },
    crossOriginOpenerPolicy: { policy: "same-origin" },
    referrerPolicy: { policy: "no-referrer" },
    strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true, preload: false },
    xFrameOptions: { action: "deny" },
    // Desnecessário para JSON e inócuo; desligado para não sugerir proteção que não existe.
    xXssProtection: false,
  });
}

/**
 * Rate limit global em memória.
 *
 * - A chave é o gerador padrão do plugin: `request.ip` (resolvido pelo
 *   `trustProxy` da P1.1A), com IPv6 agrupado por sub-rede para impedir que
 *   um cliente contorne o limite trocando de endereço dentro do mesmo bloco.
 *   Sem proxy confiável é o IP do socket e `X-Forwarded-For` é ignorado; com
 *   proxy confiável, só saltos dentro das faixas configuradas são considerados.
 * - Rotas podem ajustar o limite via `config: { rateLimit: { max } }`.
 * - Memória é por processo: com várias instâncias, use armazenamento
 *   compartilhado (fase futura). Não há Redis nesta etapa.
 *
 * Retorna o preHandler para limitar também a rota 404 (varredura de rotas).
 */
export async function registerRateLimit(app: FastifyInstance, config: ApiConfig["rateLimit"]) {
  if (!config.enabled) return undefined;

  await app.register(rateLimit, {
    global: true,
    max: config.max,
    timeWindow: config.windowMs,
    errorResponseBuilder: (_request, context) =>
      new HttpError(context.statusCode, "RATE_LIMITED", "Muitas requisições. Tente novamente em instantes.", {
        retryAfterSeconds: Math.max(1, Math.ceil(context.ttl / 1000)),
      }),
  });

  return app.rateLimit();
}
