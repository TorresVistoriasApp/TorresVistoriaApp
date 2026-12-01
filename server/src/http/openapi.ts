import swagger from "@fastify/swagger";
import swaggerUi from "@fastify/swagger-ui";
import type { FastifyInstance } from "fastify";
import { SERVICE_NAME, type ApiConfig } from "../config/env.ts";

export const DOCS_ROUTE_PREFIX = "/docs";

/**
 * Documentação OpenAPI gerada a partir dos schemas das rotas.
 * Habilitada só quando `docsEnabled` (padrão: development; bloqueada em production).
 * JSON em `/docs/json`, interface em `/docs`.
 */
export function registerOpenApi(app: FastifyInstance, config: ApiConfig): void {
  if (!config.docsEnabled) return;

  // Registrado na instância raiz (antes das rotas) para enxergar todas elas.
  void app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Torres API",
        description: `Backend próprio do Ecossistema Torres (${SERVICE_NAME}).`,
        version: config.version ?? "0.0.0-dev",
      },
      tags: [{ name: "system", description: "Disponibilidade e operação" }],
    },
    refResolver: {
      buildLocalReference: (json, _baseUri, _fragment, index) =>
        typeof json.$id === "string" ? json.$id : `def-${index}`,
    },
  });

  void app.register(swaggerUi, {
    routePrefix: DOCS_ROUTE_PREFIX,
    // Exceção à CSP global ('none'): só neste escopo, a CSP do próprio pacote,
    // que libera apenas seus scripts/estilos (por hash), sem 'unsafe-inline'.
    staticCSP: true,
    // Docs existem só fora de production e são servidas por http local; a diretiva
    // upgrade-insecure-requests faria o navegador pedir os assets via https e quebrar a página.
    transformStaticCSP: (header) => header.replace(/\s*upgrade-insecure-requests;?/, "").trim(),
    uiConfig: { docExpansion: "list", deepLinking: false },
  });
}
