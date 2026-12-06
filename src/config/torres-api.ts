/**
 * Configuração do cliente da API própria Torres (P1.4.2).
 *
 * NÃO confundir com `VITE_API_URL`, que aponta para o Supabase (legado ainda ativo).
 *
 * `VITE_TORRES_API_BASE_URL` (opcional):
 * - ausente ou vazia → mesma origem (topologia A1: o frontend chama `/api/v1/...`;
 *   em desenvolvimento o Vite repassa `/api` ao backend local);
 * - preenchida → somente a ORIGEM da API (`https://api.exemplo.com`), sem caminho,
 *   query, fragmento ou credenciais. Em build de produção, apenas `https`.
 *
 * O prefixo `/api/v1` é fixo e acrescentado pelo cliente; não faz parte da variável.
 * Valor inválido nunca é ignorado em silêncio: o cliente não é criado (falha fechada).
 */

export const TORRES_API_PREFIX = "/api/v1";

export class TorresApiConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TorresApiConfigError";
  }
}

/** Origem da API (sem barra final) ou `""` para a mesma origem do frontend. */
export function resolveTorresApiBaseUrl(raw: string | undefined, options: { prod: boolean }): string {
  const value = raw?.trim() ?? "";
  if (value === "") return "";

  let url: URL;
  try {
    url = new URL(value);
  } catch {
    // A mensagem nunca repete o valor recebido.
    throw new TorresApiConfigError("VITE_TORRES_API_BASE_URL inválida: informe só a origem (esquema://host[:porta]).");
  }
  const originOnly = (url.pathname === "/" || url.pathname === "") && !url.search && !url.hash && !url.username && !url.password;
  if (!originOnly || (url.protocol !== "https:" && url.protocol !== "http:")) {
    throw new TorresApiConfigError("VITE_TORRES_API_BASE_URL inválida: informe só a origem (esquema://host[:porta]).");
  }
  if (options.prod && url.protocol !== "https:") {
    throw new TorresApiConfigError("VITE_TORRES_API_BASE_URL deve usar https em produção.");
  }
  return url.origin;
}

export function getTorresApiBaseUrl(): string {
  return resolveTorresApiBaseUrl(import.meta.env.VITE_TORRES_API_BASE_URL, { prod: import.meta.env.PROD });
}
