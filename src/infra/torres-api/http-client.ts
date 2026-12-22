import { getTorresApiBaseUrl, TORRES_API_PREFIX } from "@/config/torres-api";
import { parseRetryAfterSeconds } from "@/core/errors/app-error";
import { defaultMessageFor, kindForStatus, TorresApiError, type TorresApiErrorDetail } from "@/infra/torres-api/errors";
import {
  currentTorresSession,
  EXPECTED_SESSION_HEADER,
  notifyTorresSessionMismatch,
  SESSION_MISMATCH_CODE,
  type TorresRequestSession,
} from "@/infra/torres-api/session-binding";

/**
 * Cliente HTTP central da API própria Torres (P1.4.2).
 *
 * Sessão: cookie `HttpOnly` emitido pelo backend. O frontend nunca lê, grava
 * nem guarda token (nada em localStorage/sessionStorage); só envia o cookie
 * com `credentials: "include"`.
 *
 * CSRF (confirmado em server/src/modules/auth/http/csrf-guard.ts): em todo
 * método que não seja GET/HEAD/OPTIONS o backend exige, ao mesmo tempo:
 * - `X-Torres-Request: 1` (enviado aqui);
 * - `Content-Type: application/json` (enviado aqui; por isso toda escrita tem
 *   corpo JSON — sem corpo informado, `{}`);
 * - `Origin` na allowlist do produto, ou `Sec-Fetch-Site: same-origin` sem
 *   `Origin`. Ambos são definidos pelo NAVEGADOR; o cliente nunca os define.
 *
 * Outra aba pode ter trocado a sessão do cookie: cada requisição declara a sessão que
 * esta aba mostra, e o servidor recusa se não for a do cookie (session-binding.ts).
 *
 * Erros: sempre `TorresApiError` (ver errors.ts). Falha de rede vira
 * `kind: "network"` e nunca é tratada como sucesso. O cliente não registra
 * logs: nada de corpo, cookie ou cabeçalho sai daqui.
 */

export type TorresApiMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const SAFE_METHODS: ReadonlySet<TorresApiMethod> = new Set(["GET"]);
export const CSRF_HEADER = "X-Torres-Request";
export const CSRF_HEADER_VALUE = "1";

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

/** Valida o corpo de uma resposta 2xx (ex.: `schema.parse`). Deve lançar se fora do contrato. */
export type ResponseParser<T> = (body: unknown) => T;

export interface TorresApiRequestOptions<T> {
  /** Corpo JSON das escritas. Sem corpo: `{}` (exigência do CSRF do backend). */
  body?: unknown;
  /** Validação da resposta 2xx com corpo. Obrigatória quando a resposta tem corpo. */
  parse?: ResponseParser<T>;
  signal?: AbortSignal;
  /**
   * Vínculo com a sessão desta aba:
   * - `required` (padrão; dados de negócio): sem sessão aberta nem sai; a resposta
   *   que chegar depois de a sessão mudar é descartada;
   * - `declared` (ações sobre a própria sessão): declara a sessão se conhecida;
   * - `none`: só para descobrir ou criar a sessão.
   */
  session?: "required" | "declared" | "none";
  /**
   * Parâmetros de consulta (P1.4.4.2), codificados por `URLSearchParams`.
   * Nomes simples (`limit`, `sort`...); `undefined` é omitido. Nunca empresa:
   * um nome que identifique tenant é recusado (a empresa vem só da sessão).
   */
  query?: Readonly<Record<string, string | number | undefined>>;
  /**
   * Progresso do ENVIO do corpo (0 a 1), para escritas grandes (fotos, P1.6.7). Com o transporte de envio do
   * navegador (XMLHttpRequest), o progresso é real; sem ele (testes em Node), chega 1 ao fim.
   */
  onUploadProgress?: (fraction: number) => void;
}

/** Tipos de imagem que `requestImage` aceita na resposta. */
export const TORRES_IMAGE_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;
/** Tipo do relatório em PDF (P1.6.9). */
export const TORRES_PDF_TYPES = ["application/pdf"] as const;

