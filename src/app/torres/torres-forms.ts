import {
  TorresAuthBusyError,
  TorresAuthNotAuthenticatedError,
  TorresAuthSessionNotConfirmedError,
  torresErrorKind,
  type TorresAuthErrorKind,
  type TorresAuthState,
  type TorresLoginInput,
  type TorresRequestOptions,
} from "@/core/auth/torres";
import { getRoleLabel } from "@/core/rbac/roles";
import type { TorresSelectableTenant } from "@/infra/torres-api";

/**
 * Lógica das telas mínimas do modo Torres (P1.4.3.4c.5), sem React.
 *
 * - Mensagens para o usuário a partir do `kind` real dos erros (cliente HTTP e
 *   controlador). Nenhuma mensagem técnica, código interno ou texto de exceção
 *   vai para a interface; nada é registrado em log.
 * - Credenciais só atravessam `submitLogin` até `login()` do provider: nada é
 *   guardado aqui.
 */

/** Limites do contrato de login (backend: e-mail 3..320, senha com pelo menos 1 caractere). */
export const LOGIN_EMAIL_MIN = 3;
export const LOGIN_EMAIL_MAX = 320;

export interface LoginFormValues {
  email: string;
  password: string;
}

export interface LoginFieldErrors {
  email?: string;
  password?: string;
}

/** Validação local mínima (o backend continua validando). Senha nunca é aparada. */
export function validateLoginForm(values: LoginFormValues): LoginFieldErrors {
  const errors: LoginFieldErrors = {};
  const email = values.email.trim();
  if (email === "") errors.email = "Informe o e-mail.";
  else if (email.length < LOGIN_EMAIL_MIN || email.length > LOGIN_EMAIL_MAX || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    errors.email = "Informe um e-mail válido.";
  }
  if (values.password === "") errors.password = "Informe a senha.";
  return errors;
}

/** Exatamente os dois campos do contrato; só o e-mail é aparado. */
export function toLoginInput(values: LoginFormValues): TorresLoginInput {
  return { email: values.email.trim(), password: values.password };
}

function retryAfterSeconds(error: unknown): number | null {
  if (error === null || typeof error !== "object" || !("retryAfterSeconds" in error)) return null;
  const value = (error as { retryAfterSeconds: unknown }).retryAfterSeconds;
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.ceil(value) : null;
}

const UNEXPECTED = "Ocorreu um erro inesperado. Tente novamente.";
const NETWORK = "Não foi possível comunicar com o servidor. Verifique sua conexão e tente novamente.";
const UNAVAILABLE = "Serviço temporariamente indisponível. Tente novamente em instantes.";
const BUSY = "Já existe uma operação em andamento. Aguarde.";

function rateLimited(error: unknown): string {
  const seconds = retryAfterSeconds(error);
  return seconds ? `Muitas tentativas. Aguarde ${seconds} segundos e tente novamente.` : "Muitas tentativas. Aguarde um pouco e tente novamente.";
}

/** Erro de `login()`; `null` = cancelado (nada a mostrar). */
export function describeLoginError(error: unknown): string | null {
  if (error instanceof TorresAuthBusyError) return BUSY;
  if (error instanceof TorresAuthSessionNotConfirmedError) {
    return "O login foi aceito, mas a sessão não pôde ser confirmada. Verifique se o navegador aceita cookies deste site e tente novamente.";
  }
  switch (torresErrorKind(error)) {
    case "aborted":
      return null;
    case "unauthorized":
      return "E-mail ou senha inválidos.";
    case "validation":
      return "Verifique o e-mail e a senha informados.";
    case "rate_limited":
      return rateLimited(error);
    case "unavailable":
      return UNAVAILABLE;
    case "network":
      return NETWORK;
    case "forbidden":
      return "A requisição foi recusada por segurança. Recarregue a página e tente novamente.";
    default:
      return UNEXPECTED;
  }
}

/** Erro de `listTenants()`. */
export function describeTenantsError(error: unknown): string {
  switch (torresErrorKind(error)) {
    case "unauthorized":
      return "Sua sessão não é mais válida.";
    case "network":
      return NETWORK;
    case "unavailable":
      return UNAVAILABLE;
    case "rate_limited":
      return rateLimited(error);
    default:
      return "Não foi possível carregar as empresas. Tente novamente.";
  }
}

/** Ação do botão de nova tentativa da lista: sessão inválida → o controlador decide (levará ao login). */
export function tenantsRetryAction(error: unknown): "refetch" | "revalidate" {
  return torresErrorKind(error) === "unauthorized" ? "revalidate" : "refetch";
}

