import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../../server/src/app.ts";
import { loadConfig } from "../../server/src/config/env.ts";
import { DatabaseUnavailableError } from "../../server/src/infra/database/postgres.ts";
import { registerAuth, requirePrincipal, requirePrincipalOf } from "../../server/src/modules/auth/auth-plugin.ts";
import type {
  AuthenticatedPrincipal,
  PrincipalLoader,
  PrincipalResolution,
  TenantRole,
} from "../../server/src/modules/auth/principal/load-principal.ts";
import {
  registerRouteAuthValidation,
  validateRouteAuthConfig,
  type RequirePrincipalRouteConfig,
} from "../../server/src/modules/auth/route-auth-policy.ts";
import {
  createSessionService,
  type IssuedSession,
  type SessionPrincipal,
} from "../../server/src/modules/auth/session/session-service.ts";
import { createFakeSessionDb } from "./support/fake-session-db.ts";

/**
 * P1.3.4E.1 — allowlist de identidades por rota: validação na inicialização,
 * aplicação durante a requisição (app.inject), helper tipado e cobertura de
 * todas as rotas. Sem banco: sessões em memória e loader controlado pelo teste.
 */

const VISTORIA_ORIGIN = "http://localhost:3000";
const ENV = { NODE_ENV: "test", AUTH_VISTORIA_ORIGINS: VISTORIA_ORIGIN, AUTH_CONSULTA_ORIGINS: "http://localhost:3001" };
const COOKIE = "torres_vistoria_sid";
const TENANT = "00000000-0000-4000-8000-0000000000b1";
const MEMBERSHIP = "00000000-0000-4000-8000-0000000000d1";

const apps: FastifyInstance[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

// ---------------------------------------------------------------------------
// 1. Inicialização
// ---------------------------------------------------------------------------

describe("validação na inicialização", () => {
  const validate = (url: string, auth: unknown, method = "GET", allowCsrfExemptions = true) =>
    validateRouteAuthConfig({ method, url, config: { auth } as never }, { allowCsrfExemptions });

  type Invalid = [label: string, url: string, auth: unknown, message: RegExp];
  it.each<Invalid>([
    ["booleano antigo", "/api/v1/vistoria/x", { requirePrincipal: true }, /requirePrincipal: true não é mais aceito/],
    ["requirePrincipal: false", "/api/v1/vistoria/x", { requirePrincipal: false }, /requirePrincipal: true não é mais aceito/],
    ["allow ausente", "/api/v1/vistoria/x", { requirePrincipal: {} }, /allow precisa ser uma lista não vazia/],
    ["allow vazio", "/api/v1/vistoria/x", { requirePrincipal: { allow: [] } }, /allow precisa ser uma lista não vazia/],
    ["allow não é lista", "/api/v1/vistoria/x", { requirePrincipal: { allow: "TENANT_MEMBER" } }, /lista não vazia/],
    ["tipo desconhecido", "/api/v1/vistoria/x", { requirePrincipal: { allow: ["SUPER_ADMIN"] } }, /tipo desconhecido "SUPER_ADMIN"/],
    ["CUSTOMER", "/api/v1/vistoria/x", { requirePrincipal: { allow: ["CUSTOMER"] } }, /CUSTOMER ainda não tem fonte autoritativa/],
    [
      "PENDING_INSPECTOR",
      "/api/v1/vistoria/x",
      { requirePrincipal: { allow: ["TENANT_MEMBER", "PENDING_INSPECTOR"] } },
      /PENDING_INSPECTOR ainda não tem fonte autoritativa/,
    ],
    ["item repetido", "/api/v1/vistoria/x", { requirePrincipal: { allow: ["TENANT_MEMBER", "TENANT_MEMBER"] } }, /TENANT_MEMBER repetido/],
    ["item não string", "/api/v1/vistoria/x", { requirePrincipal: { allow: [1] } }, /só nomes de tipo/],
    [
      "campo extra em requirePrincipal",
      "/api/v1/vistoria/x",
      { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"], tenantId: "x" } },
      /sem outros campos/,
    ],
    [
      "produto sem fonte autoritativa (consulta)",
      "/api/v1/consulta/x",
      { requirePrincipal: { allow: ["TENANT_MEMBER"] } },
      /não é suportado no produto consulta/,
    ],
    ["requirePrincipal sem produto", "/api/v1/outros/x", { requirePrincipal: { allow: ["TENANT_MEMBER"] } }, /exige uma rota sob/],
    ["campo desconhecido em config.auth", "/api/v1/vistoria/x", { allowedPrincipals: ["TENANT_MEMBER"] }, /campo\(s\) desconhecido\(s\): allowedPrincipals/],
    ["config.auth não é objeto", "/api/v1/vistoria/x", "TENANT_MEMBER", /config.auth precisa ser um objeto/],
    [
      "requireSession e requirePrincipal juntos",
      "/api/v1/vistoria/x",
      { requireSession: { reason: "justificativa suficiente" }, requirePrincipal: { allow: ["TENANT_MEMBER"] } },
      /use requirePrincipal OU requireSession/,
    ],
    // Exceções de sessão no vistoria.
    ["vistoria: requireSession: true (rota de negócio só com sessão)", "/api/v1/vistoria/x", { requireSession: true }, /rota de negócio exige requirePrincipal/],
    ["vistoria: justificativa ausente", "/api/v1/vistoria/x", { requireSession: {} }, /exige só o campo reason/],
    ["vistoria: justificativa curta", "/api/v1/vistoria/x", { requireSession: { reason: "logout" } }, /ao menos 10 caracteres/],
    ["vistoria: campo extra na exceção", "/api/v1/vistoria/x", { requireSession: { reason: "justificativa suficiente", x: 1 } }, /exige só o campo reason/],
    ["requireSession: false", "/api/v1/vistoria/x", { requireSession: false }, /requireSession precisa ser true/],
  ])("%s → recusada", (_label, url, auth, message) => {
    expect(() => validate(url, auth)).toThrow(message);
  });

  it("isenção de CSRF é incompatível com identidade e sessão", () => {
    expect(() =>
      validate("/api/v1/hooks/x", { requirePrincipal: { allow: ["TENANT_MEMBER"] }, csrfExempt: { reason: "justificativa suficiente" } }, "POST"),
    ).toThrow(/exige uma rota sob|isenta de CSRF/);
    expect(() =>
      validate(
        "/api/v1/vistoria/x",
        { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] }, csrfExempt: { reason: "justificativa suficiente" } },
        "POST",
      ),
    ).toThrow(/isenta de CSRF não pode usar produto/);
  });

  it.each([
    ["vistoria, só membro (os dois papéis)", "/api/v1/vistoria/x", { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } }],
    ["vistoria, só admin", "/api/v1/vistoria/x", { requirePrincipal: { allow: ["PLATFORM_ADMIN"] } }],
    ["vistoria, exceção de sessão justificada", "/api/v1/vistoria/logout", { requireSession: { reason: "logout encerra a própria sessão" } }],
    ["consulta, sessão (CUSTOMER)", "/api/v1/consulta/x", { requireSession: true }],
    ["consulta, sessão com justificativa", "/api/v1/consulta/x", { requireSession: { reason: "justificativa suficiente" } }],
    ["pública de produto declarada", "/api/v1/vistoria/publico", { public: { reason: "endpoint público de autenticação" } }],
    ["pública fora de produto", "/health", undefined],
  ])("%s → aceita", (_label, url, auth) => {
    expect(() => validate(url, auth)).not.toThrow();
  });

  it("política normalizada: lista copiada e congelada (alterar a original depois não muda nada)", () => {
    const allow: string[] = ["TENANT_MEMBER"];
    const roles: string[] = ["INSPECTOR"];
    const policy = validate("/api/v1/vistoria/x", { requirePrincipal: { allow, roles } });
    allow.push("PLATFORM_ADMIN");
    roles.push("SUPER_ADMIN");
    expect(policy.allow).toEqual(["TENANT_MEMBER"]);
    expect(policy.roles).toEqual(["INSPECTOR"]);
    expect(Object.isFrozen(policy)).toBe(true);
    expect(Object.isFrozen(policy.allow)).toBe(true);
    expect(Object.isFrozen(policy.roles)).toBe(true);
    expect(() => (policy.allow as string[]).push("PLATFORM_ADMIN")).toThrow(TypeError);
    expect(() => (policy.roles as string[]).push("SUPER_ADMIN")).toThrow(TypeError);
    expect(policy).toMatchObject({ product: "vistoria", session: true, csrfExempt: false });
  });

  it("pela aplicação: configuração inválida impede a inicialização", async () => {
    const app = await buildApp({ config: loadConfig(ENV) });
    apps.push(app);
    expect(() =>
      app.get("/api/v1/vistoria/x", { config: { auth: { requirePrincipal: true as never } } }, async () => ({})),
    ).toThrow(/requirePrincipal: true não é mais aceito/);
  });
});