export interface TorresApiClient {
  readonly baseUrl: string;
  /** URL completa de um caminho relativo a `/api/v1` (ex.: `/vistoria/session`). */
  url(path: string): string;
  /** Resposta 204 → `undefined`. */
  request<T = undefined>(method: TorresApiMethod, path: string, options?: TorresApiRequestOptions<T>): Promise<T>;
  /**
   * GET de uma imagem (P1.6.7): mesmas regras de sessão, erro e cache do `request`; a resposta 2xx precisa ser
   * JPEG, PNG ou WebP, senão `invalid_response`.
   */
  requestImage(path: string, options?: Pick<TorresApiRequestOptions<never>, "signal">): Promise<Blob>;
  /**
   * GET de um arquivo (P1.6.9): as mesmas regras do `requestImage`, com os tipos aceitos informados (ex.:
   * `TORRES_PDF_TYPES`). Resposta 2xx de outro tipo, vazia ou fora de 200 → `invalid_response`.
   */
  requestFile(path: string, types: readonly string[], options?: Pick<TorresApiRequestOptions<never>, "signal">): Promise<Blob>;
}

/**
 * Transporte de envio com progresso. Recebe o mesmo destino e a mesma requisição que iriam para o `fetch` e
 * devolve uma `Response` equivalente. Padrão no navegador: XMLHttpRequest (`createXhrUpload`).
 */
export type UploadTransport = (target: string, init: RequestInit, onProgress: (fraction: number) => void) => Promise<Response>;

export interface TorresApiClientOptions {
  /** Origem da API ou `""` (mesma origem). Padrão: `VITE_TORRES_API_BASE_URL`. */
  baseUrl?: string;
  /** Padrão: `globalThis.fetch` (resolvido a cada chamada). */
  fetch?: FetchLike;
  /** Sessão desta aba. Padrão: a aberta em `session-storage.ts`. */
  session?: () => TorresRequestSession | null;
  /** Envio com progresso. Padrão: XMLHttpRequest, se existir; `null` desliga (envio pelo `fetch`). */
  upload?: UploadTransport | null;
}

type XhrConstructor = new () => XMLHttpRequest;

/**
 * Envio por XMLHttpRequest, o único caminho do navegador com progresso de ENVIO. Equivalências com o `fetch` do
 * cliente: cookie (`withCredentials`), mesmos cabeçalhos, cancelamento pelo `signal` (AbortError) e
 * redirecionamento recusado (destino final diferente → erro de rede). Nada é registrado.
 */
export function createXhrUpload(Xhr: XhrConstructor): UploadTransport {
  return (target, init, onProgress) =>
    new Promise<Response>((resolve, reject) => {
      const signal = init.signal ?? undefined;
      if (signal?.aborted) return reject(new DOMException("Envio cancelado.", "AbortError"));
      const xhr = new Xhr();
      xhr.open(init.method ?? "POST", target, true);
      xhr.withCredentials = init.credentials === "include";
      xhr.responseType = "blob";
      for (const [name, value] of Object.entries((init.headers ?? {}) as Record<string, string>)) xhr.setRequestHeader(name, value);
      const abort = () => xhr.abort();
      signal?.addEventListener("abort", abort, { once: true });
      const done = () => signal?.removeEventListener("abort", abort);
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable && event.total > 0) onProgress(Math.min(1, event.loaded / event.total));
      };
      xhr.onload = () => {
        done();
        const expected = new URL(target, globalThis.location?.href ?? "http://localhost/").href;
        if (xhr.responseURL && xhr.responseURL !== expected) return reject(new TypeError("Redirecionamento recusado."));
        onProgress(1);
        const headers = new Headers();
        for (const line of xhr.getAllResponseHeaders().trim().split(/[\r\n]+/)) {
          const at = line.indexOf(":");
          if (at > 0) headers.append(line.slice(0, at).trim(), line.slice(at + 1).trim());
        }
        const empty = xhr.status === 204 || xhr.status === 205 || xhr.status === 304;
        resolve(new Response(empty ? null : (xhr.response as Blob | null), { status: xhr.status, headers }));
      };
      xhr.onerror = () => {
        done();
        reject(new TypeError("Falha de rede."));
      };
      xhr.onabort = () => {
        done();
        reject(new DOMException("Envio cancelado.", "AbortError"));
      };
      xhr.send((init.body ?? null) as XMLHttpRequestBodyInit | null);
    });
}

/** Caminho relativo a `/api/v1`: começa com `/`, sem esquema, query, fragmento, `..` ou `//`. */
function assertApiPath(path: string): void {
  if (!/^\/[A-Za-z0-9._~\-/]*$/.test(path) || path.includes("//") || path.split("/").includes("..")) {
    throw new TypeError("Caminho da API inválido: use um caminho relativo a /api/v1, sem query.");
  }
}

