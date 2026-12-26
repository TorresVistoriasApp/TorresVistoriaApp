import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { isProductPublished, type RuntimeEnv, type SessionConfig } from "../../config/env.ts";
import { HttpError } from "../../shared/errors/http-error.ts";
import { evaluateCsrf, isMutatingMethod } from "./http/csrf-guard.ts";
import {
  clearSessionCookie,
  readSessionCookie,
  sessionCookieProfile,
  setSessionCookie,
} from "./http/session-cookie.ts";
import { AUTH_PRODUCTS, productFromPath, type AuthProduct } from "./products.ts";
import {
  TENANT_ROLES,
  type AuthenticatedPrincipal,
  type AuthoritativePrincipalType,
  type PrincipalLoader,
  type TenantRole,
} from "./principal/load-principal.ts";
import { routeAuthPolicyOf, type RouteAuthPolicy } from "./route-auth-policy.ts";
import { assertExpectedSession } from "./session/expected-session.ts";
import { authorizeRecentMfa, mfaElevationRequired, type RecentMfaGrant, type RecentMfaService } from "./session/recent-mfa.ts";
import type { IssuedSession, SessionPrincipal, SessionService } from "./session/session-service.ts";

/**
 * Autenticação por sessão, identidade e proteção CSRF (P1.3.3B; endurecida na
 * P1.3.3B.2; identidade na P1.3.4D; allowlist por rota na P1.3.4E.1).
 *
 * Produto da rota: SEMPRE o prefixo `/api/v1/<produto>` do padrão registrado
 * (definido pelo servidor, nunca pelo cliente nem pelo `Origin`). Rotas de
 * produto precisam ficar sob o prefixo; `config.auth.product` só é aceito se
 * repetir o prefixo. Assim CSRF e CORS (cors-policy.ts) usam o mesmo produto.
 *
 * A configuração de cada rota (`config.auth`) é validada no registro por
 * route-auth-policy.ts, que grava a política normalizada e congelada. Aqui só
 * a política validada é aplicada, nesta ordem:
 *   1. CSRF (métodos mutáveis);
 *   2. sessão (rotas com `requireSession` ou `requirePrincipal`);
 *   3. identidade no banco (`loadPrincipal`, rotas com `requirePrincipal`);
 *   4. allowlist: tipo validado fora de `allow` → 403 FORBIDDEN;
 *   5. N4 (`recentMfa`, P1.5.2.5.3): elevação MFA recente da sessão → senão 403 MFA_ELEVATION_REQUIRED.
 * Nenhuma decisão usa o tipo declarado na sessão antes da validação no banco.
 *
 * Métodos: só GET, HEAD e OPTIONS são seguros; qualquer outro (inclusive
 * métodos extras aceitos pelo Fastify, como QUERY, TRACE, LOCK) é mutável.
 *
 * Cookies de sessão só podem ser emitidos/apagados por rota do MESMO produto e
 * não isenta: verificado nos helpers e, de novo, num `onSend` que barra
 * `Set-Cookie` de sessão vindo de qualquer outro lugar (falha fechada, 500).
 */

export type { RouteAuthConfig, RouteAuthPolicy, RouteValidationOptions } from "./route-auth-policy.ts";
export { validateRouteAuthConfig } from "./route-auth-policy.ts";

export interface RequestAuthContext {
  /** Produto da rota (`null` fora de `/api/v1/<produto>`). */
  product: AuthProduct | null;
  /** Sessão válida (dados do mecanismo de sessão). Preenchida em rotas com `requireSession` ou `requirePrincipal`. */
  session: SessionPrincipal | null;
  /** Identidade validada no banco E aceita pela allowlist da rota. Só em rotas com `requirePrincipal`. */
  principal: AuthenticatedPrincipal | null;
  /** Direito N4 da requisição (rotas com `recentMfa: true`); reconferido na transação da operação. */
  recentMfa: RecentMfaGrant | null;
}

declare module "fastify" {
  interface FastifyRequest {
    auth: RequestAuthContext;
  }
}

export interface AuthPluginOptions {
  config: SessionConfig;
  /** Ambiente da aplicação: isenções de CSRF só existem em `test` (defesa adicional à validação). */
  environment: RuntimeEnv;
  /** `null` sem banco: rotas com `requireSession` respondem 503. */
  sessions: SessionService | null;
  /** `null` sem banco: rotas com `requirePrincipal` respondem 503. */
  principals: PrincipalLoader | null;
  /** N4 (P1.5.2.5.3). `null`/ausente sem banco: rotas com `recentMfa` respondem 503. */
  recentMfa?: RecentMfaService | null;
}