// ---------------------------------------------------------------------------
// 1.1 Rotas de produto: política explícita obrigatória (P1.3.4E.1.1)
// ---------------------------------------------------------------------------

describe("rotas de produto sem política explícita (P1.3.4E.1.1)", () => {
  const validate = (url: string, auth: unknown, method = "GET") =>
    validateRouteAuthConfig({ method, url, config: (auth === undefined ? {} : { auth }) as never }, { allowCsrfExemptions: true });
  const PUBLIC = { reason: "endpoint público de autenticação" };

  it.each(["/api/v1/vistoria/x", "/api/v1/consulta/x", "/api/v1/vistoria", "/api/v1/consulta"])(
    "%s sem config.auth → recusada (nunca pública por omissão)",
    (url) => {
      expect(() => validate(url, undefined)).toThrow(/precisa declarar exatamente uma política/);
      expect(() => validate(url, {})).toThrow(/precisa declarar exatamente uma política/);
      // Só `product` também não é política.
      expect(() => validate(url, { product: url.includes("vistoria") ? "vistoria" : "consulta" })).toThrow(
        /precisa declarar exatamente uma política/,
      );
    },
  );

  it.each(["GET", "POST", "PUT", "DELETE"])("vistoria e consulta: public válido aceito (%s)", (method) => {
    for (const url of ["/api/v1/vistoria/login", "/api/v1/consulta/login"]) {
      expect(validate(url, { public: PUBLIC }, method)).toMatchObject({ access: "public", session: false, allow: null });
    }
  });

  type Invalid = [label: string, auth: unknown, message: RegExp];
  it.each<Invalid>([
    ["public: true", { public: true }, /public precisa ser \{ reason \}/],
    ["public: {}", { public: {} }, /public precisa ser \{ reason \}/],
    ["justificativa vazia", { public: { reason: "" } }, /ao menos 10 caracteres/],
    ["justificativa só com espaços", { public: { reason: "            " } }, /ao menos 10 caracteres/],
    ["justificativa curta", { public: { reason: "login" } }, /ao menos 10 caracteres/],
    ["justificativa não é texto", { public: { reason: 12345678901 } }, /public precisa ser \{ reason \}/],
    ["campo extra em public", { public: { reason: "endpoint público de autenticação", ttl: 1 } }, /só com esse campo/],
    ["public + requireSession", { public: PUBLIC, requireSession: { reason: "justificativa suficiente" } }, /public não pode ser combinado/],
    [
      "public + requirePrincipal",
      { public: PUBLIC, requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } },
      /public não pode ser combinado/,
    ],
    ["public + requirePrincipal de administrador", { public: PUBLIC, requirePrincipal: { allow: ["PLATFORM_ADMIN"] } }, /public não pode ser combinado/],
    ["campo desconhecido junto de public", { public: PUBLIC, publico: true }, /campo\(s\) desconhecido\(s\): publico/],
    ["campo desconhecido no lugar de public", { open: PUBLIC }, /campo\(s\) desconhecido\(s\): open/],
  ])("vistoria: %s → recusada", (_label, auth, message) => {
    expect(() => validate("/api/v1/vistoria/x", auth)).toThrow(message);
  });

  it("public + requireSession no consulta também é recusado", () => {
    expect(() => validate("/api/v1/consulta/x", { public: PUBLIC, requireSession: true })).toThrow(/public não pode ser combinado/);
  });

  it("public fora dos produtos é recusado (saúde/documentação não declaram nada)", () => {
    expect(() => validate("/health-extra", { public: PUBLIC })).toThrow(/public só se aplica a rotas sob/);
  });

  it("rotas fora dos produtos continuam sem exigir declaração", () => {
    expect(validate("/health", undefined)).toMatchObject({ access: "unscoped", product: null });
    expect(validate("/docs/json", undefined)).toMatchObject({ access: "unscoped" });
  });

  it("política pública normalizada e congelada", () => {
    const policy = validate("/api/v1/vistoria/login", { public: PUBLIC });
    expect(Object.isFrozen(policy)).toBe(true);
    expect(policy).toEqual({ product: "vistoria", session: false, allow: null, roles: null, csrfExempt: false, access: "public", recentMfa: false, expectedSessionRequired: false });
  });

  it("pela aplicação: rota de produto sem config.auth impede a inicialização", async () => {
    const app = await buildApp({ config: loadConfig(ENV) });
    apps.push(app);
    expect(() => app.get("/api/v1/vistoria/sem-politica", async () => ({ aberta: true }))).toThrow(
      /precisa declarar exatamente uma política/,
    );
    expect(() => app.post("/api/v1/consulta/sem-politica", async () => ({ aberta: true }))).toThrow(
      /precisa declarar exatamente uma política/,
    );
  });

  it("pela aplicação: rota pública declarada é acessível sem sessão; saúde continua funcionando", async () => {
    const app = await buildApp({ config: loadConfig({ ...ENV, API_DOCS_ENABLED: "true" }) });
    apps.push(app);
    app.get("/api/v1/vistoria/status-publico", { config: { auth: { public: PUBLIC } } }, async (request) => ({
      session: request.auth.session,
      principal: request.auth.principal,
    }));
    expect((await app.inject({ method: "GET", url: "/api/v1/vistoria/status-publico" })).json()).toEqual({ session: null, principal: null });
    expect((await app.inject({ method: "GET", url: "/health" })).statusCode).toBe(200);
    expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(503); // sem banco: comportamento de sempre
    expect((await app.inject({ method: "GET", url: "/docs/json" })).statusCode).toBe(200);
  });
});

