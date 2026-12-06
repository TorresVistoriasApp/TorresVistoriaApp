/**
 * Produtos com sessões independentes (cookies, origens e TTLs próprios).
 *
 * O produto de uma rota vem do prefixo `/api/v1/<produto>` do padrão
 * registrado (`config.auth.product`, se presente, precisa repetir o prefixo);
 * nunca do cabeçalho `Origin` nem de valor enviado pelo cliente.
 */

export const AUTH_PRODUCTS = ["vistoria", "consulta"] as const;
export type AuthProduct = (typeof AUTH_PRODUCTS)[number];

/** Mesmos valores do CHECK `sessions_principal_type_check`. */
export const PRINCIPAL_TYPES = ["PLATFORM_ADMIN", "TENANT_MEMBER", "CUSTOMER", "PENDING_INSPECTOR"] as const;
export type PrincipalType = (typeof PRINCIPAL_TYPES)[number];

/**
 * Tipos de principal aceitos em cada produto. Como `iam.sessions` não guarda o
 * produto, é isto que impede um token de Vistoria, colocado no cookie de
 * Consulta, de autenticar rotas de Consulta (e vice-versa).
 *
 * PREMISSA ATUAL DESTA ARQUITETURA (não é propriedade universal do tipo):
 * `PLATFORM_ADMIN` está associado ao produto Torres Vistoria. Consequência:
 * o administrador da plataforma autentica com o cookie, as origens e os
 * prazos do Vistoria e não tem sessão no Consulta. Se a administração passar a existir em outro
 * produto (ou em contexto próprio), esta associação deve ser revista
 * explicitamente aqui; nenhum outro ponto do código a duplica.
 */
export const PRODUCT_PRINCIPAL_TYPES: Readonly<Record<AuthProduct, readonly PrincipalType[]>> = Object.freeze({
  vistoria: Object.freeze(["PLATFORM_ADMIN", "TENANT_MEMBER", "PENDING_INSPECTOR"] as const),
  consulta: Object.freeze(["CUSTOMER"] as const),
});

export const PRODUCT_ROUTE_PREFIX: Readonly<Record<AuthProduct, string>> = Object.freeze({
  vistoria: "/api/v1/vistoria",
  consulta: "/api/v1/consulta",
});

export function isPrincipalAllowedForProduct(product: AuthProduct, principalType: string): boolean {
  return (PRODUCT_PRINCIPAL_TYPES[product] as readonly string[]).includes(principalType);
}

/** Produto pelo prefixo do caminho da rota (`/api/v1/vistoria` ou `/api/v1/vistoria/...`). */
export function productFromPath(path: string | undefined): AuthProduct | null {
  if (!path) return null;
  for (const product of AUTH_PRODUCTS) {
    const prefix = PRODUCT_ROUTE_PREFIX[product];
    if (path === prefix || path.startsWith(`${prefix}/`)) return product;
  }
  return null;
}
