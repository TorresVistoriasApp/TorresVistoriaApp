import type { IncomingHttpHeaders } from "node:http";

/**
 * Proteção CSRF para cookies de sessão (topologia A1, mesma origem).
 *
 * Métodos: só GET, HEAD e OPTIONS são seguros. TODOS os demais (POST, PUT,
 * PATCH, DELETE e qualquer método extra aceito pelo Fastify, como QUERY,
 * TRACE, LOCK, COPY, PROPPATCH) são tratados como mutáveis.
 *
 * Para métodos mutáveis, TODAS as regras abaixo:
 * 1. `Sec-Fetch-Site`, se presente, precisa ser exatamente um dos valores da
 *    especificação (`same-origin`, `same-site`, `none`, `cross-site`), uma
 *    única vez; `cross-site` é recusado. Repetido, combinado ("a, b") ou
 *    desconhecido é recusado como ambíguo.
 * 2. Com `Origin` (uma única vez): correspondência exata com a allowlist do
 *    produto (inclusive `null` é recusado).
 * 3. Sem `Origin`: só `Sec-Fetch-Site: same-origin`.
 * 4. `X-Torres-Request: 1` obrigatório, uma única vez (formulários e
 *    requisições "simples" entre origens não conseguem enviá-lo sem preflight).
 * 5. `Content-Type: application/json` (parâmetros como charset são aceitos);
 *    `text/plain`, formulários e demais tipos são recusados.
 *
 * Cabeçalho repetido nunca é "resolvido" escolhendo um dos valores: o Node
 * junta repetições com ", " (ou entrega lista), e isso é recusado.
 * Roda no `onRequest`: antes de ler o corpo e antes de qualquer consulta ao banco.
 */

export const CSRF_HEADER = "x-torres-request";
export const CSRF_HEADER_VALUE = "1";
export const SAFE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD", "OPTIONS"]);
const FETCH_SITE_VALUES: ReadonlySet<string> = new Set(["same-origin", "same-site", "none", "cross-site"]);

export type CsrfRejection =
  | "cross_site"
  | "origin_not_allowed"
  | "missing_origin"
  | "missing_header"
  | "content_type"
  /** Cabeçalho de controle repetido, combinado ou com valor fora da especificação. */
  | "ambiguous_header";

export type CsrfDecision = { ok: true } | { ok: false; reason: CsrfRejection };

export interface CsrfInput {
  method: string;
  headers: IncomingHttpHeaders;
  allowedOrigins: readonly string[];
}

type HeaderRead = { status: "absent" } | { status: "ambiguous" } | { status: "present"; value: string };

/** Valor único: lista (repetição) ou vírgula (repetições juntadas pelo Node) é ambíguo. */
function readSingle(value: string | string[] | undefined): HeaderRead {
  if (value === undefined) return { status: "absent" };
  if (Array.isArray(value) || value.includes(",")) return { status: "ambiguous" };
  return { status: "present", value };
}

/** Seguro só GET, HEAD e OPTIONS; qualquer outro método é mutável (falha fechada). */
export function isMutatingMethod(method: string): boolean {
  return !SAFE_METHODS.has(method.toUpperCase());
}

export function evaluateCsrf(input: CsrfInput): CsrfDecision {
  if (!isMutatingMethod(input.method)) return { ok: true };
  const ambiguous: CsrfDecision = { ok: false, reason: "ambiguous_header" };

  const fetchSite = readSingle(input.headers["sec-fetch-site"]);
  if (fetchSite.status === "ambiguous") return ambiguous;
  if (fetchSite.status === "present") {
    if (!FETCH_SITE_VALUES.has(fetchSite.value)) return ambiguous;
    if (fetchSite.value === "cross-site") return { ok: false, reason: "cross_site" };
  }

  const origin = readSingle(input.headers.origin);
  if (origin.status === "ambiguous") return ambiguous;
  if (origin.status === "present") {
    if (!input.allowedOrigins.includes(origin.value)) return { ok: false, reason: "origin_not_allowed" };
  } else if (fetchSite.status !== "present" || fetchSite.value !== "same-origin") {
    return { ok: false, reason: "missing_origin" };
  }

  const marker = readSingle(input.headers[CSRF_HEADER]);
  if (marker.status === "ambiguous") return ambiguous;
  if (marker.status !== "present" || marker.value !== CSRF_HEADER_VALUE) return { ok: false, reason: "missing_header" };

  const contentType = readSingle(input.headers["content-type"]);
  if (contentType.status === "ambiguous") return ambiguous;
  const mediaType = contentType.status === "present" ? contentType.value.split(";", 1)[0]?.trim().toLowerCase() : undefined;
  if (mediaType !== "application/json") return { ok: false, reason: "content_type" };

  return { ok: true };
}
