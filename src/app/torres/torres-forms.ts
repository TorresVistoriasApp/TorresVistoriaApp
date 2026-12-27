import {
  TorresAuthBusyError,
  TorresAuthNotAuthenticatedError,
  TorresAuthSessionNotConfirmedError,
  TorresMfaChallengeEndedError,
  torresErrorKind,
  type TorresAuthErrorKind,
  type TorresRequestOptions,
} from "@/core/auth/torres";
import { TorresExitNotRecordedError, TorresLocalWorkUnknownError } from "@/app/torres/torres-local-data";
import { getRoleLabel } from "@/core/rbac/roles";
import type { TorresSelectableTenant } from "@/infra/torres-api";

/**
 * Mensagens e lógica das telas do modo Torres (P1.4.3.4c.5), sem React.
 *
 * - Mensagens para o usuário a partir do `kind` real dos erros (cliente HTTP e
 *   controlador). Nenhuma mensagem técnica, código interno ou texto de exceção
 *   vai para a interface; nada é registrado em log.
 */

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

/** Erro de `verifyMfa()` (segundo fator do login); `null` = cancelado. */
export function describeMfaLoginError(error: unknown): string | null {
  if (error instanceof TorresMfaChallengeEndedError) {
    return error.reason === "expired"
      ? "O prazo da verificação em duas etapas terminou. Entre novamente com e-mail e senha."
      : "Limite de tentativas da verificação em duas etapas atingido. Aguarde alguns minutos e entre novamente com e-mail e senha.";
  }
  switch (torresErrorKind(error)) {
    case "unauthorized":
      return "Código inválido, já usado ou verificação expirada. Confira o código ou volte ao login.";
    case "validation":
      return "Verifique o código informado.";
    default:
      return describeLoginError(error);
  }
}

/** Erro ao iniciar o primeiro acesso administrativo: o servidor não diz qual dado está errado, nem a tela. */
export function describeMfaBootstrapStartError(error: unknown): string | null {
  switch (torresErrorKind(error)) {
    case "unauthorized":
      return "Não foi possível iniciar o primeiro acesso com os dados informados. Confira o e-mail, a senha e o código de autorização.";
    case "validation":
      return "Verifique o e-mail, a senha e o código informados.";
    default:
      return describeLoginError(error);
  }
}

/** Erro de `listTenants()`. */
export function describeTenantsError(error: unknown): string {
  switch (torresErrorKind(error)) {
    case "session_changed":
      return "Sua sessão mudou em outra aba.";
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
  const kind = torresErrorKind(error);
  return kind === "unauthorized" || kind === "session_changed" ? "revalidate" : "refetch";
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
    case "session_changed":
      return "Sua sessão mudou em outra aba. A empresa não foi trocada.";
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
  if (error instanceof TorresExitNotRecordedError) {
    return "A saída não foi iniciada: o navegador não permitiu registrá-la neste aparelho. Você continua conectado e nada foi apagado. Libere espaço e tente novamente.";
  }
  if (error instanceof TorresLocalWorkUnknownError) {
    return "A saída não foi iniciada: não deu para verificar se há trabalho não enviado neste aparelho. Você continua conectado e nada foi apagado.";
  }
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
      return "Não foi possível encerrar a sessão anterior neste aparelho.";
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
