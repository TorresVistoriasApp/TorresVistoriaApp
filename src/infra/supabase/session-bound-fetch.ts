import { identityOfToken, isStoredIdentity, sameIdentity, type SessionIdentity } from "@/infra/supabase/session-identity";
import { StaleOperationError } from "@/shared/lib/session-storage";

/** Sessão que esta aba conhece: a última entregue à porta da sessão. `undefined`: ainda não informada. */
let page: SessionIdentity | null | undefined;
/** Muda a cada troca de sessão, inclusive ao sair e entrar de novo. */
let epoch = 0;

export function setPageIdentity(identity: SessionIdentity | null): void {
  if (page !== undefined && !sameIdentity(page, identity)) epoch += 1;
  page = identity;
}

/**
 * Prende uma operação de VÁRIAS etapas à sessão em que ela começou. Chame antes do
 * primeiro `await` e execute o resultado antes de cada etapa seguinte (requisição,
 * gravação, download): lança `StaleOperationError` se a sessão mudou.
 *
 * `sessionBoundFetch` não basta para elas: se a própria aba já passou de A para B,
 * a etapa seguinte sairia com o token de B, coerente com a tela e com o dono errado.
 */
export function captureSession(): () => void {
  const started = epoch;
  return () => {
    if (epoch !== started) throw new StaleOperationError();
  };
}

/**
 * Prende cada consulta (`db.from`, `db.rpc`) à sessão em que foi criada.
 *
 * O supabase-js repete sozinho as leituras que falham por rede, com espera de até
 * alguns segundos, e relê o token a cada tentativa: a repetição de uma leitura de A
 * sairia como B. O cliente entrega `rest.fetch` a cada consulta no momento em que ela
 * é criada; é ali que a sessão é capturada.
 */
export function bindQueriesToSession(rest: { readonly fetch?: typeof fetch }): void {
  const send = rest.fetch;
  if (!send) throw new Error("O cliente Supabase mudou: não há como prender as consultas à sessão.");
  Object.defineProperty(rest, "fetch", {
    get(): typeof fetch {
      const sameSession = captureSession();
      return async (input, init) => {
        sameSession();
        return send(input, init);
      };
    },
  });
}

function maySend(token: SessionIdentity | null): boolean {
  if (token === null) return !page;
  return isStoredIdentity(token) && (page === undefined || sameIdentity(token, page));
}

/**
 * Rotas de autenticação. As que criam a sessão passam livres. As que AGEM sobre a
 * conta (trocar senha, fatores, sair) levam o token guardado, que outra aba pode ter
 * trocado: só saem se for o da conta mostrada aqui.
 */
function mayAuthenticate(method: string, token: SessionIdentity | null): boolean {
  return method === "GET" || token === null || !page || sameIdentity(token, page);
}

/**
 * Último ponto antes da rede, para consultas, gravações, arquivos e funções.
 *
 * O supabase-js lê o token no momento do envio, e outra aba pode tê-lo trocado:
 * sem esta conferência, um formulário preenchido na conta A sairia com o token de
 * B, e o servidor o aceitaria como sendo de B. Vale para toda operação, inclusive
 * as de um passo, sem nada a fazer em cada formulário.
 */
export async function sessionBoundFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  const token = identityOfToken(new Headers(init?.headers).get("Authorization")?.replace(/^Bearer /i, ""));
  const allowed = url.pathname.startsWith("/auth/v1/") ? mayAuthenticate(init?.method ?? "GET", token) : maySend(token);
  if (!allowed) throw new StaleOperationError();
  return fetch(input, init);
}