// ---------------------------------------------------------------------------
// 1.2 Papéis empresariais: validação na inicialização (P1.3.5.1)
// ---------------------------------------------------------------------------

describe("papéis empresariais na configuração (P1.3.5.1)", () => {
  const validate = (auth: unknown, url = "/api/v1/vistoria/x") =>
    validateRouteAuthConfig({ method: "GET", url, config: { auth } as never }, { allowCsrfExemptions: true });
  const member = (roles: unknown) => ({ requirePrincipal: { allow: ["TENANT_MEMBER"], roles } });

  type Invalid = [label: string, auth: unknown, message: RegExp];
  it.each<Invalid>([
    ["roles vazio", member([]), /roles precisa ser uma lista não vazia/],
    ["roles não é lista", member("SUPER_ADMIN"), /roles precisa ser uma lista não vazia/],
    ["roles null", member(null), /roles precisa ser uma lista não vazia/],
    ["papel desconhecido", member(["ADMIN"]), /papel desconhecido "ADMIN"/],
    ["papel com outra grafia", member(["super_admin"]), /papel desconhecido "super_admin"/],
    ["tipo de identidade usado como papel (PLATFORM_ADMIN)", member(["PLATFORM_ADMIN"]), /papel desconhecido "PLATFORM_ADMIN"/],
    ["CUSTOMER como papel", member(["CUSTOMER"]), /papel desconhecido "CUSTOMER"/],
    ["PENDING_INSPECTOR como papel", member(["PENDING_INSPECTOR"]), /papel desconhecido "PENDING_INSPECTOR"/],
    ["papel repetido", member(["SUPER_ADMIN", "INSPECTOR", "SUPER_ADMIN"]), /SUPER_ADMIN repetido/],
    ["item não textual", member([1]), /só nomes de papel/],
    ["item nulo", member(["INSPECTOR", null]), /só nomes de papel/],
    ["item objeto", member([{ role: "INSPECTOR" }]), /só nomes de papel/],
    ["TENANT_MEMBER sem roles", { requirePrincipal: { allow: ["TENANT_MEMBER"] } }, /precisa declarar requirePrincipal.roles/],
    ["TENANT_MEMBER com roles: undefined", member(undefined), /precisa declarar requirePrincipal.roles/],
    ["roles sem TENANT_MEMBER (PLATFORM_ADMIN com roles)", { requirePrincipal: { allow: ["PLATFORM_ADMIN"], roles: ["SUPER_ADMIN"] } }, /PLATFORM_ADMIN não tem papéis empresariais/],
    ["PLATFORM_ADMIN com roles vazio", { requirePrincipal: { allow: ["PLATFORM_ADMIN"], roles: [] } }, /PLATFORM_ADMIN não tem papéis empresariais/],
    [
      "allowlist mista com roles",
      { requirePrincipal: { allow: ["TENANT_MEMBER", "PLATFORM_ADMIN"], roles: ["SUPER_ADMIN"] } },
      /allowlist mista proibida/,
    ],
    ["allowlist mista sem roles", { requirePrincipal: { allow: ["PLATFORM_ADMIN", "TENANT_MEMBER"] } }, /allowlist mista proibida/],
    ["CUSTOMER na allowlist com roles", { requirePrincipal: { allow: ["CUSTOMER"], roles: ["SUPER_ADMIN"] } }, /CUSTOMER ainda não tem fonte autoritativa/],
    [
      "PENDING_INSPECTOR na allowlist com roles",
      { requirePrincipal: { allow: ["PENDING_INSPECTOR"], roles: ["INSPECTOR"] } },
      /PENDING_INSPECTOR ainda não tem fonte autoritativa/,
    ],
    ["campo extra junto de roles", { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"], tenantId: "t" } }, /sem outros campos/],
    ["campo com grafia errada (role)", { requirePrincipal: { allow: ["TENANT_MEMBER"], role: ["INSPECTOR"] } }, /sem outros campos/],
    ["roles fora de requirePrincipal", { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"] }, roles: ["INSPECTOR"] }, /campo\(s\) desconhecido\(s\): roles/],
  ])("%s → recusada", (_label, auth, message) => {
    expect(() => validate(auth)).toThrow(message);
  });

  it("roles no consulta → recusada (requirePrincipal não é suportado lá)", () => {
    expect(() => validate(member(["INSPECTOR"]), "/api/v1/consulta/x")).toThrow(/não é suportado no produto consulta/);
  });

  it.each([
    ["só SUPER_ADMIN", ["SUPER_ADMIN"]],
    ["só INSPECTOR", ["INSPECTOR"]],
    ["os dois papéis", ["SUPER_ADMIN", "INSPECTOR"]],
    ["os dois papéis, outra ordem", ["INSPECTOR", "SUPER_ADMIN"]],
  ])("TENANT_MEMBER com %s → aceita; papéis copiados e congelados na ordem declarada", (_label, roles) => {
    const policy = validate(member(roles));
    expect(policy).toEqual({ product: "vistoria", session: true, allow: ["TENANT_MEMBER"], roles, csrfExempt: false, access: "principal", recentMfa: false, expectedSessionRequired: false });
    // Derivado do método e do tipo de conta, nunca declarado: a mesma política numa rota de escrita exige a sessão esperada.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      const write = validateRouteAuthConfig({ method, url: "/api/v1/vistoria/recurso", config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles } } } as never }, { allowCsrfExemptions: false });
      expect(write.expectedSessionRequired, method).toBe(true);
    }
    expect(Object.isFrozen(policy.roles)).toBe(true);
  });

  it("PLATFORM_ADMIN sem roles → aceita; a política não carrega papéis empresariais", () => {
    expect(validate({ requirePrincipal: { allow: ["PLATFORM_ADMIN"] } })).toMatchObject({ allow: ["PLATFORM_ADMIN"], roles: null });
    expect(validate({ requirePrincipal: { allow: ["PLATFORM_ADMIN"], roles: undefined } })).toMatchObject({ roles: null });
  });

  it("rotas só de sessão, públicas e fora dos produtos continuam sem papéis", () => {
    expect(validate({ requireSession: { reason: "logout encerra a própria sessão" } })).toMatchObject({ access: "session", allow: null, roles: null });
    expect(validate({ public: { reason: "endpoint público de autenticação" } })).toMatchObject({ access: "public", allow: null, roles: null });
    expect(validate({ requireSession: true }, "/api/v1/consulta/x")).toMatchObject({ access: "session", roles: null });
    expect(validate(undefined, "/health")).toMatchObject({ access: "unscoped", allow: null, roles: null });
  });

  it("pela aplicação: rota empresarial sem roles e allowlist mista impedem a inicialização", async () => {
    const app = await buildApp({ config: loadConfig(ENV) });
    apps.push(app);
    expect(() =>
      app.get("/api/v1/vistoria/sem-papel", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"] } as never } } }, async () => ({})),
    ).toThrow(/precisa declarar requirePrincipal.roles/);
    expect(() =>
      app.get(
        "/api/v1/vistoria/mista",
        { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER", "PLATFORM_ADMIN"], roles: ["SUPER_ADMIN"] } as never } } },
        async () => ({}),
      ),
    ).toThrow(/allowlist mista proibida/);
    expect(() =>
      app.get("/api/v1/vistoria/admin-papel", { config: { auth: { requirePrincipal: { allow: ["PLATFORM_ADMIN"], roles: ["SUPER_ADMIN"] } as never } } }, async () => ({})),
    ).toThrow(/PLATFORM_ADMIN não tem papéis empresariais/);
  });

  it("tipos: o TypeScript também exige roles em rota de membro e os proíbe em rota de administrador", () => {
    // Verificação só de compilação (api:typecheck): os casos inválidos precisam do @ts-expect-error.
    const ok: RequirePrincipalRouteConfig[] = [
      { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] },
      { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] },
      { allow: ["PLATFORM_ADMIN"] },
    ];
    // @ts-expect-error TENANT_MEMBER sem roles
    const semPapel: RequirePrincipalRouteConfig = { allow: ["TENANT_MEMBER"] };
    // @ts-expect-error PLATFORM_ADMIN com roles
    const adminComPapel: RequirePrincipalRouteConfig = { allow: ["PLATFORM_ADMIN"], roles: ["SUPER_ADMIN"] };
    // @ts-expect-error allowlist mista
    const mista: RequirePrincipalRouteConfig = { allow: ["TENANT_MEMBER", "PLATFORM_ADMIN"], roles: ["SUPER_ADMIN"] };
    // @ts-expect-error papel desconhecido
    const desconhecido: RequirePrincipalRouteConfig = { allow: ["TENANT_MEMBER"], roles: ["ADMIN"] };
    // @ts-expect-error roles vazio
    const vazio: RequirePrincipalRouteConfig = { allow: ["TENANT_MEMBER"], roles: [] };
    expect([ok.length, semPapel, adminComPapel, mista, desconhecido, vazio].length).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// 2. Requisição
// ---------------------------------------------------------------------------

const memberOf = (session: SessionPrincipal, role: TenantRole = "INSPECTOR"): AuthenticatedPrincipal => ({
  type: "TENANT_MEMBER",
  accountId: session.accountId,
  sessionId: session.sessionId,
  tenantId: TENANT,
  membershipId: MEMBERSHIP,
  role,
});
const adminOf = (session: SessionPrincipal): AuthenticatedPrincipal => ({
  type: "PLATFORM_ADMIN",
  accountId: session.accountId,
  sessionId: session.sessionId,
});

async function setup() {
  const config = loadConfig(ENV);
  const fake = createFakeSessionDb(Date.now());
  const sessions = createSessionService({ db: fake.db, config: config.session, environment: "test" });
  /** Decide a identidade pela sessão: o teste escolhe por accountId. */
  const identities = new Map<string, (session: SessionPrincipal) => PrincipalResolution>();
  const loadPrincipal = vi.fn(async (session: SessionPrincipal): Promise<PrincipalResolution> => {
    const decide = identities.get(session.accountId);
    if (!decide) return { ok: false, reason: "membership_not_found" };
    return decide(session);
  });
  const principals: PrincipalLoader = { loadPrincipal };
  const lines: string[] = [];
  const app = await buildApp({
    config: loadConfig({ ...ENV, API_LOG_LEVEL: "info" }),
    sessions,
    principals,
    logDestination: { write: (chunk) => void lines.push(chunk) },
  });
  apps.push(app);

  const echo = async (request: Parameters<typeof requirePrincipal>[0]) => requirePrincipal(request);
  const BOTH_ROLES = { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN", "INSPECTOR"] } as const;
  const PLATFORM = { allow: ["PLATFORM_ADMIN"] } as const;
  app.get("/api/v1/vistoria/empresa", { config: { auth: { requirePrincipal: BOTH_ROLES } } }, echo);
  app.post("/api/v1/vistoria/empresa", { config: { auth: { requirePrincipal: BOTH_ROLES } } }, echo);
  app.get("/api/v1/vistoria/plataforma", { config: { auth: { requirePrincipal: PLATFORM } } }, echo);
  // Papéis empresariais (P1.3.5.1).
  app.get("/api/v1/vistoria/so-super-admin", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } } } }, echo);
  app.post("/api/v1/vistoria/so-super-admin", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } } } }, echo);
  app.get("/api/v1/vistoria/so-inspector", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"] } } } }, echo);
  // Helper tipado: o handler pede um tipo; a política da rota decide quem chega até ele.
  app.get("/api/v1/vistoria/membro-helper", { config: { auth: { requirePrincipal: BOTH_ROLES } } }, async (request) => {
    const member = requirePrincipalOf(request, "TENANT_MEMBER");
    // Compila só porque o helper restringe o tipo: tenantId/membershipId/role existem.
    return { tenantId: member.tenantId, membershipId: member.membershipId, role: member.role };
  });
  app.get("/api/v1/vistoria/admin-helper", { config: { auth: { requirePrincipal: PLATFORM } } }, async (request) => {
    const admin = requirePrincipalOf(request, "PLATFORM_ADMIN");
    return { keys: Object.keys(admin).sort() };
  });
  // Handlers que pedem o tipo ERRADO para a própria rota: o helper recusa com 403.
  app.get("/api/v1/vistoria/membro-helper-errado", { config: { auth: { requirePrincipal: BOTH_ROLES } } }, async (request) =>
    requirePrincipalOf(request, "PLATFORM_ADMIN"),
  );
  app.get("/api/v1/vistoria/admin-helper-errado", { config: { auth: { requirePrincipal: PLATFORM } } }, async (request) =>
    requirePrincipalOf(request, "TENANT_MEMBER"),
  );
  app.get("/api/v1/vistoria/sessao", { config: { auth: { requireSession: { reason: "teste: rota só de sessão" } } } }, async (request) => ({
    session: request.auth.session?.sessionId,
    principal: request.auth.principal,
  }));
  app.get("/api/v1/vistoria/publico", { config: { auth: { public: { reason: "rota pública de teste" } } } }, async () => ({ ok: true }));

  /** Sessão real (em memória) + identidade decidida pelo teste. */
  const login = async (
    identity: "member" | "superAdmin" | "admin" | ((session: SessionPrincipal) => PrincipalResolution),
    principalType: "TENANT_MEMBER" | "PLATFORM_ADMIN" = identity === "admin" ? "PLATFORM_ADMIN" : "TENANT_MEMBER",
  ) => {
    const issued = (await sessions.createSession({ product: "vistoria", accountId: fake.addAccount().id, principalType })) as IssuedSession;
    const decide =
      identity === "member"
        ? (session: SessionPrincipal) => ({ ok: true as const, principal: memberOf(session, "INSPECTOR") })
        : identity === "superAdmin"
          ? (session: SessionPrincipal) => ({ ok: true as const, principal: memberOf(session, "SUPER_ADMIN") })
          : identity === "admin"
            ? (session: SessionPrincipal) => ({ ok: true as const, principal: adminOf(session) })
            : identity;
    identities.set(issued.principal.accountId, decide);
    return issued;
  };
  const get = (url: string, issued?: IssuedSession) =>
    app.inject({ method: "GET", url, headers: issued ? { cookie: `${COOKIE}=${issued.token.reveal()}` } : {} });

  return { app, sessions, login, get, loadPrincipal, output: () => lines.join("") };
}

describe("allowlist durante a requisição", () => {
  it("principal permitido → 200 com a identidade validada", async () => {
    const { login, get } = await setup();
    const member = await login("member");
    const admin = await login("admin");
    expect((await get("/api/v1/vistoria/empresa", member)).json()).toMatchObject({ type: "TENANT_MEMBER", tenantId: TENANT });
    expect((await get("/api/v1/vistoria/plataforma", admin)).json()).toMatchObject({ type: "PLATFORM_ADMIN" });
  });

  it("principal válido fora da allowlist → 403 FORBIDDEN; cookie preservado; sessão intacta; log PRINCIPAL_NOT_ALLOWED", async () => {
    const { login, get, output, loadPrincipal, sessions } = await setup();
    const admin = await login("admin");

    const denied = await get("/api/v1/vistoria/empresa", admin);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("FORBIDDEN");
    expect(denied.body).not.toMatch(/PLATFORM_ADMIN|TENANT_MEMBER|allow/);
    expect(denied.headers["set-cookie"]).toBeUndefined();
    // A identidade foi validada no banco ANTES da decisão (sem recusa pelo tipo da sessão).
    expect(loadPrincipal).toHaveBeenCalledTimes(1);

    const log = output();
    expect(log).toContain('"code":"PRINCIPAL_NOT_ALLOWED"');
    expect(log).toContain('"principalType":"PLATFORM_ADMIN"');
    expect(log).toContain('"route":"/api/v1/vistoria/empresa"');
    expect(log).not.toContain(admin.token.reveal());

    // A mesma sessão continua válida e funciona numa rota permitida.
    expect((await sessions.resolveSession("vistoria", admin.token.reveal())).ok).toBe(true);
    expect((await get("/api/v1/vistoria/plataforma", admin)).statusCode).toBe(200);
  });

  it("membro em rota só de administrador → 403", async () => {
    const { login, get } = await setup();
    expect((await get("/api/v1/vistoria/plataforma", await login("member"))).statusCode).toBe(403);
  });

  it("sem allowlist mista: cada tipo só nas próprias rotas, sem precedência entre identidades", async () => {
    const { login, get } = await setup();
    const member = await login("member");
    const admin = await login("admin");
    expect((await get("/api/v1/vistoria/empresa", member)).json().type).toBe("TENANT_MEMBER");
    expect((await get("/api/v1/vistoria/plataforma", admin)).json().type).toBe("PLATFORM_ADMIN");
    expect((await get("/api/v1/vistoria/plataforma", member)).statusCode).toBe(403);
    expect((await get("/api/v1/vistoria/empresa", admin)).statusCode).toBe(403);
  });

  it("decisão pela identidade VALIDADA, não pelo tipo declarado na sessão", async () => {
    const { login, get } = await setup();
    // Sessão declara TENANT_MEMBER, mas o banco diz que é administrador: rota de membro → 403.
    const declaredMember = await login("admin", "TENANT_MEMBER");
    expect((await get("/api/v1/vistoria/empresa", declaredMember)).statusCode).toBe(403);
  });

  it("conflito de identidade continua 401 (nunca chega à allowlist)", async () => {
    const { login, get, output } = await setup();
    const conflicted = await login(() => ({ ok: false, reason: "identity_conflict" }));
    for (const url of [
      "/api/v1/vistoria/empresa",
      "/api/v1/vistoria/plataforma",
      "/api/v1/vistoria/so-super-admin",
      "/api/v1/vistoria/so-inspector",
    ]) {
      expect((await get(url, conflicted)).statusCode, url).toBe(401);
    }
    expect(output()).not.toContain("PRINCIPAL_NOT_ALLOWED");
    expect(output()).not.toContain("ROLE_NOT_ALLOWED");
  });

  it("falha do banco no loader continua 503", async () => {
    const { login, get } = await setup();
    const broken = await login(() => {
      throw new DatabaseUnavailableError("timeout");
    });
    expect((await get("/api/v1/vistoria/empresa", broken)).statusCode).toBe(503);
  });

  it("CSRF continua antes de tudo: POST sem cabeçalhos → 403 sem consultar identidade", async () => {
    const { app, login, loadPrincipal } = await setup();
    const member = await login("member");
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/vistoria/empresa",
      headers: { cookie: `${COOKIE}=${member.token.reveal()}` },
    });
    expect(response.statusCode).toBe(403);
    expect(loadPrincipal).not.toHaveBeenCalled();
  });

  it("rota só de sessão (exceção justificada) e rota pública preservadas", async () => {
    const { login, get, loadPrincipal } = await setup();
    const member = await login("member");
    expect((await get("/api/v1/vistoria/sessao", member)).json()).toEqual({ session: member.principal.sessionId, principal: null });
    expect((await get("/api/v1/vistoria/sessao")).statusCode).toBe(401);
    expect((await get("/api/v1/vistoria/publico")).json()).toEqual({ ok: true });
    expect(loadPrincipal).not.toHaveBeenCalled();
  });
});

