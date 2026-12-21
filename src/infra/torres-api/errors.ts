import { AppError } from "@/core/errors/app-error";

/**
 * Erros do cliente da API própria Torres (P1.4.2).
 *
 * `kind` é o que a aplicação deve tratar; `code` é o código do backend
 * (`{ error: { code } }`) ou um código local quando não houve resposta válida.
 *
 * O erro NUNCA carrega o corpo da requisição (senha, e-mail), cookies,
 * cabeçalhos ou o corpo bruto da resposta: só status, código, mensagem
 * segura, `requestId`, caminho (sem query), `Retry-After` e os itens de validação
 * no formato do backend (campo e regra, nunca o valor).
 *
 * Falha de rede (`network`) significa "sem resposta do servidor": NUNCA
 * equivale a sessão encerrada nem a logout confirmado.
 */
export type TorresApiErrorKind =
  /** 400: requisição recusada pela validação do backend. */
  | "validation"
  /** 401: sem autenticação válida (inclui credenciais inválidas no login). */
  | "unauthorized"
  /** 403: recusado (CSRF, papel, tipo de usuário). */
  | "forbidden"
  /** 404: rota ou recurso inexistente/indisponível. */
  | "not_found"
  /** 429: limite de tentativas; ver `retryAfterSeconds`. */
  | "rate_limited"
  /** 503: serviço temporariamente indisponível; ver `retryAfterSeconds` se houver. */
  | "unavailable"
  /** 409 `SESSION_MISMATCH`, ou resposta que chegou depois de a sessão desta aba mudar. Nada foi aplicado aqui. */
  | "session_changed"
  /** 5xx exceto 503. */
  | "server"
  /** Outros status HTTP de erro. */
  | "http"
  /** Sem resposta: rede, DNS, CORS, redirecionamento recusado. */
  | "network"
  /** Cancelada pelo chamador (`AbortSignal`). */
  | "aborted"
  /** Resposta 2xx fora do contrato esperado. */
  | "invalid_response";

const DEFAULT_MESSAGES: Record<TorresApiErrorKind, string> = {
  validation: "Requisição inválida.",
  unauthorized: "Autenticação necessária.",
  forbidden: "Acesso negado.",
  not_found: "Recurso não encontrado.",
  rate_limited: "Muitas tentativas. Tente novamente em instantes.",
  unavailable: "Serviço temporariamente indisponível. Tente novamente em instantes.",
  session_changed: "A sessão mudou em outra aba. Nada foi alterado.",
  server: "Erro interno do servidor. Tente novamente em instantes.",
  http: "Não foi possível concluir a operação.",
  network: "Não foi possível comunicar com o servidor. Verifique sua conexão e tente novamente.",
  aborted: "Operação cancelada.",
  invalid_response: "Resposta inesperada do servidor.",
};

/** Um item de validação recusado pelo backend (`details` do 400). O backend nunca repete o valor. */
export interface TorresApiErrorDetail {
  /** Parte da requisição: `body`, `querystring`, `params`... */
  location: string;
  /** Ponteiro JSON: `/plate`; `/` para a requisição inteira (ex.: nome de campo desconhecido). */
  path: string;
  /** Regra violada (`type`, `maxLength`, `custom`...). */
  rule: string;
  /** Texto técnico, às vezes em inglês: a tela deve usar mensagem própria. */
  message: string;
}

export interface TorresApiErrorInit {
  kind: TorresApiErrorKind;
  /** Status HTTP; `null` quando não houve resposta. */
  status: number | null;
  /** Código do backend ou local (`NETWORK_ERROR`, `ABORTED`, `INVALID_RESPONSE`). */
  code: string;
  /** Mensagem segura (do envelope de erro do backend ou padrão local). */
  message?: string;
  requestId?: string | null;
  retryAfterSeconds?: number | null;
  details?: readonly TorresApiErrorDetail[];
  /** Caminho da API (sem query), para diagnóstico. */
  path: string;
}

export class TorresApiError extends AppError {
  readonly kind: TorresApiErrorKind;
  readonly status: number | null;
  override readonly code: string;
  readonly requestId: string | null;
  readonly retryAfterSeconds: number | null;
  readonly path: string;
  /** Itens recusados na validação; vazio nos demais erros. Fora de `toJSON`. */
  readonly details: readonly TorresApiErrorDetail[];

  constructor(init: TorresApiErrorInit) {
    super(init.message ?? DEFAULT_MESSAGES[init.kind], init.code);
    this.name = "TorresApiError";
    this.kind = init.kind;
    this.status = init.status;
    this.code = init.code;
    this.requestId = init.requestId ?? null;
    this.retryAfterSeconds = init.retryAfterSeconds ?? null;
    this.path = init.path;
    this.details = init.details ?? [];
  }

  /** Campos do corpo recusados pelo backend (`/plate` → `plate`), sem repetição. */
  get invalidFields(): readonly string[] {
    const fields = this.details.flatMap(({ location, path }) => (location === "body" && path.length > 1 ? [path.slice(1)] : []));
    return [...new Set(fields)];
  }

  /** Só metadados seguros (para logs/telemetria). */
  toJSON(): Record<string, unknown> {
    return {
      name: this.name,
      kind: this.kind,
      status: this.status,
      code: this.code,
      requestId: this.requestId,
      retryAfterSeconds: this.retryAfterSeconds,
      path: this.path,
    };
  }
}

export function isTorresApiError(error: unknown): error is TorresApiError {
  return error instanceof TorresApiError;
}

/** A operação exige segundo fator recente nesta sessão. Ela não foi executada. */
export const isMfaElevationRequired = (error: unknown): boolean =>
  isTorresApiError(error) && error.kind === "forbidden" && error.code === "MFA_ELEVATION_REQUIRED";

/** Tipo do erro a partir do status HTTP. */
export function kindForStatus(status: number): TorresApiErrorKind {
  switch (status) {
    case 400:
      return "validation";
    case 401:
      return "unauthorized";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 429:
      return "rate_limited";
    case 503:
      return "unavailable";
    default:
      return status >= 500 ? "server" : "http";
  }
}

export function defaultMessageFor(kind: TorresApiErrorKind): string {
  return DEFAULT_MESSAGES[kind];
}