const unauthenticated = () => new HttpError(401, "UNAUTHORIZED", "Autenticação necessária.");
const notFound = () => new HttpError(404, "NOT_FOUND", "Recurso não encontrado.");
const forbidden = () => new HttpError(403, "FORBIDDEN", "Acesso negado.");

/** Produto da rota em atendimento (padrão registrado; `null` em 404 ou fora dos prefixos). */
function routeProduct(request: FastifyRequest): AuthProduct | null {
  return request.is404 ? null : productFromPath(request.routeOptions.url);
}

/** Só a política VALIDADA conta; sem ela, nenhuma isenção. */
function isExemptRoute(request: FastifyRequest): boolean {
  return routeAuthPolicyOf(request)?.csrfExempt === true;
}

/** Falha (500) se a rota atual não pode emitir/apagar o cookie de sessão deste produto. */
function assertSessionCookieRoute(reply: FastifyReply, product: AuthProduct): void {
  const request = reply.request;
  if (isExemptRoute(request) || routeProduct(request) !== product) {
    throw new Error(`Cookie de sessão de ${product} só pode ser emitido por rota não isenta sob /api/v1/${product}.`);
  }
}

/** Nome do cookie de um `Set-Cookie` (texto antes do primeiro `=`). */
function setCookieName(header: string): string {
  const separator = header.indexOf("=");
  return (separator === -1 ? header : header.slice(0, separator)).trim().toLowerCase();
}