describe("papéis empresariais durante a requisição (P1.3.5.1)", () => {
  /** Linhas JSON do log com o código pedido. */
  const logEntries = (output: string, code: string) =>
    output
      .split("\n")
      .filter((line) => line.includes(`"code":"${code}"`))
      .map((line) => JSON.parse(line) as Record<string, unknown>);

  it("SUPER_ADMIN na rota exclusiva de SUPER_ADMIN → 200; INSPECTOR na mesma rota → 403", async () => {
    const { login, get } = await setup();
    const allowed = await get("/api/v1/vistoria/so-super-admin", await login("superAdmin"));
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ type: "TENANT_MEMBER", role: "SUPER_ADMIN", tenantId: TENANT });
    const denied = await get("/api/v1/vistoria/so-super-admin", await login("member"));
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error.code).toBe("FORBIDDEN");
  });

  it("INSPECTOR na rota exclusiva de INSPECTOR → 200; SUPER_ADMIN nessa rota → 403 (sem hierarquia entre papéis)", async () => {
    const { login, get } = await setup();
    const allowed = await get("/api/v1/vistoria/so-inspector", await login("member"));
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ type: "TENANT_MEMBER", role: "INSPECTOR" });
    expect((await get("/api/v1/vistoria/so-inspector", await login("superAdmin"))).statusCode).toBe(403);
  });

  it("rota que aceita os dois papéis → 200 para ambos", async () => {
    const { login, get } = await setup();
    expect((await get("/api/v1/vistoria/empresa", await login("superAdmin"))).json()).toMatchObject({ role: "SUPER_ADMIN" });
    expect((await get("/api/v1/vistoria/empresa", await login("member"))).json()).toMatchObject({ role: "INSPECTOR" });
  });

  it("PLATFORM_ADMIN em rota empresarial → 403 pela allowlist de identidade (nunca ganha papel empresarial)", async () => {
    const { login, get, output } = await setup();
    const admin = await login("admin");
    for (const url of ["/api/v1/vistoria/empresa", "/api/v1/vistoria/so-super-admin", "/api/v1/vistoria/so-inspector"]) {
      expect((await get(url, admin)).statusCode, url).toBe(403);
    }
    expect(logEntries(output(), "PRINCIPAL_NOT_ALLOWED")).toHaveLength(3);
    expect(output()).not.toContain("ROLE_NOT_ALLOWED");
  });

  it("TENANT_MEMBER (qualquer papel) em rota exclusiva de plataforma → 403 (SUPER_ADMIN não é administrador da plataforma)", async () => {
    const { login, get, output } = await setup();
    expect((await get("/api/v1/vistoria/plataforma", await login("superAdmin"))).statusCode).toBe(403);
    expect((await get("/api/v1/vistoria/plataforma", await login("member"))).statusCode).toBe(403);
    expect(logEntries(output(), "PRINCIPAL_NOT_ALLOWED")).toHaveLength(2);
    expect(output()).not.toContain("ROLE_NOT_ALLOWED");
  });

  it("papel não permitido: 403 genérico, cookie preservado, sessão intacta, identidade carregada uma vez", async () => {
    const { login, get, loadPrincipal, sessions } = await setup();
    const inspector = await login("member");
    const denied = await get("/api/v1/vistoria/so-super-admin", inspector);
    expect(denied.statusCode).toBe(403);
    expect(denied.json().error).toMatchObject({ code: "FORBIDDEN", message: "Acesso negado." });
    expect(denied.body).not.toMatch(/SUPER_ADMIN|INSPECTOR|TENANT_MEMBER|role|papel/i);
    expect(denied.headers["set-cookie"]).toBeUndefined();
    expect(loadPrincipal).toHaveBeenCalledTimes(1);
    // A sessão continua válida e funciona numa rota em que o papel é aceito.
    const resolved = await sessions.resolveSession("vistoria", inspector.token.reveal());
    expect(resolved.ok).toBe(true);
    expect((await get("/api/v1/vistoria/so-inspector", inspector)).statusCode).toBe(200);
  });

  it("log ROLE_NOT_ALLOWED: papel, método, rota e produto; sem token nem identificadores", async () => {
    const { login, get, output } = await setup();
    const inspector = await login("member");
    await get("/api/v1/vistoria/so-super-admin", inspector);
    const [entry, ...rest] = logEntries(output(), "ROLE_NOT_ALLOWED");
    expect(rest).toHaveLength(0);
    expect(entry).toMatchObject({
      code: "ROLE_NOT_ALLOWED",
      role: "INSPECTOR",
      method: "GET",
      route: "/api/v1/vistoria/so-super-admin",
      product: "vistoria",
    });
    const line = JSON.stringify(entry);
    expect(line).not.toContain(inspector.token.reveal());
    expect(line).not.toContain(TENANT);
    expect(line).not.toContain(MEMBERSHIP);
    expect(line).not.toContain(inspector.principal.accountId);
    expect(line).not.toContain(inspector.principal.sessionId);
    expect(output()).not.toContain(inspector.token.reveal());
    expect(output()).not.toContain("PRINCIPAL_NOT_ALLOWED");
  });

  it("mudança de papel entre requisições vale na requisição seguinte (o papel vem do loader a cada vez)", async () => {
    const { login, get, loadPrincipal } = await setup();
    let role: TenantRole = "SUPER_ADMIN";
    const member = await login((session) => ({ ok: true, principal: memberOf(session, role) }));
    expect((await get("/api/v1/vistoria/so-super-admin", member)).statusCode).toBe(200);
    role = "INSPECTOR"; // rebaixado no banco
    expect((await get("/api/v1/vistoria/so-super-admin", member)).statusCode).toBe(403);
    expect((await get("/api/v1/vistoria/so-inspector", member)).statusCode).toBe(200);
    role = "SUPER_ADMIN"; // promovido de volta
    expect((await get("/api/v1/vistoria/so-super-admin", member)).statusCode).toBe(200);
    expect(loadPrincipal).toHaveBeenCalledTimes(4);
  });

  it("o papel vem só do loader: a sessão não carrega papel e o tipo declarado nela não decide", async () => {
    const { login, get } = await setup();
    // Sessão declara PLATFORM_ADMIN, mas o banco diz SUPER_ADMIN da empresa: vale o banco.
    const declaredAdmin = await login("superAdmin", "PLATFORM_ADMIN");
    expect((await get("/api/v1/vistoria/so-super-admin", declaredAdmin)).statusCode).toBe(200);
    expect((await get("/api/v1/vistoria/plataforma", declaredAdmin)).statusCode).toBe(403);
    expect(Object.keys(declaredAdmin.principal)).not.toContain("role");
  });

  it("401, 503 e CSRF inalterados nas rotas com papéis", async () => {
    const { app, login, get, loadPrincipal, output } = await setup();
    expect((await get("/api/v1/vistoria/so-super-admin")).statusCode).toBe(401);
    const rejected = await login(() => ({ ok: false, reason: "membership_inactive" }));
    expect((await get("/api/v1/vistoria/so-super-admin", rejected)).statusCode).toBe(401);
    const broken = await login(() => {
      throw new DatabaseUnavailableError("timeout");
    });
    expect((await get("/api/v1/vistoria/so-inspector", broken)).statusCode).toBe(503);
    expect(loadPrincipal).toHaveBeenCalledTimes(2);

    // CSRF antes de tudo: POST sem cabeçalhos → 403 sem consultar identidade nem papel.
    const superAdmin = await login("superAdmin");
    const csrf = await app.inject({
      method: "POST",
      url: "/api/v1/vistoria/so-super-admin",
      headers: { cookie: `${COOKIE}=${superAdmin.token.reveal()}` },
    });
    expect(csrf.statusCode).toBe(403);
    expect(loadPrincipal).toHaveBeenCalledTimes(2);
    expect(output()).toContain('"code":"CSRF_REJECTED"');
    expect(output()).not.toContain("ROLE_NOT_ALLOWED");

    // Com os cabeçalhos de CSRF corretos, o POST passa pelo mesmo fluxo de papel.
    const ok = await app.inject({
      method: "POST",
      url: "/api/v1/vistoria/so-super-admin",
      headers: {
        cookie: `${COOKIE}=${superAdmin.token.reveal()}`,
        origin: VISTORIA_ORIGIN,
        "x-torres-request": "1",
        "content-type": "application/json",
        "x-torres-session": superAdmin.principal.sessionId,
      },
      payload: {},
    });
    expect(ok.statusCode).toBe(200);
  });
});