/** Query string a partir de `query`; nomes simples, valores texto ou número finito, nada de tenant. */
function queryString(query: TorresApiRequestOptions<unknown>["query"]): string {
  if (!query) return "";
  const params = new URLSearchParams();
  for (const [name, value] of Object.entries(query)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(name)) throw new TypeError("Parâmetro de consulta inválido.");
    // Mesmo critério do backend (tenantId, tenant_id, activeTenantId...): a empresa nunca é entrada do cliente.
    if (name.toLowerCase().replace(/[^a-z0-9]/g, "").endsWith("tenantid")) throw new TypeError("A empresa nunca é parâmetro de consulta.");
    if (value === undefined) continue;
    if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("Parâmetro de consulta inválido.");
    params.append(name, String(value));
  }
  const text = params.toString();
  return text ? `?${text}` : "";
}

interface ErrorEnvelope {
  code: string;
  message: string;
  requestId: string | null;
  retryAfterSeconds: number | null;
  details: TorresApiErrorDetail[];
}

/** Só itens no formato de validação do backend; qualquer outro conteúdo de `details` é descartado. */
function readErrorDetails(details: unknown): TorresApiErrorDetail[] {
  if (!Array.isArray(details)) return [];
  return details.slice(0, 50).flatMap((item: unknown) => {
    if (!item || typeof item !== "object") return [];
    const { location, path, rule, message } = item as Record<string, unknown>;
    const texts = [location, path, rule, message];
    if (!texts.every((text): text is string => typeof text === "string" && text.length <= 200)) return [];
    return /^\/[\w./-]*$/.test(path as string) ? [{ location, path, rule, message } as TorresApiErrorDetail] : [];
  });
}

/** Envelope `{ error: { code, message, requestId, details? } }` do backend, se for exatamente isso. */
function readErrorEnvelope(body: unknown): ErrorEnvelope | null {
  if (!body || typeof body !== "object") return null;
  const error = (body as { error?: unknown }).error;
  if (!error || typeof error !== "object") return null;
  const { code, message, requestId, details } = error as Record<string, unknown>;
  if (typeof code !== "string" || typeof message !== "string") return null;
  if (code.length === 0 || code.length > 100 || message.length === 0 || message.length > 500) return null;
  const retry = (details as { retryAfterSeconds?: unknown } | null | undefined)?.retryAfterSeconds;
  return {
    code,
    message,
    requestId: typeof requestId === "string" && requestId.length <= 200 ? requestId : null,
    retryAfterSeconds: typeof retry === "number" && Number.isFinite(retry) && retry > 0 ? Math.ceil(retry) : null,
    details: readErrorDetails(details),
  };
}

function isJson(response: Response): boolean {
  return /^application\/(?:[\w.+-]+\+)?json\b/i.test(response.headers.get("content-type") ?? "");
}

async function readJson(response: Response): Promise<{ ok: true; value: unknown } | { ok: false }> {
  if (!isJson(response)) return { ok: false };
  try {
    return { ok: true, value: await response.json() };
  } catch {
    return { ok: false };
  }
}

function isAbort(error: unknown, signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted) || (error instanceof DOMException && error.name === "AbortError");
}

