import helmet from "@fastify/helmet";
import rateLimit from "@fastify/rate-limit";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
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

/** Contrato único das respostas 429, em todas as camadas de limite. */
export function rateLimitedError(ttlMs: number): HttpError {
  return new HttpError(429, "RATE_LIMITED", "Muitas requisições. Tente novamente em instantes.", {
    retryAfterSeconds: Math.max(1, Math.ceil(ttlMs / 1000)),
  });
}

type LimitCheck = ReturnType<FastifyInstance["createRateLimit"]>;
export type RequestLimiter = (request: FastifyRequest, reply: FastifyReply) => Promise<void>;

/**
 * Aplica um limitador do `createRateLimit` (que só conta, sem responder nem
 * marcar a requisição). `informational`: expõe `x-ratelimit-*` — só o limite
 * geral, para os cabeçalhos não mudarem de significado entre camadas.
 */
function enforce(check: LimitCheck, options: { informational: boolean }): RequestLimiter {
  return async (request, reply) => {
    const result = await check(request);
    if (result.isAllowed) return;
    if (options.informational) {
      reply.header("x-ratelimit-limit", result.max);
      reply.header("x-ratelimit-remaining", result.remaining);
      reply.header("x-ratelimit-reset", result.ttlInSeconds);
    }
    if (!result.isExceeded) return;
    reply.header("retry-after", result.ttlInSeconds);
    throw rateLimitedError(result.ttl);
  };
}

/**
 * Rate limit em memória (P1.1A; ordem corrigida na P1.3.6.3).
 *
 * Ordem: o limite GERAL é um hook `onRequest` DA APLICAÇÃO, registrado aqui,
 * antes de CORS e de autenticação (registerAuth). Hooks da aplicação rodam na
 * ordem de registro e antes dos hooks de rota; por isso toda requisição — sem
 * cookie, com token forjado, com CSRF inválido, 404 — é contada e recusada com
 * 429 ANTES de qualquer consulta de sessão ao banco. (Antes da P1.3.6.3 o
 * plugin anexava o limite como hook DE ROTA, depois da autenticação.)
 *
 * - Plugin com `global: false`: ele não anexa hooks de rota por conta própria;
 *   o hook geral usa o contador raiz (`createRateLimit()` sem opções), que não
 *   marca a requisição — sem contagem dupla nem limitador "pulado".
 * - Rota com limite próprio (`config.rateLimit`, ex.: `/health`): o plugin
 *   aplica só esse limite, com contador próprio, e o hook geral a ignora.
 *   Rotas sob `/api/` NÃO podem fazer isso (o limite próprio rodaria depois da
 *   autenticação): a configuração é recusada no registro. Limites ADICIONAIS
 *   de rotas da API usam `createRouteLimiter`.
 * - Chave: `request.ip` (resolvido pelo `trustProxy`; nunca `X-Forwarded-For`
 *   de conexão fora das faixas confiáveis), IPv6 agrupado em /64.
 * - Memória é por processo (ver docs/backend-rate-limit.md): com várias
 *   instâncias, o limite efetivo se multiplica; exige armazenamento
 *   compartilhado ou limite na borda antes de escalar horizontalmente.
 */
export async function registerRateLimit(app: FastifyInstance, config: ApiConfig["rateLimit"]): Promise<void> {
  if (!config.enabled) return;

  await app.register(rateLimit, {
    global: false,
    max: config.max,
    timeWindow: config.windowMs,
    errorResponseBuilder: (_request, context) => rateLimitedError(context.ttl),
  });

  app.addHook("onRoute", (route) => {
    if (route.config?.rateLimit != null && route.url.startsWith("/api/")) {
      throw new Error(
        `Rota ${route.url}: config.rateLimit não é aceito em rotas da API (rodaria depois da autenticação); ` +
          "use createRouteLimiter para limites adicionais.",
      );
    }
  });

  const limitGlobally = enforce(app.createRateLimit(), { informational: true });
  app.addHook("onRequest", async (request, reply) => {
    // Rota com limite próprio: só ele (hook de rota do plugin). 404 não tem configuração de rota.
    if (!request.is404 && request.routeOptions.config?.rateLimit != null) return;
    await limitGlobally(request, reply);
  });
}

export interface RouteLimiterOptions {
  max: number;
  timeWindowMs: number;
  /** Chave do contador; padrão: IP do cliente (como o limite geral). Nunca use token bruto. */
  key?: (request: FastifyRequest) => string;
}

/**
 * Limite ADICIONAL para uma rota (P1.3.6.3), com contador próprio e
 * independente do geral. Para usar como hook de rota (`onRequest`), portanto
 * DEPOIS da autenticação — o limite geral já protegeu antes. `null` com rate
 * limit desligado (só fora de production).
 */
export function createRouteLimiter(app: FastifyInstance, options: RouteLimiterOptions): RequestLimiter | null {
  if (!app.hasDecorator("createRateLimit")) return null;
  const check = app.createRateLimit({
    max: options.max,
    timeWindow: options.timeWindowMs,
    ...(options.key ? { keyGenerator: options.key } : {}),
  });
  return enforce(check, { informational: false });
}
