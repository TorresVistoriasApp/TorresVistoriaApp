import type { FastifyCorsOptions } from "@fastify/cors";
import type { FastifyRequest } from "fastify";
import type { SessionConfig } from "../../../config/env.ts";
import { pathWithoutQuery } from "../../../infra/logging/logger.ts";
import { productFromPath } from "../products.ts";

/**
 * Política CORS coerente com o CSRF (P1.3.3B.2).
 *
 * Relação entre as duas configurações:
 * - CSRF (`AUTH_<PRODUTO>_ORIGINS`) é a proteção. Decide se uma requisição
 *   mutável com cookie de sessão é aceita. CORS NÃO a substitui.
 * - CORS só controla o que o NAVEGADOR permite a uma página de outra origem
 *   enviar e ler. Na topologia A1 (mesma origem) o navegador nem usa CORS.
 * - Rotas `/api/v1/<produto>`: CORS libera EXATAMENTE as origens do CSRF
 *   daquele produto (com credenciais). Assim uma origem aceita pelo CSRF não é
 *   barrada pelo CORS, e a origem de um produto nunca é liberada no outro.
 *   `API_CORS_ORIGINS` não vale nessas rotas.
 * - Demais rotas (ex.: /health): `API_CORS_ORIGINS`, como antes.
 * - Cabeçalhos aceitos de forma explícita (sem refletir o que o navegador
 *   pedir): `Content-Type`, `X-Torres-Request` e `X-Torres-Session`. Exposto: `x-request-id`.
 *
 * O produto vem do padrão da rota atendida; no preflight (rota OPTIONS
 * genérica do plugin) ou em 404, do caminho pedido. Rotas de produto ficam
 * obrigatoriamente sob o prefixo (auth-plugin.ts), então os dois coincidem.
 */

export const CORS_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
export const CORS_ALLOWED_HEADERS = ["Content-Type", "X-Torres-Request", "X-Torres-Session"] as const;
export const CORS_EXPOSED_HEADERS = ["x-request-id"] as const;

export interface CorsPolicyConfig {
  /** `API_CORS_ORIGINS`: rotas fora de `/api/v1/<produto>`. */
  corsOrigins: readonly string[];
  session: SessionConfig;
}

/** Há alguma origem para CORS? Sem nenhuma, o plugin nem é registrado. */
export function hasCorsOrigins(config: CorsPolicyConfig): boolean {
  return (
    config.corsOrigins.length > 0 ||
    Object.values(config.session.products).some((product) => product.allowedOrigins.length > 0)
  );
}

/** Origens liberadas para o caminho: as do produto (se for rota de produto) ou `API_CORS_ORIGINS`. */
export function corsOriginsForPath(config: CorsPolicyConfig, path: string): readonly string[] {
  const product = productFromPath(pathWithoutQuery(path));
  return product ? config.session.products[product].allowedOrigins : config.corsOrigins;
}

function pathForCors(request: FastifyRequest): string {
  const routeUrl = request.routeOptions.url;
  // Preflight cai na rota OPTIONS genérica do plugin ("*"); 404 não tem rota.
  return request.is404 || !routeUrl || routeUrl === "*" ? request.url : routeUrl;
}

/** Opções do `@fastify/cors` por requisição (`delegator`). */
export function corsOptionsFor(config: CorsPolicyConfig, request: FastifyRequest): FastifyCorsOptions {
  const origins = corsOriginsForPath(config, pathForCors(request));
  return {
    // Sem origem liberada: nenhum cabeçalho CORS (e preflight não é atendido).
    origin: origins.length > 0 ? [...origins] : false,
    credentials: true,
    methods: [...CORS_METHODS],
    allowedHeaders: [...CORS_ALLOWED_HEADERS],
    exposedHeaders: [...CORS_EXPOSED_HEADERS],
  };
}