export function registerAuth(app: FastifyInstance, options: AuthPluginOptions): void {
  const { config, sessions, principals } = options;
  const recentMfaService = options.recentMfa ?? null;
  const allowCsrfExemptions = options.environment === "test";
  const cookieProducts = new Map<string, AuthProduct>(
    AUTH_PRODUCTS.map((product) => [config.products[product].cookieName.toLowerCase(), product]),
  );

  // A validação das rotas (route-auth-policy.ts) precisa estar instalada ANTES,
  // no início da montagem da aplicação; sem ela, nenhuma rota teria política.
  if (!app.hasDecorator("routeAuthInventory")) {
    throw new Error("registerRouteAuthValidation precisa ser chamado antes de registerAuth.");
  }

  app.decorateRequest("auth", null as unknown as RequestAuthContext);

  app.addHook("onRequest", async (request, reply) => {
    const product = routeProduct(request);
    request.auth = { product, session: null, principal: null, recentMfa: null };

    // Rota inexistente: segue para o 404 (nenhuma regra de sessão/CSRF se aplica).
    if (request.is404) return;

    // Rota sem política validada (registrada fora da validação): falha fechada, em QUALQUER rota.
    const policy = routeAuthPolicyOf(request);
    if (!policy) {
      request.log.error(
        { code: "ROUTE_POLICY_MISSING", method: request.method, route: request.routeOptions.url },
        "route without validated auth policy",
      );
      throw new Error("Rota sem política de autenticação validada.");
    }

    // Produto sem origens em production (Consulta não publicado): nenhuma rota dele existe para fora. Antes do CSRF,
    // que com allowlist vazia ainda aceitaria `Sec-Fetch-Site: same-origin`, e antes de ler ou emitir cookie.
    if (product && !isProductPublished(options.environment, config.products[product])) {
      request.log.info({ code: "PRODUCT_NOT_PUBLISHED", product }, "product not published");
      throw notFound();
    }

    const exempt = allowCsrfExemptions && isExemptRoute(request);
    if (isMutatingMethod(request.method) && !exempt) {
      if (!product) {
        request.log.warn({ code: "CSRF_REJECTED", reason: "route_without_product" }, "csrf check failed");
        throw forbidden();
      }
      const decision = evaluateCsrf({
        method: request.method,
        headers: request.headers,
        allowedOrigins: config.products[product].allowedOrigins,
      });
      if (!decision.ok) {
        request.log.info({ code: "CSRF_REJECTED", reason: decision.reason, product }, "csrf check failed");
        throw forbidden();
      }
    }

    if (!product || !policy.session) return;
    request.auth.session = await resolveSessionPrincipal(request, reply, product);
    // Antes da identidade e do handler: a sessão do cookie pode não ser a que a tela mostrava.
    assertExpectedSession(request, request.auth.session, {
      required: policy.expectedSessionRequired && isMutatingMethod(request.method),
    });
    if (policy.allow) {
      request.auth.principal = await resolveAllowedPrincipal(request, request.auth.session, policy);
    }
    if (policy.recentMfa) request.auth.recentMfa = await resolveRecentMfa(request, request.auth.session);
  });

  /**
   * N4: só DEPOIS da sessão (e da identidade, quando a rota a exige). Leitura sem trava; a operação reconfere
   * na própria transação (`confirmRecentMfa`). Recusa → 403 genérico; o motivo vai só para o log.
   */
  async function resolveRecentMfa(request: FastifyRequest, session: SessionPrincipal): Promise<RecentMfaGrant> {
    if (!recentMfaService) throw new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");
    const { grant, state } = await authorizeRecentMfa({ service: recentMfaService, environment: options.environment, session });
    if (!grant) {
      request.log.info(
        { code: "MFA_ELEVATION_REQUIRED", factorActive: state.factorActive, method: request.method, route: request.routeOptions.url, product: session.product },
        "recent mfa elevation required",
      );
      throw mfaElevationRequired();
    }
    return grant;
  }

  // Barreira final: `Set-Cookie` de sessão só sai de rota não isenta do mesmo produto,
  // mesmo que o handler escreva o cabeçalho diretamente (sem os helpers).
  app.addHook("onSend", async (request, reply, payload) => {
    const header = reply.getHeader("set-cookie");
    if (header === undefined) return payload;
    const cookies = (Array.isArray(header) ? header : [String(header)]).map(String);
    const allowedProduct = isExemptRoute(request) ? null : routeProduct(request);
    const misplaced = cookies.filter((cookie) => {
      const product = cookieProducts.get(setCookieName(cookie));
      return product !== undefined && product !== allowedProduct;
    });
    if (misplaced.length === 0) return payload;

    // `reply.header("set-cookie", …)` ACRESCENTA no Fastify: remove tudo e regrava só os permitidos.
    const kept = cookies.filter((cookie) => !misplaced.includes(cookie));
    reply.removeHeader("set-cookie");
    if (kept.length > 0) reply.header("set-cookie", kept);
    request.log.error({ code: "SESSION_COOKIE_BLOCKED" }, "session cookie emitted outside its product route");
    throw new Error("Cookie de sessão emitido fora da rota do produto.");
  });

  /**
   * Identidade de negócio a partir de uma sessão JÁ válida. Recusa → 401
   * genérico (o motivo só vai para o log). O cookie NÃO é apagado: a sessão em
   * si continua válida (ex.: vínculo suspenso pode ser reativado). Erros do
   * banco propagam como 503/500 seguros; nenhuma identidade é concedida.
   */
  async function resolveAllowedPrincipal(
    request: FastifyRequest,
    session: SessionPrincipal,
    policy: RouteAuthPolicy,
  ): Promise<AuthenticatedPrincipal> {
    if (!principals) throw new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");
    const result = await principals.loadPrincipal(session);
    if (!result.ok) {
      request.log.info({ code: "PRINCIPAL_REJECTED", reason: result.reason, product: session.product }, "principal rejected");
      throw unauthenticated();
    }
    // Allowlist: só DEPOIS da identidade validada no banco. Sem precedência entre tipos.
    if (!policy.allow?.includes(result.principal.type)) {
      request.log.info(
        {
          code: "PRINCIPAL_NOT_ALLOWED",
          principalType: result.principal.type,
          method: request.method,
          route: request.routeOptions.url,
          product: session.product,
        },
        "principal not allowed on route",
      );
      throw forbidden();
    }
    // Papel empresarial (P1.3.5.1): só depois da identidade e do tipo, sempre a
    // partir do principal recém-carregado (`iam.memberships.role`), nunca da sessão.
    // Falha fechada: TENANT_MEMBER sem lista de papéis na política é recusado.
    const principal = result.principal;
    if (principal.type === "TENANT_MEMBER" && !(policy.roles ?? []).includes(principal.role)) {
      request.log.info(
        {
          code: "ROLE_NOT_ALLOWED",
          role: principal.role,
          method: request.method,
          route: request.routeOptions.url,
          product: session.product,
        },
        "tenant role not allowed on route",
      );
      throw forbidden();
    }
    return principal;
  }

  async function resolveSessionPrincipal(
    request: FastifyRequest,
    reply: FastifyReply,
    product: AuthProduct,
  ): Promise<SessionPrincipal> {
    const profile = sessionCookieProfile(config, product);
    const cookie = readSessionCookie(request.headers.cookie, profile.name);

    if (cookie.status === "absent") throw unauthenticated();
    if (!sessions) throw new HttpError(503, "SERVICE_UNAVAILABLE", "Serviço temporariamente indisponível.");

    const fail = (reason: string, clearCookie: boolean) => {
      if (clearCookie) clearSessionCookie(reply, profile);
      request.log.info({ code: "SESSION_REJECTED", reason, product }, "session rejected");
      return unauthenticated();
    };
    if (cookie.status !== "present") throw fail(cookie.status, true);

    const result = await sessions.resolveSession(product, cookie.token);
    // Token rotacionado: NÃO apaga o cookie. Numa requisição paralela à rotação, o
    // navegador pode já guardar o token sucessor nesse mesmo nome; apagá-lo
    // desconectaria o usuário (o falso positivo que a P1.3.3B.2 remove).
    if (!result.ok) throw fail(result.reason, result.reason !== "rotated");
    return result.principal;
  }
}