export function createTorresApiClient(options: TorresApiClientOptions = {}): TorresApiClient {
  const baseUrl = options.baseUrl ?? getTorresApiBaseUrl();
  const doFetch: FetchLike = options.fetch ?? ((input, init) => globalThis.fetch(input, init));

  const currentSession = options.session ?? currentTorresSession;
  const upload: UploadTransport | null =
    options.upload !== undefined ? options.upload : typeof XMLHttpRequest === "function" ? createXhrUpload(XMLHttpRequest) : null;

  const url = (path: string) => {
    assertApiPath(path);
    return `${baseUrl}${TORRES_API_PREFIX}${path}`;
  };

  /** Envia, trata erro HTTP e devolve a resposta 2xx e a conferência de vínculo da sessão. */
  async function send<T>(method: TorresApiMethod, path: string, requestOptions: TorresApiRequestOptions<T>, accept: string) {
    const target = `${url(path)}${queryString(requestOptions.query)}`;
    const isWrite = !SAFE_METHODS.has(method);
    if (!isWrite && requestOptions.body !== undefined) throw new TypeError("GET não tem corpo.");
    if (!isWrite && requestOptions.onUploadProgress) throw new TypeError("GET não envia corpo.");

    const headers: Record<string, string> = { Accept: accept };
    let body: string | undefined;
    if (isWrite) {
      headers["Content-Type"] = "application/json";
      headers[CSRF_HEADER] = CSRF_HEADER_VALUE;
      body = JSON.stringify(requestOptions.body ?? {});
    }

    const binding = requestOptions.session ?? "required";
    const session = binding === "none" ? null : currentSession();
    const sessionChanged = (status: number | null) =>
      new TorresApiError({ kind: "session_changed", status, code: SESSION_MISMATCH_CODE, path });
    if (binding === "required" && !session?.isCurrent()) throw sessionChanged(null);
    if (session) headers[EXPECTED_SESSION_HEADER] = session.id;
    /** Resposta atrasada: nem dado nem erro da sessão anterior chega a quem mostra a nova. */
    const assertStillBound = (status: number | null) => {
      if (binding === "required" && !session?.isCurrent()) throw sessionChanged(status);
    };

    let response: Response;
    const init: RequestInit = {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      // Cookie de sessão em toda chamada (mesma origem ou origem configurada com CORS + credenciais).
      credentials: "include",
      // Respostas de autenticação nunca vêm de cache (o backend também envia no-store).
      cache: "no-store",
      // Redirecionamento não faz parte do contrato: recusado (vira erro de rede, nunca sucesso).
      redirect: "error",
      ...(requestOptions.signal ? { signal: requestOptions.signal } : {}),
    };
    const progress = requestOptions.onUploadProgress;
    try {
      if (progress && upload) {
        response = await upload(target, init, progress);
      } else {
        response = await doFetch(target, init);
        progress?.(1);
      }
    } catch (error) {
      if (isAbort(error, requestOptions.signal)) {
        throw new TorresApiError({ kind: "aborted", status: null, code: "ABORTED", path });
      }
      assertStillBound(null);
      // Sem resposta: nada se conclui sobre a sessão (não é logout nem 401).
      throw new TorresApiError({ kind: "network", status: null, code: "NETWORK_ERROR", path });
    }

    const headerRequestId = response.headers.get("x-request-id");

    if (!response.ok) {
      const parsed = await readJson(response);
      const envelope = parsed.ok ? readErrorEnvelope(parsed.value) : null;
      assertStillBound(response.status);
      const mismatch = response.status === 409 && envelope?.code === SESSION_MISMATCH_CODE;
      if (mismatch) notifyTorresSessionMismatch();
      const kind = mismatch ? "session_changed" : kindForStatus(response.status);
      throw new TorresApiError({
        kind,
        status: response.status,
        code: envelope?.code ?? `HTTP_${response.status}`,
        message: envelope?.message ?? defaultMessageFor(kind),
        requestId: envelope?.requestId ?? headerRequestId,
        retryAfterSeconds: parseRetryAfterSeconds(response.headers.get("retry-after")) ?? envelope?.retryAfterSeconds ?? null,
        details: envelope?.details ?? [],
        path,
      });
    }

    const invalid = () =>
      new TorresApiError({ kind: "invalid_response", status: response.status, code: "INVALID_RESPONSE", requestId: headerRequestId, path });
    return { response, invalid, assertStillBound };
  }

  async function request<T>(method: TorresApiMethod, path: string, requestOptions: TorresApiRequestOptions<T> = {}): Promise<T> {
    const { response, invalid, assertStillBound } = await send(method, path, requestOptions, "application/json");
    if (response.status === 204) {
      assertStillBound(response.status);
      if (requestOptions.parse) throw invalid();
      return undefined as T;
    }
    if (!requestOptions.parse) throw invalid();
    const parsed = await readJson(response);
    assertStillBound(response.status);
    if (!parsed.ok) throw invalid();
    try {
      return requestOptions.parse(parsed.value);
    } catch {
      throw invalid();
    }
  }

  async function requestFile(path: string, types: readonly string[], requestOptions: Pick<TorresApiRequestOptions<never>, "signal"> = {}): Promise<Blob> {
    if (types.length === 0) throw new TypeError("Informe os tipos aceitos.");
    const { response, invalid, assertStillBound } = await send("GET", path, requestOptions, types.join(", "));
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (response.status !== 200 || !types.includes(type)) {
      await response.body?.cancel().catch(() => undefined);
      assertStillBound(response.status);
      throw invalid();
    }
    let bytes: ArrayBuffer;
    try {
      bytes = await response.arrayBuffer();
    } catch (error) {
      if (isAbort(error, requestOptions.signal)) throw new TorresApiError({ kind: "aborted", status: null, code: "ABORTED", path });
      assertStillBound(null);
      throw new TorresApiError({ kind: "network", status: null, code: "NETWORK_ERROR", path });
    }
    assertStillBound(response.status);
    if (bytes.byteLength === 0) throw invalid();
    return new Blob([bytes], { type });
  }

  const requestImage = (path: string, requestOptions: Pick<TorresApiRequestOptions<never>, "signal"> = {}) => requestFile(path, TORRES_IMAGE_TYPES, requestOptions);

  return { baseUrl, url, request, requestImage, requestFile };
}
