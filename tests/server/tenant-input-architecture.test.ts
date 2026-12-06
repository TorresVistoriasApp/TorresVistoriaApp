import type * as FastifyModule from "fastify";
import type { FastifyInstance, RouteOptions } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { productFromPath } from "../../server/src/modules/auth/products.ts";
import { SWITCH_TENANT_URL } from "../../server/src/modules/auth/session/active-tenant.routes.ts";
import { findClientTenantInputs } from "../../server/src/modules/auth/tenant-input-guard.ts";

/**
 * P1.3.5.2.1 — teste de ARQUITETURA: nenhuma rota de produto aceita o tenant
 * como entrada do cliente.
 *
 * A inicialização da API não executa esta verificação. Aqui, o `fastify` é
 * envolvido só nesta suíte: toda instância criada por `buildApp` ganha um hook
 * `onRoute` de captura, que guarda o schema REAL de cada rota (como o Fastify
 * o recebe, depois de plugins e prefixos) e a instância encapsulada em que ela
 * foi registrada (para resolver `$ref` com os schemas compartilhados daquele
 * contexto). Busca textual nos arquivos não seria confiável.
 *
 * Schema de entrada que não possa ser analisado (ex.: objeto de outra
 * biblioteca) não é ignorado: vira falha com rota e campo.
 */

interface CapturedRoute {
  method: string;
  url: string;
  schema: unknown;
  instance: FastifyInstance;
}

const capture = vi.hoisted(() => ({ routes: [] as Array<{ method: string; url: string; schema: unknown; instance: unknown }> }));

vi.mock("fastify", async (importOriginal) => {
  const actual = await importOriginal<typeof FastifyModule>();
  const original = actual.default;
  const create = original as unknown as (...args: unknown[]) => FastifyInstance;
  const wrapped = ((...args: unknown[]) => {
    const app = create(...args);
    app.addHook("onRoute", function (this: FastifyInstance, route: RouteOptions) {
      const methods = Array.isArray(route.method) ? route.method : [route.method];
      for (const method of methods) {
        capture.routes.push({ method: String(method).toUpperCase(), url: route.url, schema: route.schema, instance: this });
      }
    });
    return app;
  }) as typeof original;
  Object.assign(wrapped, original);
  return { ...actual, default: wrapped, fastify: wrapped };
});

const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: "http://localhost:3000", AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const obj = (properties: Record<string, unknown>) => ({ type: "object", properties });
const str = { type: "string" };
const MEMBER = { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } } as const;

const apps: FastifyInstance[] = [];
beforeEach(() => {
  capture.routes.length = 0;
});
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const capturedRoutes = () => capture.routes as CapturedRoute[];

/**
 * ÚNICA exceção aprovada (P1.3.6.2): o PUT de troca da empresa ativa recebe
 * `tenantId` no corpo para escolher entre os vínculos da própria conta. Vale
 * só para este método + URL e só para estes achados exatos; qualquer outro
 * achado nesta rota (ou o mesmo campo em outra rota) continua sendo violação.
 */
const APPROVED_EXCEPTIONS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [`PUT ${SWITCH_TENANT_URL}`, new Set(["body.properties.tenantId", "body.required.tenantId"])],
]);

/** Achados "MÉTODO url: campo" em todas as rotas de produto capturadas (schemas compartilhados lidos agora). */
function auditProductRoutes(options: { includeApproved?: boolean } = {}): string[] {
  const problems = new Set<string>();
  for (const route of capturedRoutes()) {
    if (!productFromPath(route.url)) continue;
    const shared = route.instance.getSchemas() as Record<string, unknown>;
    const approved = options.includeApproved ? undefined : APPROVED_EXCEPTIONS.get(`${route.method} ${route.url}`);
    for (const finding of findClientTenantInputs({ url: route.url, schema: route.schema }, shared)) {
      if (approved?.has(finding)) continue;
      problems.add(`${route.method} ${route.url}: ${finding}`);
    }
  }
  return [...problems];
}

async function realApp(env: Record<string, string> = {}) {
  const app = await buildApp({ config: loadConfig({ ...ENV, ...env }) });
  apps.push(app);
  return app;
}

