/**
 * Seleção do provedor de autenticação do frontend (P1.4.3.4a).
 *
 * - `supabase`: PADRÃO. É a autenticação do produto atual.
 * - `torres`: modo experimental e ISOLADO da Torres API (regra B1). Só pode ser
 *   usado fora de build de produção, enquanto o corte não for autorizado.
 *
 * As duas autenticações nunca convivem: o modo escolhe UMA árvore de sessão.
 *
 * Regras (estritas, sem tolerância a variações):
 * - `VITE_AUTH_PROVIDER` ausente → `supabase`.
 * - Exatamente `torres` → `torres`, só com `prod: false`.
 * - Exatamente `torres` com `prod: true` → `AuthModeConfigError`.
 * - Qualquer outro valor (inclusive `Torres`, ` torres`, `torres `) → `supabase`.
 *
 * Este módulo não importa nada e não acessa APIs do navegador: a função de
 * resolução é pura e pode ser usada também pelo Node (configuração do build).
 */

export const AUTH_PROVIDERS = ["supabase", "torres"] as const;
export type AuthProvider = (typeof AUTH_PROVIDERS)[number];

/** Nome da variável de ambiente (Vite expõe só variáveis `VITE_*` ao frontend). */
export const AUTH_PROVIDER_ENV = "VITE_AUTH_PROVIDER";
export const DEFAULT_AUTH_PROVIDER: AuthProvider = "supabase";

export class AuthModeConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthModeConfigError";
  }
}

/**
 * Resolve o provedor de autenticação. Pura e determinística: o resultado
 * depende só dos argumentos.
 *
 * @param raw valor bruto de `VITE_AUTH_PROVIDER` (ou `undefined`).
 * @param options.prod `true` em build de produção (`import.meta.env.PROD`).
 */
export function resolveAuthProvider(raw: string | undefined, options: { prod: boolean }): AuthProvider {
  if (raw !== "torres") return DEFAULT_AUTH_PROVIDER;
  if (options.prod) {
    // A mensagem não repete nada além do nome da variável e do valor fixo recusado.
    throw new AuthModeConfigError(
      `${AUTH_PROVIDER_ENV}=torres não é permitido em build de produção: o modo Torres é experimental e isolado ` +
        "até a autorização formal do corte (regra B1). Remova a variável ou use supabase.",
    );
  }
  return "torres";
}

/** Provedor do build atual (lê `import.meta.env` só quando chamada, nunca no carregamento do módulo). */
export function getAuthProvider(): AuthProvider {
  return resolveAuthProvider(import.meta.env.VITE_AUTH_PROVIDER, { prod: import.meta.env.PROD });
}