describe("requirePrincipalOf", () => {
  it("devolve o principal do tipo pedido (campos de membro garantidos)", async () => {
    const { login, get } = await setup();
    expect((await get("/api/v1/vistoria/membro-helper", await login("member"))).json()).toEqual({
      tenantId: TENANT,
      membershipId: MEMBERSHIP,
      role: "INSPECTOR",
    });
    // Administrador: só accountId/sessionId (nenhum vínculo presumido).
    expect((await get("/api/v1/vistoria/admin-helper", await login("admin"))).json()).toEqual({
      keys: ["accountId", "sessionId", "type"],
    });
  });

  it("tipo diferente do pedido → 403 (não converte nem concede identidade)", async () => {
    const { login, get, output } = await setup();
    expect((await get("/api/v1/vistoria/admin-helper-errado", await login("admin"))).statusCode).toBe(403);
    expect((await get("/api/v1/vistoria/membro-helper-errado", await login("member"))).statusCode).toBe(403);
    expect(output()).toContain('"expected":"TENANT_MEMBER"');
    expect(output()).toContain('"expected":"PLATFORM_ADMIN"');
  });

  it("sem principal validado (rota só de sessão) → 401", async () => {
    const { app, login } = await setup();
    app.get("/api/v1/vistoria/sessao-helper", { config: { auth: { requireSession: { reason: "teste do helper sem identidade" } } } }, async (request) =>
      requirePrincipalOf(request, "TENANT_MEMBER"),
    );
    const member = await login("member");
    const response = await app.inject({
      method: "GET",
      url: "/api/v1/vistoria/sessao-helper",
      headers: { cookie: `${COOKIE}=${member.token.reveal()}` },
    });
    expect(response.statusCode).toBe(401);
  });
});