describe("arquitetura: tenant nunca é entrada do cliente nas rotas reais", () => {
  it("todas as rotas registradas pela aplicação real foram capturadas; nenhuma rota de produto aceita tenant", async () => {
    const app = await realApp({ API_DOCS_ENABLED: "true" });
    await app.ready();

    const seen = new Set(capturedRoutes().map((route) => `${route.method} ${route.url}`));
    // A captura viu tudo o que a validação de autorização viu (mesmo ponto: onRoute).
    for (const route of app.routeAuthInventory) expect(seen, `${route.method} ${route.url}`).toContain(`${route.method} ${route.url}`);
    expect([...seen]).toEqual(expect.arrayContaining(["GET /health", "GET /health/ready", "GET /docs", "OPTIONS *"]));

    const problems = auditProductRoutes();
    expect(problems, `rotas de produto aceitam tenant do cliente:\n${problems.join("\n")}`).toEqual([]);
  });

  it("exceção aprovada: existe, é exatamente a do PUT de troca e não cobre nada além dele", async () => {
    const app = await realApp();
    await app.ready();
    // Sem a exceção, o PUT real aparece com EXATAMENTE os achados aprovados (exceção não está obsoleta nem larga demais).
    expect(auditProductRoutes({ includeApproved: true }).sort()).toEqual(
      [`PUT ${SWITCH_TENANT_URL}: body.properties.tenantId`, `PUT ${SWITCH_TENANT_URL}: body.required.tenantId`].sort(),
    );
    expect(APPROVED_EXCEPTIONS.size).toBe(1);
  });

  it("a exceção não se estende a outros métodos, outras rotas nem outros campos", async () => {
    const app = await realApp();
    app.post(SWITCH_TENANT_URL, { config: { auth: MEMBER }, schema: { body: obj({ tenantId: str }) } }, async () => ({}));
    app.put(`${SWITCH_TENANT_URL}-2`, { config: { auth: MEMBER }, schema: { body: obj({ tenantId: str }) } }, async () => ({}));
    app.put("/api/v1/vistoria/session/:tenantId", { config: { auth: MEMBER }, schema: { querystring: obj({ tenant_id: str }) } }, async () => ({}));
    await app.ready();
    expect(auditProductRoutes().sort()).toEqual(
      [
        `POST ${SWITCH_TENANT_URL}: body.properties.tenantId`,
        `PUT ${SWITCH_TENANT_URL}-2: body.properties.tenantId`,
        "PUT /api/v1/vistoria/session/:tenantId: url :tenantId",
        "PUT /api/v1/vistoria/session/:tenantId: querystring.properties.tenant_id",
      ].sort(),
    );
  });
});