/** Sessão válida da requisição (NÃO é identidade de negócio); lança 401 se a rota não resolveu sessão. */
export function requireSession(request: FastifyRequest): SessionPrincipal {
  const session = request.auth?.session;
  if (!session) throw unauthenticated();
  return session;
}

/**
 * Identidade de negócio validada no banco e aceita pela allowlist da rota;
 * lança 401 se a rota não a resolveu (rota sem `requirePrincipal`).
 */
export function requirePrincipal(request: FastifyRequest): AuthenticatedPrincipal {
  const principal = request.auth?.principal;
  if (!principal) throw unauthenticated();
  return principal;
}

/**
 * Direito N4 JÁ verificado nesta requisição (rota com `recentMfa: true`), para a reconferência na transação
 * da operação (`confirmRecentMfa`). Rota sem `recentMfa` → RouteAuthorizationConfigError (500); sem direito → 403.
 */
export function requireRecentMfa(request: FastifyRequest): RecentMfaGrant {
  if (!routeAuthPolicyOf(request)?.recentMfa) misconfigured(request, "requireRecentMfa", "a política da rota não declara recentMfa: true");
  const grant = request.auth?.recentMfa;
  if (!grant) throw mfaElevationRequired();
  return grant;
}

/** Principal restrito a um tipo (o TypeScript enxerga os campos daquele tipo). */
export type PrincipalOf<T extends AuthoritativePrincipalType> = Extract<AuthenticatedPrincipal, { type: T }>;

/**
 * Principal JÁ validado desta requisição, restrito ao tipo pedido. Não carrega,
 * não converte e não concede identidade: só lê `request.auth.principal`.
 * Sem principal → 401; principal de outro tipo → 403.
 */
export function requirePrincipalOf<T extends AuthoritativePrincipalType>(request: FastifyRequest, type: T): PrincipalOf<T> {
  const principal = requirePrincipal(request);
  if (principal.type !== type) {
    request.log.info(
      { code: "PRINCIPAL_NOT_ALLOWED", principalType: principal.type, expected: type, route: request.routeOptions.url },
      "principal type not accepted by handler",
    );
    throw forbidden();
  }
  return principal as PrincipalOf<T>;
}

// ---------------------------------------------------------------------------
// Helpers por papel (P1.3.5.2)
// ---------------------------------------------------------------------------

/**
 * Handler pede uma autorização que a política declarada da rota não contempla
 * (ex.: exige INSPECTOR numa rota só de SUPER_ADMIN; exige PLATFORM_ADMIN numa
 * rota empresarial). É erro de programação/configuração, não negativa de
 * acesso: responde 500 genérico (nunca 403) e registra ROUTE_AUTH_MISCONFIGURED.
 */
export class RouteAuthorizationConfigError extends Error {
  override name = "RouteAuthorizationConfigError";
}

