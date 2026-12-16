import type { FastifyInstance, FastifyRequest, RouteOptions } from "fastify";
import type { RuntimeEnv } from "../../config/env.ts";
import { isMutatingMethod } from "./http/csrf-guard.ts";
import {
  AUTHORITATIVE_PRINCIPAL_TYPES,
  TENANT_ROLES,
  type AuthoritativePrincipalType,
  type TenantRole,
} from "./principal/load-principal.ts";
import { PRINCIPAL_TYPES, isPrincipalAllowedForProduct, productFromPath, type AuthProduct } from "./products.ts";

/**
 * Política de autenticação/autorização de cada rota (P1.3.4E.1).
 *
 * `config.auth` é validado NO REGISTRO da rota (a aplicação não sobe com
 * configuração inválida) e convertido numa política normalizada, copiada e
 * congelada, gravada em `config.authPolicy`. Durante a requisição só a
 * política validada vale: rota de produto sem política validada (ex.:
 * registrada antes deste hook) é recusada com 500 (falha fechada).
 *
 * Formatos aceitos em `config.auth` (nenhum outro campo é aceito):
 * - `product`: opcional e redundante; deve repetir o prefixo `/api/v1/<produto>`.
 * - `requirePrincipal: { allow: [...] }`: sessão válida + identidade validada
 *   no banco (`loadPrincipal`) + tipo na allowlist. Só no vistoria. `allow`
 *   não vazio, sem repetição, só com PLATFORM_ADMIN e/ou TENANT_MEMBER.
 *   `requirePrincipal: true` (formato antigo) é recusado.
 *   Papéis empresariais (P1.3.5.1): rota que aceita TENANT_MEMBER declara
 *   `allow: ["TENANT_MEMBER"], roles: [...]` (SUPER_ADMIN e/ou INSPECTOR);
 *   rota de PLATFORM_ADMIN declara `allow: ["PLATFORM_ADMIN"]`, sem `roles`.
 *   Allowlist mista (TENANT_MEMBER + PLATFORM_ADMIN) é recusada: sem
 *   precedência entre identidades e sem papel empresarial para a plataforma.
 * - `requireSession`: só sessão, sem identidade de negócio.
 *   - vistoria: SOMENTE `{ reason }` (exceção justificada, ex.: logout, MFA,
 *     ciclo de sessão). Rota de negócio do vistoria precisa de `requirePrincipal`.
 *   - consulta: `true` ou `{ reason }` (CUSTOMER ainda sem fonte autoritativa).
 * - `public: { reason }` (P1.3.4E.1.1): rota de produto acessível sem sessão,
 *   com justificativa. `public: true` não é aceito.
 * - `csrfExempt: { reason }`: somente NODE_ENV=test, sem produto nem sessão.
 * - `recentMfa: true` (P1.5.2.5.3, nível N4): além da política declarada (que precisa exigir sessão:
 *   `requirePrincipal` ou `requireSession`), exige elevação MFA recente desta sessão (session/recent-mfa.ts).
 *   Só `true` é aceito; ausente = `false`.
 *
 * Rota sob `/api/v1/vistoria` ou `/api/v1/consulta` declara EXATAMENTE UMA
 * política: `requirePrincipal`, `requireSession` ou `public`. Sem
 * declaração, a inicialização falha: nenhuma rota de produto fica pública por
 * omissão. Rotas fora dos produtos (saúde, documentação) não mudam.
 */

export interface SessionOnlyRouteConfig {
  /** Por que esta rota precisa só de sessão (mín. 10 caracteres). */
  reason: string;
}

/** Rota da administração da plataforma: sem papéis empresariais. */
export interface PlatformAdminRouteConfig {
  allow: readonly ["PLATFORM_ADMIN"];
  roles?: never;
}

/** Rota empresarial: papéis obrigatórios, não vazios, sem repetição. */
export interface TenantMemberRouteConfig {
  allow: readonly ["TENANT_MEMBER"];
  roles: readonly [TenantRole, ...TenantRole[]];
}

