import { describe, expect, it } from "vitest";
import {
  findClientTenantInputs,
  isTenantFieldName,
  routeParamNames,
} from "../../server/src/modules/auth/tenant-input-guard.ts";

/**
 * P1.3.5.2 — empresa nunca é entrada do cliente: o verificador de schemas,
 * isolado, sobre schemas sintéticos (nomes, locais de entrada, composições,
 * $ref, falha fechada, falsos positivos). A verificação das rotas REAIS da
 * aplicação fica no teste de arquitetura tenant-input-architecture.test.ts
 * (P1.3.5.2.1); a inicialização da API não executa este verificador.
 */

const URL_ = "/api/v1/vistoria/x";
const obj = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: "object", properties, ...extra });
const str = { type: "string" };

describe("nomes", () => {
  it.each(["tenantId", "tenant_id", "TENANT_ID", "tenant-id", "x-tenant-id", "X-Tenant-Id", "tenantid", "activeTenantId", "target_tenant_id"])(
    "%s identifica a empresa",
    (name) => expect(isTenantFieldName(name)).toBe(true),
  );
  it.each(["tenant", "tenantName", "tenantIdentifier", "id", "membershipId", "accountId", "tenantIds"])("%s não é tratado como empresa", (name) =>
    expect(isTenantFieldName(name)).toBe(false),
  );
  it("parâmetros de URL", () => {
    expect(routeParamNames("/api/v1/vistoria/empresas/:tenantId/vistorias/:id")).toEqual(["tenantId", "id"]);
    expect(routeParamNames("/api/v1/vistoria/:tenant_id(^\\d+)")).toEqual(["tenant_id"]);
  });
});