function misconfigured(request: FastifyRequest, helper: string, detail: string): never {
  request.log.error(
    { code: "ROUTE_AUTH_MISCONFIGURED", helper, detail, method: request.method, route: request.routeOptions.url },
    "handler authorization does not match route policy",
  );
  throw new RouteAuthorizationConfigError(`${helper}: ${detail} (rota ${request.method} ${request.routeOptions.url}).`);
}

/** Principal empresarial validado. */
export type TenantMemberPrincipal = PrincipalOf<"TENANT_MEMBER">;
/** Principal empresarial com o papel estreitado para os papéis pedidos. */
export type TenantMemberWithRole<R extends TenantRole> = TenantMemberPrincipal & { readonly role: R };

/**
 * Exige TENANT_MEMBER com um dos papéis pedidos, a partir do principal JÁ
 * validado nesta requisição (`loadPrincipal` + allowlist da rota). Não
 * autentica de novo, não carrega outro principal e nunca lê papel de sessão,
 * query, body, header ou parâmetro.
 *
 * - Papéis pedidos fora da política da rota (ou rota sem `allow:
 *   ["TENANT_MEMBER"]`) → RouteAuthorizationConfigError (500). O helper só
 *   pode RESTRINGIR a política, nunca ampliá-la.
 * - Sem principal → 401; principal de outro tipo → 403; papel fora dos pedidos → 403.
 */
export function requireTenantRole<const R extends TenantRole>(
  request: FastifyRequest,
  ...roles: readonly [R, ...R[]]
): TenantMemberWithRole<R> {
  const helper = "requireTenantRole";
  // Defesa para chamadas sem tipagem (casts/JS): lista vazia ou papel inexistente.
  if (roles.length === 0 || roles.some((role) => !(TENANT_ROLES as readonly string[]).includes(role))) {
    misconfigured(request, helper, "papéis pedidos precisam ser SUPER_ADMIN e/ou INSPECTOR");
  }
  const policy = routeAuthPolicyOf(request);
  const allowedRoles = policy?.allow?.includes("TENANT_MEMBER") ? policy.roles : null;
  if (!allowedRoles) misconfigured(request, helper, 'a política da rota não declara allow: ["TENANT_MEMBER"] com roles');
  const outside = roles.filter((role) => !allowedRoles.includes(role));
  if (outside.length > 0) misconfigured(request, helper, `papéis pedidos fora da política da rota: ${outside.join(", ")}`);

  const member = requirePrincipalOf(request, "TENANT_MEMBER");
  if (!(roles as readonly TenantRole[]).includes(member.role)) {
    request.log.info(
      {
        code: "ROLE_NOT_ALLOWED",
        role: member.role,
        expected: roles,
        method: request.method,
        route: request.routeOptions.url,
        product: request.auth?.product ?? null,
      },
      "tenant role not accepted by handler",
    );
    throw forbidden();
  }
  return member as TenantMemberWithRole<R>;
}

/**
 * Exige PLATFORM_ADMIN (administração da plataforma). TENANT_MEMBER nunca
 * substitui, qualquer que seja o papel: SUPER_ADMIN administra só a própria
 * empresa. Não produz TenantScope. Rota cuja política não aceita
 * PLATFORM_ADMIN → RouteAuthorizationConfigError (500).
 */
export function requirePlatformAdmin(request: FastifyRequest): PrincipalOf<"PLATFORM_ADMIN"> {
  if (!routeAuthPolicyOf(request)?.allow?.includes("PLATFORM_ADMIN")) {
    misconfigured(request, "requirePlatformAdmin", 'a política da rota não declara allow: ["PLATFORM_ADMIN"]');
  }
  return requirePrincipalOf(request, "PLATFORM_ADMIN");
}

/** Entrega o cookie de uma sessão emitida/rotacionada (uso futuro: login, MFA). Só em rota do produto. */
export function issueSessionCookie(reply: FastifyReply, config: SessionConfig, issued: IssuedSession): void {
  assertSessionCookieRoute(reply, issued.principal.product);
  setSessionCookie(reply, sessionCookieProfile(config, issued.principal.product), issued.token);
}

/** Apaga o cookie de sessão de um produto (uso futuro: logout). Só em rota do produto. */
export function expireSessionCookie(reply: FastifyReply, config: SessionConfig, product: AuthProduct): void {
  assertSessionCookieRoute(reply, product);
  clearSessionCookie(reply, sessionCookieProfile(config, product));
}