export type RequirePrincipalRouteConfig = PlatformAdminRouteConfig | TenantMemberRouteConfig;

export interface RouteAuthConfig {
  /** Opcional e redundante: se presente, deve ser igual ao produto do prefixo. */
  product?: AuthProduct;
  /** vistoria: só `{ reason }`; consulta: `true` ou `{ reason }`. */
  requireSession?: true | SessionOnlyRouteConfig;
  requirePrincipal?: RequirePrincipalRouteConfig;
  /** Rota de produto pública, com justificativa (mín. 10 caracteres). */
  public?: { reason: string };
  /** Somente NODE_ENV=test. */
  csrfExempt?: { reason: string };
  /** N4 (P1.5.2.5.3): elevação MFA recente; só com requirePrincipal ou requireSession. */
  recentMfa?: true;
}

/**
 * Acesso exigido pela rota:
 * - `principal`: sessão + identidade validada + allowlist;
 * - `session`: só sessão;
 * - `public`: rota de produto declarada pública;
 * - `unscoped`: fora dos produtos (saúde, documentação, isenções de teste).
 */
export type RouteAccess = "principal" | "session" | "public" | "unscoped";

/** Política normalizada e congelada (o que vale durante a requisição). */
export interface RouteAuthPolicy {
  readonly product: AuthProduct | null;
  /** Exige sessão válida (só sessão, ou como base da identidade). */
  readonly session: boolean;
  /** Tipos aceitos (lista congelada); `null` = rota não exige identidade de negócio. */
  readonly allow: readonly AuthoritativePrincipalType[] | null;
  /**
   * Papéis empresariais aceitos (lista congelada). Não nulo só quando `allow`
   * é exatamente `["TENANT_MEMBER"]`; `null` nas demais rotas.
   */
  readonly roles: readonly TenantRole[] | null;
  readonly csrfExempt: boolean;
  readonly access: RouteAccess;
  /** N4: exige elevação MFA recente da sessão (P1.5.2.5.3). */
  readonly recentMfa: boolean;
  /**
   * Exige `X-Torres-Session` (expected-session.ts, P1.5.3.4). DERIVADO, nunca declarado: toda rota mutável
   * de negócio de uma empresa (`allow: ["TENANT_MEMBER"]`). Uma rota nova de escrita já nasce protegida.
   * Ficam de fora a sessão (login, logout, troca de empresa, gerenciamento, MFA) e a administração da
   * plataforma: nelas o cabeçalho continua opcional, e conferido se vier.
   */
  readonly expectedSessionRequired: boolean;
}

export interface RouteValidationOptions {
  /** `true` só com NODE_ENV=test. */
  allowCsrfExemptions: boolean;
}

/** Rota vista pela validação (inventário para testes de cobertura). */
export interface ValidatedRoute {
  readonly method: string;
  readonly url: string;
  readonly product: AuthProduct | null;
  readonly access: RouteAccess;
  /** Mesmas listas congeladas da política (`null` quando não se aplicam). */
  readonly allow: readonly AuthoritativePrincipalType[] | null;
  readonly roles: readonly TenantRole[] | null;
  readonly recentMfa: boolean;
  readonly expectedSessionRequired: boolean;
}

declare module "fastify" {
  interface FastifyContextConfig {
    auth?: RouteAuthConfig;
    /** Gravado pela validação; nunca configure manualmente. */
    authPolicy?: RouteAuthPolicy;
  }
  interface FastifyInstance {
    /** Rotas que passaram pela validação, na ordem de registro. */
    readonly routeAuthInventory: readonly ValidatedRoute[];
  }
}

const AUTH_PATH_SEGMENT = /(^|\/)auth(\/|$)/i;
const MIN_REASON_LENGTH = 10;
const AUTH_KEYS = new Set(["product", "requireSession", "requirePrincipal", "public", "csrfExempt", "recentMfa"]);

/** Produtos cujos principais têm fonte autoritativa no banco independente (P1.3.4D). */
const PRODUCTS_WITH_AUTHORITATIVE_PRINCIPALS: ReadonlySet<AuthProduct> = new Set<AuthProduct>(["vistoria"]);

