import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { errorResponseRef } from "../../../http/error-response.ts";
import { HttpError } from "../../../shared/errors/http-error.ts";
import { tenantScopeOf } from "../../auth/tenant-scope.ts";
import { CHECKLIST_NOTES_MAX, CHECKLIST_ROW_VERSION_LIMITS, CHECKLIST_STATUSES, parseSaveChecklistItem } from "./checklist-input.ts";
import type { ChecklistService } from "./checklist-service.ts";

/**
 * P1.6.5 — checklist da vistoria.
 *
 * - GET /inspections/:id/checklist: catálogo fixo com a resposta de cada item e o resumo (pendentes, apontamentos
 *   sem observação, completo). Qualquer status da vistoria, no escopo da sessão.
 * - PUT /inspections/:id/checklist/items: grava UM item (categoria + nome, status, observação) com a versão do
 *   ITEM (`rowVersion`; 0 = ainda sem resposta). Só rascunho. Concorrência otimista por item: 409
 *   CHECKLIST_ITEM_VERSION_CONFLICT sem sobrescrever; a versão da vistoria não muda.
 *
 * Mesma política das vistorias: TENANT_MEMBER (SUPER_ADMIN e INSPECTOR); INSPECTOR só nas vistorias em que é o
 * responsável. Empresa e conta só pelo TenantScope; o corpo recusa qualquer outro nome (`propertyNames` → 400).
 * Fora do escopo, excluída ou inexistente: 404, sem distinguir.
 */

export const INSPECTION_CHECKLIST_URL = "/api/v1/vistoria/inspections/:id/checklist";
export const INSPECTION_CHECKLIST_ITEMS_URL = "/api/v1/vistoria/inspections/:id/checklist/items";

export interface ChecklistRouteOptions {
  /** `null` sem banco: 503. */
  service: ChecklistService | null;
}

const MEMBER_POLICY = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } } as const;
const uuid = { type: "string", format: "uuid" } as const;

const paramsSchema = {
  type: "object",
  required: ["id"],
  propertyNames: { enum: ["id"] },
  properties: { id: uuid },
} as const;

const saveBodyProperties = {
  category: { type: "string", minLength: 1, maxLength: 40 },
  itemName: { type: "string", minLength: 1, maxLength: 120 },
  status: { type: "string", enum: [...CHECKLIST_STATUSES] },
  // Limite estrutural folgado (CRLF, espaços nas pontas); o limite real, depois de normalizado, fica no Zod.
  notes: { type: ["string", "null"], maxLength: CHECKLIST_NOTES_MAX * 2 },
  rowVersion: { type: "integer", minimum: CHECKLIST_ROW_VERSION_LIMITS.min, maximum: CHECKLIST_ROW_VERSION_LIMITS.max },
} as const;

const saveBodySchema = {
  type: "object",
  required: ["category", "itemName", "status", "notes", "rowVersion"],
  propertyNames: { enum: Object.keys(saveBodyProperties) },
  properties: saveBodyProperties,
} as const;

/** Tipo JSON ORIGINAL de cada campo, antes da coerção do ajv (mesma regra das escritas de vistoria). */
function rejectCoercibleBodyTypes(request: FastifyRequest): Promise<void> {
  const body: unknown = request.body;
  if (body === null || typeof body !== "object" || Array.isArray(body)) return Promise.resolve();
  const issues: { location: "body"; path: string; rule: "type"; message: string }[] = [];
  for (const [name, value] of Object.entries(body)) {
    if (!Object.hasOwn(saveBodyProperties, name)) continue;
    const declared = saveBodyProperties[name as keyof typeof saveBodyProperties].type;
    const types: readonly string[] = typeof declared === "string" ? [declared] : declared;
    const matches = types.some((type) =>
      type === "null" ? value === null : type === "string" ? typeof value === "string" : type === "integer" ? typeof value === "number" : false,
    );
    if (!matches) issues.push({ location: "body", path: `/${name}`, rule: "type", message: `deve ser do tipo ${types.join(" ou ")}` });
  }
  if (issues.length > 0) return Promise.reject(new HttpError(400, "VALIDATION_ERROR", "Requisição inválida.", issues));
  return Promise.resolve();
}

const statusSchema = { type: "string", enum: [...CHECKLIST_STATUSES] } as const;
const notesSchema = { type: ["string", "null"] } as const;
const itemSchema = {
  type: "object",
  required: ["name", "criteria", "status", "notes", "rowVersion", "updatedAt"],
  additionalProperties: false,
  properties: {
    name: { type: "string" },
    criteria: { type: "string" },
    status: statusSchema,
    notes: notesSchema,
    rowVersion: { type: "integer", minimum: 0 },
    updatedAt: { type: ["string", "null"], format: "date-time" },
  },
} as const;
const summarySchema = {
  type: "object",
  required: ["total", "pending", "conforme", "naoConforme", "naoAplicavel", "missingNotes", "complete"],
  additionalProperties: false,
  properties: {
    total: { type: "integer", minimum: 0 },
    pending: { type: "integer", minimum: 0 },
    conforme: { type: "integer", minimum: 0 },
    naoConforme: { type: "integer", minimum: 0 },
    naoAplicavel: { type: "integer", minimum: 0 },
    missingNotes: { type: "integer", minimum: 0 },
    complete: { type: "boolean" },
  },
} as const;
const checklistSchema = {
  type: "object",
  required: ["inspectionId", "editable", "categories", "summary"],
  additionalProperties: false,
  properties: {
    inspectionId: uuid,
    editable: { type: "boolean" },
    categories: {
      type: "array",
      items: {
        type: "object",
        required: ["key", "label", "description", "items"],
        additionalProperties: false,
        properties: { key: { type: "string" }, label: { type: "string" }, description: { type: "string" }, items: { type: "array", items: itemSchema } },
      },
    },
    summary: summarySchema,
  },
} as const;
const savedSchema = {
  type: "object",
  required: ["category", "item", "summary"],
  additionalProperties: false,
  properties: { category: { type: "string" }, item: itemSchema, summary: summarySchema },
} as const;

const errorResponses = { 400: errorResponseRef, 401: errorResponseRef, 403: errorResponseRef, 404: errorResponseRef, 500: errorResponseRef, 503: errorResponseRef };
const unavailable = () => new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");

export const checklistRoutes: FastifyPluginAsync<ChecklistRouteOptions> = async (app, options) => {
  app.get<{ Params: { id: string } }>(
    INSPECTION_CHECKLIST_URL,
    {
      config: { auth: MEMBER_POLICY },
      schema: {
        tags: ["vistoria"],
        summary: "Checklist da vistoria: catálogo fixo, resposta de cada item e resumo",
        params: paramsSchema,
        response: { 200: checklistSchema, ...errorResponses },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.get(scope, request.params.id);
    },
  );

  app.put<{ Params: { id: string } }>(
    INSPECTION_CHECKLIST_ITEMS_URL,
    {
      config: { auth: MEMBER_POLICY },
      preValidation: rejectCoercibleBodyTypes,
      schema: {
        tags: ["vistoria"],
        summary: "Grava a resposta de um item do checklist (só rascunho; concorrência otimista pela versão do item)",
        params: paramsSchema,
        body: saveBodySchema,
        response: { 200: savedSchema, 409: errorResponseRef, ...errorResponses },
      },
    },
    async (request) => {
      const scope = tenantScopeOf(request);
      if (!options.service) throw unavailable();
      return options.service.saveItem(scope, request.params.id, parseSaveChecklistItem(request.body));
    },
  );
};
