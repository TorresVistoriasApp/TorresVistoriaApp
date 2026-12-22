import type { FastifyPluginAsync } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { tenantScopeOf } from "../../auth/tenant-scope.ts";
import type { InspectionReportService } from "./report-service.ts";

/**
 * P1.6.9 — relatório em PDF da vistoria.
 *
 * GET /api/v1/vistoria/inspections/:id/report → 200 `application/pdf` (download), gerado na hora, nada gravado.
 *
 * Mesma política do detalhe, do checklist e das fotos: TENANT_MEMBER (SUPER_ADMIN e INSPECTOR); INSPECTOR só nas
 * vistorias em que é o responsável. Empresa e conta só pelo TenantScope (nenhum parâmetro além do id no caminho;
 * nenhuma query string). Fora do escopo, excluída ou inexistente: 404, sem distinguir. Sem banco: 503. Muitas
 * gerações ao mesmo tempo: 503 REPORT_BUSY. Falha na impressão: 500 REPORT_GENERATION_FAILED.
 *
 * Resposta privada: `Cache-Control: private, no-store`, `nosniff` e `attachment` com nome fixo (só o número).
 * Sem rota HEAD automática: HEAD geraria o PDF inteiro só para descartar o corpo.
 */

export const INSPECTION_REPORT_URL = "/api/v1/vistoria/inspections/:id/report";
/** Prazo padrão da geração (o app limita ao tempo de inatividade da conexão). */
export const REPORT_TIMEOUT_MS = 90_000;

export interface ReportRouteOptions {
  /** `null` sem banco: 503. */
  service: InspectionReportService | null;
  /** Prazo da geração (maior que o das demais rotas: o relatório busca e reduz as fotos). */
  timeoutMs: number;
}

const MEMBER_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } as const;

const inspectionParams = {
  type: "object",
  required: ["id"],
  propertyNames: { enum: ["id"] },
  properties: { id: { type: "string", format: "uuid" } },
} as const;
const emptyQuery = { type: "object", maxProperties: 0 } as const;

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 404: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };
const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");

export const reportRoutes: FastifyPluginAsync<ReportRouteOptions> = async (app, options) => {
  app.get<{ Params: { id: string } }>(
    INSPECTION_REPORT_URL,
    {
      config: { auth: MEMBER_POLICY },
      exposeHeadRoute: false,
      handlerTimeout: options.timeoutMs,
      schema: {
        tags: ["vistoria"],
        summary: "Relatório da vistoria em PDF (gerado na hora, no escopo da sessão; download privado)",
        params: inspectionParams,
        querystring: emptyQuery,
        response: errorResponses,
      },
    },
    async (request, reply) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      const report = await options.service.generate(scope, request.params.id, { signal: request.signal });
      return reply
        .header("content-type", "application/pdf")
        .header("cache-control", "private, no-store")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", `attachment; filename="${report.fileName}"`)
        .send(report.pdf);
    },
  );
};