/** Só políticas criadas aqui valem durante a requisição (não dá para forjar uma em `config`). */
const validatedPolicies = new WeakSet<RouteAuthPolicy>();

function methodsOf(route: Pick<RouteOptions, "method">): string[] {
  return (Array.isArray(route.method) ? route.method : [route.method]).map((method) => String(method).toUpperCase());
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `{ reason }` com só esse campo e texto suficiente. */
function isReasonObject(value: unknown): value is { reason: string } {
  return (
    isPlainObject(value) &&
    Object.keys(value).length === 1 &&
    typeof value.reason === "string" &&
    value.reason.trim().length >= MIN_REASON_LENGTH
  );
}

const AUTHORITATIVE = new Set<string>(AUTHORITATIVE_PRINCIPAL_TYPES);
const KNOWN_TYPES = new Set<string>(PRINCIPAL_TYPES);
const KNOWN_ROLES = new Set<string>(TENANT_ROLES);
const PRINCIPAL_KEYS = new Set(["allow", "roles"]);

interface ValidatedPrincipalRule {
  allow: Set<AuthoritativePrincipalType>;
  roles: Set<TenantRole> | null;
}

/** Valida e copia allowlist e papéis; lança com mensagem específica. */
function validateAllow(value: unknown, product: AuthProduct, fail: (message: string) => never): ValidatedPrincipalRule {
  if (typeof value === "boolean") {
    fail("requirePrincipal: true não é mais aceito; declare os tipos: requirePrincipal: { allow: [...] }.");
  }
  if (!isPlainObject(value) || Object.keys(value).some((key) => !PRINCIPAL_KEYS.has(key))) {
    fail("requirePrincipal precisa ser { allow: [...], roles?: [...] }, sem outros campos.");
  }
  const allow = value.allow;
  if (!Array.isArray(allow) || allow.length === 0) fail("requirePrincipal.allow precisa ser uma lista não vazia.");

  const accepted = new Set<AuthoritativePrincipalType>();
  for (const item of allow) {
    if (typeof item !== "string") fail("requirePrincipal.allow aceita só nomes de tipo (texto).");
    if (!KNOWN_TYPES.has(item)) fail(`requirePrincipal.allow: tipo desconhecido ${JSON.stringify(item)}.`);
    if (!AUTHORITATIVE.has(item)) {
      fail(`requirePrincipal.allow: ${item} ainda não tem fonte autoritativa e não pode ser autorizado.`);
    }
    const type = item as AuthoritativePrincipalType;
    if (accepted.has(type)) fail(`requirePrincipal.allow: ${type} repetido.`);
    if (!isPrincipalAllowedForProduct(product, type)) fail(`requirePrincipal.allow: ${type} não pertence ao produto ${product}.`);
    accepted.add(type);
  }

  // Papéis empresariais: só em rota exclusivamente de TENANT_MEMBER, e obrigatórios nela.
  if (accepted.has("TENANT_MEMBER") && accepted.size > 1) {
    fail(
      "requirePrincipal.allow: TENANT_MEMBER não pode ser combinado com outro tipo (allowlist mista proibida); " +
        "declare rotas separadas para PLATFORM_ADMIN e para TENANT_MEMBER.",
    );
  }
  if (!accepted.has("TENANT_MEMBER")) {
    if (value.roles !== undefined) {
      fail('requirePrincipal.roles só se aplica a allow: ["TENANT_MEMBER"]; PLATFORM_ADMIN não tem papéis empresariais.');
    }
    return { allow: accepted, roles: null };
  }
  return { allow: accepted, roles: validateRoles(value.roles, fail) };
}

/** Valida e copia os papéis empresariais (obrigatórios em rota de TENANT_MEMBER). */
function validateRoles(value: unknown, fail: (message: string) => never): Set<TenantRole> {
  if (value === undefined) {
    fail('rota com allow: ["TENANT_MEMBER"] precisa declarar requirePrincipal.roles (SUPER_ADMIN e/ou INSPECTOR).');
  }
  if (!Array.isArray(value) || value.length === 0) fail("requirePrincipal.roles precisa ser uma lista não vazia.");
  const roles = new Set<TenantRole>();
  for (const item of value as unknown[]) {
    if (typeof item !== "string") fail("requirePrincipal.roles aceita só nomes de papel (texto).");
    if (!KNOWN_ROLES.has(item as string)) fail(`requirePrincipal.roles: papel desconhecido ${JSON.stringify(item)}.`);
    const role = item as TenantRole;
    if (roles.has(role)) fail(`requirePrincipal.roles: ${role} repetido.`);
    roles.add(role);
  }
  return roles;
}

/**
 * Valida a configuração de autenticação de uma rota e devolve a política
 * normalizada e congelada. Lança (impede a inicialização) se for inválida ou insegura.
 */
export function validateRouteAuthConfig(
  route: Pick<RouteOptions, "method" | "url" | "config">,
  options: RouteValidationOptions,
): RouteAuthPolicy {
  const auth: unknown = (route.config as { auth?: unknown } | undefined)?.auth;
  const product = productFromPath(route.url);
  const label = `${methodsOf(route).join(",")} ${route.url}`;
  const fail = (message: string): never => {
    throw new Error(`Rota ${label}: ${message}`);
  };

  if (auth !== undefined && !isPlainObject(auth)) fail("config.auth precisa ser um objeto.");
  const config = (auth ?? {}) as Record<string, unknown>;
  const unknownKeys = Object.keys(config).filter((key) => !AUTH_KEYS.has(key));
  if (unknownKeys.length > 0) fail(`config.auth tem campo(s) desconhecido(s): ${unknownKeys.join(", ")}.`);

  if (config.product !== undefined && config.product !== product) {
    fail(`rota do produto ${String(config.product)} precisa ficar sob o prefixo /api/v1/${String(config.product)}.`);
  }

  // requireSession: só sessão.
  const requireSession = config.requireSession;
  if (requireSession !== undefined) {
    if (requireSession !== true && !isPlainObject(requireSession)) {
      fail("requireSession precisa ser true (só no consulta) ou { reason }.");
    }
    if (!product) fail("requireSession exige uma rota sob /api/v1/<produto>.");
    if (isPlainObject(requireSession) && !isReasonObject(requireSession)) {
      fail(`requireSession: { reason } exige só o campo reason, com justificativa de ao menos ${MIN_REASON_LENGTH} caracteres.`);
    }
    if (product === "vistoria" && requireSession === true) {
      fail(
        "no vistoria, rota de negócio exige requirePrincipal: { allow: [...] }; " +
          "rota que precisa só de sessão (logout, MFA, ciclo de sessão) declara requireSession: { reason }.",
      );
    }
  }

  // requirePrincipal: identidade validada + allowlist.
  let allow: Set<AuthoritativePrincipalType> | null = null;
  let roles: Set<TenantRole> | null = null;
  if (config.requirePrincipal !== undefined) {
    if (!product) fail("requirePrincipal exige uma rota sob /api/v1/<produto>.");
    if (!PRODUCTS_WITH_AUTHORITATIVE_PRINCIPALS.has(product!)) {
      fail(`requirePrincipal ainda não é suportado no produto ${product} (sem fonte autoritativa).`);
    }
    if (requireSession !== undefined) fail("use requirePrincipal OU requireSession (requirePrincipal já exige sessão).");
    ({ allow, roles } = validateAllow(config.requirePrincipal, product!, fail));
  }

  // public: rota de produto aberta, sempre com justificativa explícita.
  const publicRoute = config.public;
  if (publicRoute !== undefined) {
    if (!product) fail("public só se aplica a rotas sob /api/v1/<produto> (as demais não precisam declarar).");
    if (!isReasonObject(publicRoute)) {
      fail(`public precisa ser { reason }, só com esse campo e justificativa de ao menos ${MIN_REASON_LENGTH} caracteres.`);
    }
    if (requireSession !== undefined || config.requirePrincipal !== undefined) {
      fail("public não pode ser combinado com requireSession nem requirePrincipal.");
    }
  }

  // Rota de produto: exatamente uma política declarada (nunca pública por omissão).
  if (product) {
    const declared = [config.requirePrincipal, requireSession, publicRoute].filter((value) => value !== undefined).length;
    if (declared !== 1) {
      fail(
        "rota de produto precisa declarar exatamente uma política em config.auth: " +
          "requirePrincipal: { allow: [...] }, requireSession ou public: { reason }.",
      );
    }
  }

  const csrfExempt = config.csrfExempt;
  if (csrfExempt !== undefined) {
    // Barreira principal: ambiente, não nome de rota.
    if (!options.allowCsrfExemptions) {
      fail("isenção de CSRF só é aceita em NODE_ENV=test (nenhuma rota real pode ser isenta).");
    }
    if (!isReasonObject(csrfExempt)) fail("isenção de CSRF exige justificativa explícita.");
    // Barreiras adicionais (mesmo em teste): sem produto, sem sessão, fora de /auth.
    if (product || requireSession !== undefined || config.requirePrincipal !== undefined || publicRoute !== undefined) {
      fail("rota isenta de CSRF não pode usar produto nem cookie de sessão.");
    }
    if (AUTH_PATH_SEGMENT.test(route.url)) fail("rotas de autenticação não podem ser isentas de CSRF.");
  }

  // N4 (P1.5.2.5.3): só sobre uma política que já exige sessão.
  const recentMfa = config.recentMfa;
  if (recentMfa !== undefined) {
    if (recentMfa !== true) fail("recentMfa só aceita true.");
    if (requireSession === undefined && config.requirePrincipal === undefined) {
      fail("recentMfa exige requirePrincipal ou requireSession (a elevação é da sessão).");
    }
  }

  if (methodsOf(route).some(isMutatingMethod) && !product && csrfExempt === undefined) {
    fail("rota mutável precisa ficar sob /api/v1/<produto> (CSRF).");
  }

  const policy: RouteAuthPolicy = Object.freeze({
    product,
    session: requireSession !== undefined || allow !== null,
    allow: allow ? Object.freeze([...allow]) : null,
    roles: roles ? Object.freeze([...roles]) : null,
    csrfExempt: csrfExempt !== undefined,
    access: !product ? "unscoped" : allow !== null ? "principal" : requireSession !== undefined ? "session" : "public",
    recentMfa: recentMfa === true,
    expectedSessionRequired: allow !== null && allow.has("TENANT_MEMBER") && methodsOf(route).some(isMutatingMethod),
  });
  validatedPolicies.add(policy);
  return policy;
}

/** Política validada da rota atual; `null` se a rota não passou pela validação. */
export function routeAuthPolicyOf(request: FastifyRequest): RouteAuthPolicy | null {
  const policy = request.routeOptions.config?.authPolicy;
  return policy && validatedPolicies.has(policy) ? policy : null;
}

/**
 * Instala a validação de rotas. Deve ser a PRIMEIRA coisa registrada na
 * instância raiz (antes de CORS, documentação e qualquer rota): rotas
 * registradas antes deste hook não são validadas e, se forem de produto, são
 * recusadas em toda requisição.
 */
export function registerRouteAuthValidation(app: FastifyInstance, options: { environment: RuntimeEnv }): void {
  const allowCsrfExemptions = options.environment === "test";
  const inventory: ValidatedRoute[] = [];
  app.decorate("routeAuthInventory", inventory);
  app.addHook("onRoute", (route) => {
    const policy = validateRouteAuthConfig(route, { allowCsrfExemptions });
    route.config = { ...(route.config ?? {}), authPolicy: policy };
    for (const method of methodsOf(route)) {
      inventory.push(
        Object.freeze({
          method,
          url: route.url,
          product: policy.product,
          access: policy.access,
          allow: policy.allow,
          roles: policy.roles,
          recentMfa: policy.recentMfa,
          expectedSessionRequired: policy.expectedSessionRequired && isMutatingMethod(method),
        }),
      );
    }
  });
}
