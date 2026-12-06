import type { FastifyRequest } from "fastify";
import { requireTenantRole } from "./auth-plugin.ts";
import { TENANT_ROLES, type TenantRole } from "./principal/load-principal.ts";
import { routeAuthPolicyOf } from "./route-auth-policy.ts";

/**
 * Contexto empresarial autorizado (P1.3.5.2).
 *
 * Única forma prevista de levar a empresa a serviços e repositórios: o
 * `tenantId` vem SEMPRE do principal TENANT_MEMBER validado na requisição
 * (`loadPrincipal` + allowlist + papéis da rota), nunca de body, query,
 * header, parâmetro ou argumento.
 *
 * Proteções:
 * - tipo nominal: a marca usa um `unique symbol` não exportado, então um objeto
 *   literal não é aceito como TenantScope pelo TypeScript;
 * - não há construtor exportado: só `tenantScopeOf(request)` cria escopos;
 * - em tempo de execução, os escopos emitidos ficam num WeakSet privado:
 *   `isTenantScope`/`assertTenantScope` recusam cópias, spreads e casts;
 * - o objeto é uma cópia congelada (alterações lançam TypeError em strict mode
 *   e nunca mudam o escopo).
 */

declare const TENANT_SCOPE_BRAND: unique symbol;

export interface TenantScope {
  readonly tenantId: string;
  readonly accountId: string;
  readonly membershipId: string;
  readonly role: TenantRole;
  /** Marca nominal (só de tipo; não existe em tempo de execução). */
  readonly [TENANT_SCOPE_BRAND]: true;
}

const issuedScopes = new WeakSet<object>();

/**
 * Escopo empresarial da requisição, derivado do principal TENANT_MEMBER já
 * validado. Respeita a política da rota: exige que ela declare
 * `allow: ["TENANT_MEMBER"]` com `roles` (senão RouteAuthorizationConfigError,
 * 500) e passa pela mesma verificação de papel de `requireTenantRole` — não é
 * um caminho alternativo à autorização por papel. Sem principal → 401;
 * PLATFORM_ADMIN nunca recebe escopo.
 */
export function tenantScopeOf(request: FastifyRequest): TenantScope {
  // Papéis da própria rota; sem política empresarial, requireTenantRole recusa
  // como erro de configuração (a lista completa nunca amplia a política).
  const roles = routeAuthPolicyOf(request)?.roles ?? TENANT_ROLES;
  const member = requireTenantRole(request, ...(roles as readonly [TenantRole, ...TenantRole[]]));
  const scope = Object.freeze({
    tenantId: member.tenantId,
    accountId: member.accountId,
    membershipId: member.membershipId,
    role: member.role,
  }) as TenantScope;
  issuedScopes.add(scope);
  return scope;
}

/** `true` só para escopos emitidos por `tenantScopeOf` (cópias e objetos forjados não contam). */
export function isTenantScope(value: unknown): value is TenantScope {
  return typeof value === "object" && value !== null && issuedScopes.has(value);
}

/** Para repositórios/serviços: recusa qualquer escopo que não tenha sido emitido por `tenantScopeOf`. */
export function assertTenantScope(value: unknown): asserts value is TenantScope {
  if (!isTenantScope(value)) throw new TypeError("TenantScope inválido: use tenantScopeOf(request).");
}