// ---------------------------------------------------------------------------
// 3. Cobertura: nenhuma rota escapa da validação
// ---------------------------------------------------------------------------

/** Rotas de `printRoutes({ commonPrefix: false })` como [método, caminho completo]. */
function listRoutes(app: FastifyInstance): Array<[string, string]> {
  const routes: Array<[string, string]> = [];
  const stack: string[] = [];
  for (const line of app.printRoutes({ commonPrefix: false }).split("\n")) {
    const match = /^([│ ]*)[├└]── (.+) \(([A-Z, ]+)\)$/.exec(line.replace(/\s+$/, ""));
    if (!match) continue;
    const depth = match[1]!.length / 4;
    const path = (stack[depth - 1] ?? "") + match[2]!;
    stack[depth] = path;
    stack.length = depth + 1;
    for (const method of match[3]!.split(",").map((m) => m.trim())) routes.push([method, path]);
  }
  return routes;
}

describe("cobertura das rotas", () => {
  it("toda rota registrada na aplicação real (docs, saúde, CORS e produto) tem política validada", async () => {
    const config = loadConfig({ ...ENV, API_DOCS_ENABLED: "true", API_LOG_LEVEL: "error" });
    const lines: string[] = [];
    const app = await buildApp({ config, logDestination: { write: (chunk) => void lines.push(chunk) } });
    apps.push(app);
    app.get("/api/v1/vistoria/cobertura", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"] } } } }, async () => ({}));
    app.register(
      async (child) => {
        child.get("/", { config: { auth: { requirePrincipal: { allow: ["PLATFORM_ADMIN"] } } } }, async () => ({}));
      },
      { prefix: "/api/v1/vistoria/prefixo" },
    );
    await app.ready();

    const routes = listRoutes(app);
    // Sanidade do parser: as rotas conhecidas aparecem.
    expect(routes).toEqual(
      expect.arrayContaining([
        ["GET", "/health"],
        ["GET", "/health/ready"],
        ["GET", "/docs"],
        ["OPTIONS", "*"],
        ["GET", "/api/v1/vistoria/cobertura"],
        ["GET", "/api/v1/vistoria/prefixo"],
      ]),
    );

    for (const [method, path] of routes) {
      const url = path === "*" ? "/qualquer" : path.replace(/\*$/, "x").replace(/:[^/]+/g, "x");
      const response = await app.inject({
        method: method as "GET",
        url,
        headers: method === "OPTIONS" ? { origin: VISTORIA_ORIGIN, "access-control-request-method": "GET" } : {},
      });
      expect(response.statusCode, `${method} ${url}`).not.toBe(500);
    }
    expect(lines.join("")).not.toContain("ROUTE_POLICY_MISSING");

    // A rota com barra final criada internamente pelo Fastify herda a política (401, não 200).
    expect((await app.inject({ method: "GET", url: "/api/v1/vistoria/prefixo/" })).statusCode).toBe(401);
  });

  it("rota registrada ANTES da validação: toda requisição é recusada (500, ROUTE_POLICY_MISSING)", async () => {
    const lines: string[] = [];
    const app = Fastify({ logger: { level: "error", stream: { write: (chunk: string) => void lines.push(chunk) } } });
    apps.push(app);
    app.get("/api/v1/vistoria/escapou", async () => ({ vazou: true }));
    // Política "forjada" em config não vale: só políticas criadas pela validação contam.
    app.get("/api/v1/vistoria/forjada", { config: { authPolicy: { product: "vistoria", session: false, allow: null, roles: null, csrfExempt: false, access: "public" } as never } }, async () => ({ vazou: true }));
    app.get("/health-antes", async () => ({ vazou: true }));
    registerRouteAuthValidation(app, { environment: "test" });
    const config = loadConfig(ENV);
    registerAuth(app, { config: config.session, environment: "test", sessions: null, principals: null });
    app.get("/api/v1/vistoria/depois", { config: { auth: { public: { reason: "rota pública registrada depois" } } } }, async () => ({ ok: true }));

    for (const url of ["/api/v1/vistoria/escapou", "/api/v1/vistoria/forjada", "/health-antes"]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode, url).toBe(500);
      expect(response.body, url).not.toContain("vazou");
    }
    expect((await app.inject({ method: "GET", url: "/api/v1/vistoria/depois" })).statusCode).toBe(200);
    expect(lines.join("")).toContain("ROUTE_POLICY_MISSING");
  });

  it("registerAuth sem a validação instalada antes → erro na montagem", () => {
    const app = Fastify();
    apps.push(app);
    const config = loadConfig(ENV);
    expect(() => registerAuth(app, { config: config.session, environment: "test", sessions: null, principals: null })).toThrow(
      /registerRouteAuthValidation precisa ser chamado antes/,
    );
  });

  it("inventário: a validação viu as rotas da aplicação real, inclusive as registradas por plugins", async () => {
    const app = await buildApp({ config: loadConfig({ ...ENV, API_DOCS_ENABLED: "true" }) });
    apps.push(app);
    await app.ready();
    const seen = app.routeAuthInventory.map((route) => `${route.method} ${route.url}`);
    expect(seen).toEqual(expect.arrayContaining(["OPTIONS *", "GET /health", "GET /health/ready", "GET /docs", "GET /docs/json"]));
  });

  it("inventário: toda rota de produto tem exatamente uma política válida; as demais ficam fora do escopo", async () => {
    const app = await buildApp({ config: loadConfig({ ...ENV, API_DOCS_ENABLED: "true" }) });
    apps.push(app);
    app.get("/api/v1/vistoria/a", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } } } }, async () => ({}));
    app.post("/api/v1/vistoria/b", { config: { auth: { requireSession: { reason: "logout encerra a própria sessão" } } } }, async () => ({}));
    app.post("/api/v1/vistoria/c", { config: { auth: { public: { reason: "endpoint público de autenticação" } } } }, async () => ({}));
    app.get("/api/v1/consulta/d", { config: { auth: { requireSession: true } } }, async () => ({}));
    app.get("/api/v1/consulta/e", { config: { auth: { public: { reason: "catálogo público do consulta" } } } }, async () => ({}));
    await app.ready();

    const productRoutes = app.routeAuthInventory.filter((route) => route.product !== null);
    expect(productRoutes.length).toBeGreaterThanOrEqual(5);
    for (const route of productRoutes) {
      expect(["principal", "session", "public"], `${route.method} ${route.url}`).toContain(route.access);
    }
    for (const route of app.routeAuthInventory.filter((route) => route.product === null)) {
      expect(route.access, `${route.method} ${route.url}`).toBe("unscoped");
    }
    const byUrl = (url: string) => productRoutes.find((route) => route.url === url && route.method !== "HEAD")?.access;
    expect([byUrl("/api/v1/vistoria/a"), byUrl("/api/v1/vistoria/b"), byUrl("/api/v1/vistoria/c")]).toEqual(["principal", "session", "public"]);
    expect([byUrl("/api/v1/consulta/d"), byUrl("/api/v1/consulta/e")]).toEqual(["session", "public"]);
    expect(Object.isFrozen(productRoutes[0])).toBe(true);
  });

  it("inventário: papéis explícitos nas rotas de membro; nenhuma rota de plataforma, sessão ou pública com papéis", async () => {
    const app = await buildApp({ config: loadConfig({ ...ENV, API_DOCS_ENABLED: "true" }) });
    apps.push(app);
    app.get("/api/v1/vistoria/super", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] } } } }, async () => ({}));
    app.get("/api/v1/vistoria/insp", { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR"] } } } }, async () => ({}));
    app.post(
      "/api/v1/vistoria/ambos",
      { config: { auth: { requirePrincipal: { allow: ["TENANT_MEMBER"], roles: ["INSPECTOR", "SUPER_ADMIN"] } } } },
      async () => ({}),
    );
    app.get("/api/v1/vistoria/plat", { config: { auth: { requirePrincipal: { allow: ["PLATFORM_ADMIN"] } } } }, async () => ({}));
    app.post("/api/v1/vistoria/sair", { config: { auth: { requireSession: { reason: "logout encerra a própria sessão" } } } }, async () => ({}));
    app.post("/api/v1/vistoria/entrar", { config: { auth: { public: { reason: "endpoint público de autenticação" } } } }, async () => ({}));
    app.get("/api/v1/consulta/conta", { config: { auth: { requireSession: true } } }, async () => ({}));
    await app.ready();

    const inventory = app.routeAuthInventory;
    for (const route of inventory) {
      const label = `${route.method} ${route.url}`;
      if (route.allow?.includes("TENANT_MEMBER")) {
        // Rota empresarial: só TENANT_MEMBER e com papéis explícitos.
        expect(route.allow, label).toEqual(["TENANT_MEMBER"]);
        expect(route.roles?.length, label).toBeGreaterThan(0);
      } else {
        expect(route.roles, label).toBeNull();
      }
      if (route.access !== "principal") expect(route.allow, label).toBeNull();
    }

    const find = (method: string, url: string) => inventory.find((route) => route.method === method && route.url === url)!;
    expect(find("GET", "/api/v1/vistoria/super")).toMatchObject({ allow: ["TENANT_MEMBER"], roles: ["SUPER_ADMIN"] });
    expect(find("GET", "/api/v1/vistoria/insp")).toMatchObject({ roles: ["INSPECTOR"] });
    expect(find("POST", "/api/v1/vistoria/ambos")).toMatchObject({ roles: ["INSPECTOR", "SUPER_ADMIN"] });
    expect(find("GET", "/api/v1/vistoria/plat")).toMatchObject({ access: "principal", allow: ["PLATFORM_ADMIN"], roles: null });
    expect(find("POST", "/api/v1/vistoria/sair")).toMatchObject({ access: "session", allow: null, roles: null });
    expect(find("POST", "/api/v1/vistoria/entrar")).toMatchObject({ access: "public", allow: null, roles: null });
    expect(find("GET", "/api/v1/consulta/conta")).toMatchObject({ access: "session", roles: null });
    expect(find("GET", "/health")).toMatchObject({ access: "unscoped", allow: null, roles: null });

    // Imutável: entrada e listas congeladas (as mesmas da política).
    const super_ = find("GET", "/api/v1/vistoria/super");
    expect(Object.isFrozen(super_)).toBe(true);
    expect(Object.isFrozen(super_.roles)).toBe(true);
    expect(Object.isFrozen(super_.allow)).toBe(true);
    expect(() => (super_.roles as string[]).push("INSPECTOR")).toThrow(TypeError);
  });
});
