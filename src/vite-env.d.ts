/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  readonly VITE_API_URL?: string;
  readonly VITE_API_ANON_KEY?: string;
  /** @deprecated Use VITE_API_URL */
  readonly VITE_SUPABASE_URL?: string;
  /** @deprecated Use VITE_API_ANON_KEY */
  readonly VITE_SUPABASE_ANON_KEY?: string;
  /**
   * Origem da API própria Torres (P1.4.2). Ausente = mesma origem (`/api/v1`).
   * Diferente de VITE_API_URL (Supabase).
   */
  readonly VITE_TORRES_API_BASE_URL?: string;
  /**
   * Provedor de autenticação (P1.4.3.4a): ausente ou qualquer valor ≠ "torres"
   * = "supabase" (padrão). "torres" só no desenvolvimento ou em npm run build:torres.
   */
  readonly VITE_AUTH_PROVIDER?: string;
  readonly VITE_APP_NAME?: string;
  readonly VITE_APP_URL?: string;
  readonly VITE_DEMO_MODE?: string;
  readonly VITE_TURNSTILE_SITE_KEY?: string;
  /** true = recusar submit sem widget/token (produção). Sem site key também recusa. */
  readonly VITE_TURNSTILE_REQUIRED?: string;
  /** Feature flags: VITE_FF_TORRES_CONSULTA, VITE_FF_PAYMENTS, etc. */
  readonly VITE_FF_TORRES_CONSULTA?: string;
  readonly VITE_FF_TORRES_CONSULTA_OFFICIAL_API?: string;
  readonly VITE_FF_TORRES_VISTORIA?: string;
  readonly VITE_FF_PAYMENTS?: string;
  readonly VITE_FF_CASHBACK?: string;
  readonly VITE_FF_COUPONS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