describe("findClientTenantInputs: entradas recusadas", () => {
  const find = (schema: unknown, url = URL_, shared: Record<string, unknown> = {}) => findClientTenantInputs({ url, schema }, shared);

  it.each<[string, unknown, RegExp]>([
    ["params", { params: obj({ tenantId: str }) }, /^params\.properties\.tenantId$/],
    ["params (atalho do Fastify)", { params: { tenant_id: str } }, /^params\.tenant_id$/],
    ["querystring", { querystring: obj({ tenant_id: str }) }, /^querystring\.properties\.tenant_id$/],
    ["querystring (atalho)", { querystring: { tenantId: str, page: { type: "integer" } } }, /^querystring\.tenantId$/],
    ["query (alias)", { query: obj({ tenantId: str }) }, /^query\.properties\.tenantId$/],
    ["body", { body: obj({ name: str, tenantId: str }) }, /^body\.properties\.tenantId$/],
    ["body aninhado", { body: obj({ vistoria: obj({ empresa: obj({ tenant_id: str }) }) }) }, /body\.properties\.vistoria.*\.tenant_id$/],
    ["body em array", { body: { type: "array", items: obj({ tenantId: str }) } }, /body\.items\.properties\.tenantId$/],
    ["body em allOf", { body: { allOf: [obj({ a: str }), obj({ tenantId: str })] } }, /body\.allOf\[1\]\.properties\.tenantId$/],
    ["body em anyOf/oneOf", { body: { oneOf: [{ anyOf: [obj({ tenant_id: str })] }] } }, /tenant_id$/],
    ["body em if/then/else", { body: { if: obj({ a: str }), then: obj({ b: str }), else: obj({ tenantId: str }) } }, /body\.else\.properties\.tenantId$/],
    ["body só em required", { body: { type: "object", required: ["tenantId"] } }, /^body\.required\.tenantId$/],
    ["body em patternProperties", { body: { type: "object", patternProperties: { "^tenant": str } } }, /patternProperties "\^tenant"/],
    ["body em dependentRequired", { body: { type: "object", dependentRequired: { a: ["tenant_id"] } } }, /dependentRequired\.a\.tenant_id$/],
    ["body por tipo de mídia (content)", { body: { content: { "application/json": { schema: obj({ tenantId: str }) } } } }, /content\.application\/json\.schema\.properties\.tenantId$/],
    ["body em $defs referenciado", { body: { $defs: { t: obj({ tenantId: str }) }, $ref: "#/$defs/t" } }, /tenantId$/],
    ["headers", { headers: obj({ "x-tenant-id": str }) }, /^headers\.properties\.x-tenant-id$/],
    ["headers (atalho)", { headers: { "tenant-id": str } }, /^headers\.tenant-id$/],
  ])("%s", (_label, schema, expected) => {
    const findings = find(schema);
    expect(findings.length).toBeGreaterThan(0);
    expect(findings.some((finding) => expected.test(finding)), findings.join(" | ")).toBe(true);
  });

  it("parâmetro de URL, mesmo sem schema", () => {
    expect(find(undefined, "/api/v1/vistoria/empresas/:tenantId")).toEqual(["url :tenantId"]);
  });

  it("$ref para schema compartilhado (addSchema) é resolvido", () => {
    const shared = { EmpresaInput: { $id: "EmpresaInput", ...obj({ tenantId: str }) } };
    expect(find({ body: { $ref: "EmpresaInput#" } }, URL_, shared)).toEqual([expect.stringMatching(/EmpresaInput.*tenantId$/)]);
    expect(find({ body: { $ref: "EmpresaInput" } }, URL_, shared).length).toBe(1);
    expect(find({ body: obj({ x: { $ref: "EmpresaInput#/properties/tenantId" } }) }, URL_, shared)).toEqual([]);
  });

  it("falha fechada: $ref não resolvido, schema que não é JSON puro, padrão inválido", () => {
    expect(find({ body: { $ref: "NaoExiste#" } })).toEqual([expect.stringMatching(/referência não resolvida/)]);
    class ZodLike {
      shape = { tenantId: "string" };
    }
    expect(find({ body: new ZodLike() })).toEqual([expect.stringMatching(/não é um schema JSON verificável/)]);
    expect(find(new ZodLike())).toEqual([expect.stringMatching(/não é um objeto JSON verificável/)]);
    expect(find({ body: { type: "object", patternProperties: { "(": str } } })).toEqual([expect.stringMatching(/padrão inválido/)]);
  });

  it("$ref cíclico não trava", () => {
    const shared = { No: { $id: "No", ...obj({ filho: { $ref: "No#" }, tenantId: str }) } };
    expect(find({ body: { $ref: "No#" } }, URL_, shared).length).toBeGreaterThan(0);
  });
});

describe("findClientTenantInputs: sem falso positivo", () => {
  const find = (schema: unknown, url = URL_) => findClientTenantInputs({ url, schema });

  it("schemas sem campos de empresa passam", () => {
    expect(find({ params: obj({ id: str }), querystring: obj({ page: { type: "integer" } }), body: obj({ placa: str, tenant: str }), headers: obj({ "x-request-id": str }) })).toEqual([]);
    expect(find(undefined)).toEqual([]);
    expect(find({})).toEqual([]);
  });

  it("resposta pode conter tenantId (saída, não entrada)", () => {
    expect(find({ response: { 200: obj({ tenantId: str }) } })).toEqual([]);
  });

  it("descrição, exemplos, default, enum e const mencionando tenantId não são entrada", () => {
    expect(
      find({
        body: obj(
          {
            ordenarPor: { type: "string", enum: ["tenant_id", "created_at"], default: "tenant_id", description: "nunca envie tenantId" },
            filtro: { type: "object", examples: [{ tenantId: "x" }], default: { properties: { tenantId: {} } } },
            fixo: { const: { tenantId: "x" } },
          },
          { title: "tenantId não é aceito", description: "tenantId vem do principal" },
        ),
      }),
    ).toEqual([]);
  });

  it("propriedade com nome de palavra-chave (ex.: default) continua sendo verificada por dentro", () => {
    expect(find({ body: obj({ default: obj({ tenantId: str }) }) })).toEqual(["body.properties.default.properties.tenantId"]);
  });
});
