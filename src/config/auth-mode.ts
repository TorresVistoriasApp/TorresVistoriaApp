/**
 * Seleção do provedor de autenticação do frontend (P1.4.3.4a).
 *
 * - `supabase`: PADRÃO. É a autenticação do produto atual.
 * - `torres`: Torres API, ISOLADO do Supabase (regra B1). No servidor de desenvolvimento
 *   ou no build de produção próprio (`npm run build:torres`, Bloco 4A). O build padrão o recusa.
 *
 * As duas autenticações nunca convivem: o modo escolhe UMA árvore de sessão.
 *
 * Regras (estritas, sem tolerância a variações):
 * - `VITE_AUTH_PROVIDER` ausente → `supabase`.
 * - Exatamente `torres` → `torres`, só com `prod: false`.
 * - Exatamente `torres` com `prod: true` → `AuthModeConfigError`, salvo no build Torres explícito.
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
 * @param options.torresBuild `true` só no build de produção Torres explícito.
 */
export function resolveAuthProvider(raw: string | undefined, options: { prod: boolean; torresBuild?: boolean }): AuthProvider {
  if (raw !== "torres") return DEFAULT_AUTH_PROVIDER;
  if (options.prod && options.torresBuild !== true) {
    // A mensagem não repete nada além do nome da variável e do valor fixo recusado.
    throw new AuthModeConfigError(
      `${AUTH_PROVIDER_ENV}=torres não é permitido em build de produção padrão (regra B1). ` +
        "Remova a variável, use supabase ou gere o build próprio com npm run build:torres.",
    );
  }
  return "torres";
}

declare const __TORRES_PRODUCTION_BUILD__: boolean | undefined;

/** Este bundle é o do build Torres? Trocado por `true`/`false` no build (vite.config.ts); ausente nos testes. */
const TORRES_BUILD = typeof __TORRES_PRODUCTION_BUILD__ !== "undefined" && __TORRES_PRODUCTION_BUILD__ === true;

/** Provedor do build atual (lê `import.meta.env` só quando chamada, nunca no carregamento do módulo). */
export function getAuthProvider(): AuthProvider {
  return resolveAuthProvider(import.meta.env.VITE_AUTH_PROVIDER, { prod: import.meta.env.PROD, torresBuild: TORRES_BUILD });
}