describe("regressão: o teste de arquitetura detecta tenant do cliente (e a API sobe mesmo assim)", () => {
  it.each<[string, string, Record<string, unknown>, RegExp]>([
    ["params", "/api/v1/vistoria/empresas/:tenantId", { params: obj({ tenantId: str }) }, /^POST \/api\/v1\/vistoria\/empresas\/:tenantId: params\.properties\.tenantId$/],
    ["parâmetro de URL sem schema", "/api/v1/vistoria/empresas/:tenant_id/vistorias", {}, /: url :tenant_id$/],
    ["querystring", "/api/v1/vistoria/vistorias", { querystring: obj({ tenantId: str }) }, /^POST \/api\/v1\/vistoria\/vistorias: querystring\.properties\.tenantId$/],
    ["body", "/api/v1/vistoria/vistorias", { body: obj({ dados: obj({ tenant_id: str }) }) }, /: body\.properties\.dados\.properties\.tenant_id$/],
    ["headers", "/api/v1/vistoria/vistorias", { headers: obj({ "x-tenant-id": str }) }, /: headers\.properties\.x-tenant-id$/],
    ["headers (activeTenantId)", "/api/v1/vistoria/vistorias", { headers: obj({ activeTenantId: str }) }, /: headers\.properties\.activeTenantId$/],
    ["consulta, body", "/api/v1/consulta/pedidos", { body: obj({ tenantId: str }) }, /^POST \/api\/v1\/consulta\/pedidos: body\.properties\.tenantId$/],
  ])("tenant em %s → detectado; a inicialização não é bloqueada", async (_label, url, schema, expected) => {
    const app = await realApp();
    const auth = url.includes("consulta") ? { requireSession: true as const } : MEMBER;
    app.post(url, { config: { auth }, schema }, async () => ({}));
    await expect(app.ready()).resolves.toBeDefined();
    const problems = auditProductRoutes();
    expect(problems.some((problem) => expected.test(problem)), problems.join("\n")).toBe(true);
  });

  it("rota sem campos de tenant passa", async () => {
    const app = await realApp();
    app.post(
      "/api/v1/vistoria/veiculos/:id",
      { config: { auth: MEMBER }, schema: { params: obj({ id: str }), querystring: obj({ incluir: str }), headers: obj({ "x-request-id": str }), body: obj({ placa: str }) } },
      async () => ({}),
    );
    await app.ready();
    expect(auditProductRoutes()).toEqual([]);
  });

  it("tenantId só no schema de resposta passa (saída, não entrada)", async () => {
    const app = await realApp();
    app.get(
      "/api/v1/vistoria/minha-empresa",
      { config: { auth: MEMBER }, schema: { response: { 200: obj({ tenantId: str, nome: str }) } } },
      async () => ({ tenantId: "t", nome: "n" }),
    );
    await app.ready();
    expect(auditProductRoutes()).toEqual([]);
  });

  it("schema compartilhado com tenant, usado por $ref (inclusive adicionado depois da rota) → detectado", async () => {
    const app = await realApp();
    app.post("/api/v1/vistoria/vistorias", { config: { auth: MEMBER }, schema: { body: { $ref: "ComEmpresa#" } } }, async () => ({}));
    app.addSchema({ $id: "ComEmpresa", type: "object", properties: { tenantId: str } });
    await app.ready();
    expect(auditProductRoutes()).toEqual([expect.stringMatching(/^POST \/api\/v1\/vistoria\/vistorias: body→ComEmpresa#\.properties\.tenantId$/)]);
  });

  it("rota de produto dentro de plugin com prefixo e schema encapsulado → detectada", async () => {
    const app = await realApp();
    app.register(
      async (child) => {
        child.addSchema({ $id: "FiltroLocal", type: "object", properties: { tenant_id: str } });
        child.get("/", { config: { auth: { public: { reason: "teste de rota com prefixo" } } }, schema: { querystring: { $ref: "FiltroLocal#" } } }, async () => ({}));
      },
      { prefix: "/api/v1/consulta/catalogo" },
    );
    await app.ready();
    expect(auditProductRoutes()).toEqual(
      expect.arrayContaining([expect.stringMatching(/^GET \/api\/v1\/consulta\/catalogo: querystring→FiltroLocal#\.properties\.tenant_id$/)]),
    );
  });

  it("schema de entrada não analisável não é ignorado: falha com rota e campo (a API sobe com compilador próprio)", async () => {
    const app = await realApp();
    class OutraBiblioteca {
      shape = { placa: "string" };
    }
    app.post(
      "/api/v1/vistoria/externo",
      { config: { auth: MEMBER }, schema: { body: new OutraBiblioteca() as never }, validatorCompiler: () => () => true },
      async () => ({}),
    );
    await expect(app.ready()).resolves.toBeDefined();
    expect(auditProductRoutes()).toEqual(["POST /api/v1/vistoria/externo: body: não é um schema JSON verificável"]);
  });

  it("$ref de entrada não resolvido → falha com rota e campo (auditado no registro, antes do ready)", async () => {
    const app = await realApp();
    app.post("/api/v1/vistoria/x", { config: { auth: MEMBER }, schema: { body: { type: "object", properties: { a: { $ref: "Inexistente#" } } } } }, async () => ({}));
    expect(auditProductRoutes()).toEqual(['POST /api/v1/vistoria/x: body.properties.a.$ref "Inexistente#": referência não resolvida']);
  });

  it("a API atende normalmente uma rota com tenant na query: a inicialização e a requisição não dependem da verificação", async () => {
    const app = await realApp();
    app.get(
      "/api/v1/vistoria/publico-com-tenant",
      { config: { auth: { public: { reason: "teste: inicialização sem a verificação" } } }, schema: { querystring: obj({ tenantId: str }) } },
      async (request) => ({ recebido: (request.query as { tenantId?: string }).tenantId ?? null }),
    );
    await app.ready();
    const response = await app.inject({ method: "GET", url: "/api/v1/vistoria/publico-com-tenant?tenantId=abc" });
    expect(response.statusCode).toBe(200);
    expect(auditProductRoutes()).toEqual(["GET /api/v1/vistoria/publico-com-tenant: querystring.properties.tenantId", "HEAD /api/v1/vistoria/publico-com-tenant: querystring.properties.tenantId"]);
  });

  it("rotas fora dos produtos (saúde, documentação) não são auditadas", async () => {
    const app = await realApp();
    app.get("/interno/diagnostico", { schema: { querystring: obj({ tenantId: str }) } }, async () => ({}));
    await app.ready();
    expect(capturedRoutes().some((route) => route.url === "/interno/diagnostico")).toBe(true);
    expect(auditProductRoutes()).toEqual([]);
  });
});