/** Erro de `switchTenant()`. Em resultado desconhecido o controlador já consulta a sessão. */
export function describeSwitchError(error: unknown): string | null {
  if (error instanceof TorresAuthBusyError) return BUSY;
  if (error instanceof TorresAuthNotAuthenticatedError) return "Sua sessão não é mais válida.";
  switch (torresErrorKind(error)) {
    case "aborted":
      return null;
    case "not_found":
      return "Esta empresa não está mais disponível para seleção.";
    case "forbidden":
      return "Acesso a esta empresa negado.";
    case "unauthorized":
      return "Sua sessão não é mais válida.";
    case "rate_limited":
      return rateLimited(error);
    case "unavailable":
      return UNAVAILABLE;
    case "network":
      return "Não foi possível confirmar a troca de empresa. A sessão está sendo verificada.";
    default:
      return UNEXPECTED;
  }
}

/** Erro de `logout()`: a sessão continua ativa (o controlador só limpa com a confirmação do servidor). */
export function describeLogoutError(error: unknown): string | null {
  if (error instanceof TorresAuthBusyError) return BUSY;
  switch (torresErrorKind(error)) {
    case "aborted":
      return null;
    case "network":
      return "Não foi possível sair: sem comunicação com o servidor. Sua sessão continua ativa.";
    default:
      return "Não foi possível sair. Sua sessão continua ativa; tente novamente.";
  }
}

/** Erros do estado do controlador (tela de erro, aviso `stale`, último erro no login). */
export function describeAuthStateError(kind: TorresAuthErrorKind | "inconsistent_session"): string {
  switch (kind) {
    case "network":
      return NETWORK;
    case "unavailable":
      return UNAVAILABLE;
    case "rate_limited":
      return "Muitas verificações seguidas. Aguarde um pouco e tente novamente.";
    case "session_not_confirmed":
      return "A sessão não pôde ser confirmada. Verifique se o navegador aceita cookies deste site e tente novamente.";
    case "inconsistent_session":
      return "A sessão recebida está em um formato não suportado. Nenhum dado protegido é exibido.";
    case "cleanup_failed":
      return "A limpeza dos dados da sessão anterior falhou.";
    default:
      return "Não foi possível verificar a sessão. Tente novamente.";
  }
}

/** Nome da empresa; o identificador só quando o backend não informa nome. */
export function tenantLabel(tenant: Pick<TorresSelectableTenant, "tenantId" | "displayName">): string {
  return tenant.displayName ?? `Empresa sem nome (${tenant.tenantId})`;
}

/** Rótulo do papel na empresa (`UserRole`), com os rótulos já existentes do RBAC. */
export function torresRoleLabel(role: string | null): string {
  return role === null ? "Sem papel" : getRoleLabel(role);
}

/** Lista de empresas no React Query do modo Torres (limpo pelas fronteiras). Sem cache entre montagens. */
export const TORRES_TENANTS_QUERY_KEY = ["torres", "session", "tenants"] as const;

export function tenantsQueryOptions(listTenants: (options?: TorresRequestOptions) => Promise<TorresSelectableTenant[]>) {
  return {
    queryKey: TORRES_TENANTS_QUERY_KEY,
    queryFn: ({ signal }: { signal: AbortSignal }) => listTenants({ signal }),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  };
}

/** Executa no máximo uma chamada por vez; chamada durante outra em andamento → `null` (ignorada). */
export function createSingleFlight<A extends unknown[], R>(fn: (...args: A) => Promise<R>) {
  let running: Promise<R> | null = null;
  return {
    run(...args: A): Promise<R> | null {
      if (running) return null;
      const promise = fn(...args).finally(() => {
        if (running === promise) running = null;
      });
      running = promise;
      return promise;
    },
    isRunning: () => running !== null,
  };
}

export type LoginOutcome =
  | { readonly status: "invalid"; readonly fieldErrors: LoginFieldErrors }
  | { readonly status: "signed_in" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "cancelled" };

/** Valida e chama `login()` do provider; nenhuma credencial é retida. */
export async function submitLogin(
  values: LoginFormValues,
  login: (input: TorresLoginInput) => Promise<TorresAuthState>,
): Promise<LoginOutcome> {
  const fieldErrors = validateLoginForm(values);
  if (fieldErrors.email || fieldErrors.password) return { status: "invalid", fieldErrors };
  try {
    await login(toLoginInput(values));
    return { status: "signed_in" };
  } catch (error) {
    const message = describeLoginError(error);
    return message === null ? { status: "cancelled" } : { status: "failed", message };
  }
}
