import { createPermissionChecker, type PermissionChecker } from "@/core/rbac/permission-service";
import { UserRole } from "@/core/rbac/roles";
import {
  torresErrorKind,
  type TorresAuthPort,
  type TorresErrorKind,
  type TorresLoginInput,
  type TorresMfaProof,
  type TorresRequestOptions,
  type TorresSessionResponse,
  type TorresSessionView,
} from "@/core/auth/torres/torres-auth-port";

/**
 * Controlador da autenticação Torres (P1.4.3.4b).
 *
 * TypeScript puro: sem React, sem Supabase, sem `src/infra`, sem navegador e sem
 * armazenamento local. O cliente da Torres API entra por injeção
 * (`TorresAuthPort`). A sessão continua sendo só o cookie `HttpOnly` do backend:
 * o controlador guarda apenas a VISÃO da sessão devolvida por `getSession()`,
 * nunca token ou cookie, e não é uma segunda autoridade — todo estado vem de
 * uma resposta do servidor.
 *
 * Regras principais:
 * - Falha de rede NUNCA vira logout: com sessão conhecida, ela fica marcada como
 *   desatualizada (`stale`); sem sessão conhecida, o estado é `error`.
 * - `{ authenticated: false }` ou 401 → não autenticado.
 * - Respostas de operações anteriores são descartadas (contador de geração).
 * - Uma operação de escrita (troca de empresa ou logout) por vez; a segunda é
 *   recusada com `TorresAuthBusyError`. Revalidações concorrentes compartilham
 *   a mesma requisição e, durante uma escrita, esperam a escrita terminar.
 * - Troca de empresa: só depois da resposta válida o principal anterior é
 *   descartado (estado `transitioning`, sem permissões); o papel novo vem de
 *   `getSession()`. Falha de rede, cancelamento ou resposta inválida durante a
 *   troca → resultado desconhecido → descarta o principal e consulta
 *   `getSession()`, sem supor sucesso nem fracasso.
 * - Logout: o estado só é limpo com a confirmação do servidor.
 * - Login (P1.4.3.4b.1): as credenciais só são repassadas à API, nunca guardadas.
 *   A resposta do login é só a confirmação; o estado publicado vem de
 *   `getSession()` (mesma resolução de sessão e permissões da revalidação).
 *   Falha recusada pelo servidor (validação, credenciais, limite, indisponível,
 *   CSRF) → estado anterior intacto. Resultado desconhecido (rede, resposta
 *   inválida) → o servidor pode ter criado a sessão: consulta `getSession()`.
 *   Se havia sessão no navegador, o login é uma troca de identidade: o principal
 *   anterior é descartado e `onBoundary("signed_in")` roda antes do novo.
 *   Login aceito sem sessão confirmada por `getSession()` →
 *   `TorresAuthSessionNotConfirmedError`.
 * - Login com MFA (P1.5.3.6): senha aceita sem sessão vira um DESAFIO, guardado à
 *   parte do estado (que continua não autenticado). O código só é repassado à API,
 *   nunca guardado. Só `getSession()` autentica. O desafio some quando qualquer
 *   sessão é publicada, num novo login, ao cancelar ou quando já não serve.
 * - Fronteira de sessão/empresa (troca confirmada, logout confirmado, sessão
 *   encerrada ou empresa diferente detectada na revalidação): o gancho opcional
 *   `onBoundary` roda ANTES de publicar o estado novo (o consumidor limpa ali os
 *   caches). Se ele falhar, o estado vira `error` (`cleanup_failed`), sem
 *   principal, e a próxima transição tenta a limpeza de novo.
 * - Não chama `runSessionCleanup()` nem apaga rascunhos offline: isso é decisão
 *   do consumidor (P1.4.3.4c em diante).
 */

export type TorresAuthState =
  | { readonly status: "initializing" }
  | { readonly status: "unauthenticated"; readonly lastError: TorresAuthErrorKind | null }
  | {
      readonly status: "authenticated";
      readonly session: Readonly<TorresSessionView>;
      /**
       * Permissões do papel na empresa ATIVA, calculadas só a partir desta
       * sessão. `null` sem empresa ativa (seleção exigida) ou para PLATFORM_ADMIN.
       */
      readonly permissions: PermissionChecker | null;
      /** Última revalidação falhou sem encerrar a sessão (ex.: `network`); `null` = atualizado. */
      readonly stale: TorresAuthErrorKind | null;
    }
  /** Troca de empresa confirmada pelo servidor; o principal anterior já foi descartado. */
  | { readonly status: "transitioning"; readonly reason: "tenant_switch" | "sign_in" }
  /** Sem sessão conhecida e sem resposta válida (recuperável com `revalidate()`). */
  | { readonly status: "error"; readonly error: TorresAuthErrorKind };

export type TorresAuthErrorKind = TorresErrorKind | "unknown" | "cleanup_failed" | "session_not_confirmed";

export type TorresAuthBoundaryReason = "tenant_changed" | "signed_in" | "signed_out" | "session_ended";

export interface TorresAuthControllerOptions {
  api: TorresAuthPort;
  /** Limpeza de dados da sessão/empresa anterior; roda antes de publicar o estado novo. */
  onBoundary?: (event: { reason: TorresAuthBoundaryReason }) => void | Promise<void>;
  /**
   * Roda antes de publicar QUALQUER resposta de `getSession()` (P1.5.3.5): conclui a
   * limpeza de uma saída interrompida. Se falhar, o estado é `cleanup_failed`, e nem a
   * sessão nem o login aparecem até uma nova tentativa concluir.
   */
  beforePublish?: (response: { authenticated: boolean }) => Promise<void>;
}

export type TorresAuthListener = (state: TorresAuthState) => void;

/** Operações de escrita (uma por vez). */
export type TorresAuthOperation = "login" | "verify_mfa" | "switch_tenant" | "logout";

/** Login à espera do segundo fator. Um objeto por desafio; só o prazo (o token é um cookie `HttpOnly`). */
export interface TorresMfaChallenge {
  readonly expiresAt: string;
}

/** Tentativas por desafio no backend (`MFA_CHALLENGE_MAX_ATTEMPTS`); depois delas ele não aceita nem o código certo. */
export const TORRES_MFA_LOGIN_MAX_ATTEMPTS = 5;

export interface TorresAuthController {
  getState(): TorresAuthState;
  /** Operação de escrita em andamento (`null` se nenhuma). */
  getPendingOperation(): TorresAuthOperation | null;
  subscribe(listener: TorresAuthListener): () => void;
  /** Carga inicial (igual a `revalidate`). */
  start(options?: TorresRequestOptions): Promise<TorresAuthState>;
  /**
   * Consulta `getSession()` e atualiza o estado. Chamadas simultâneas
   * compartilham a mesma requisição (o `signal` da primeira vale para todas).
   */
  revalidate(options?: TorresRequestOptions): Promise<TorresAuthState>;
  /**
   * Troca a empresa ativa. Exige estado `authenticated`. Erros da API são
   * relançados depois de o estado ser tratado.
   */
  switchTenant(tenantId: string, options?: TorresRequestOptions): Promise<TorresAuthState>;
  /** Logout confirmado pelo servidor → `unauthenticated`. Erro → estado inalterado e relançado. */
  logout(options?: TorresRequestOptions): Promise<TorresAuthState>;
  /**
   * Login (P1.4.3.4b.1). Sucesso confirmado por `getSession()` → `authenticated`.
   * Erros da API são relançados (estado anterior intacto, salvo resultado
   * desconhecido). Login aceito sem sessão confirmada →
   * `TorresAuthSessionNotConfirmedError` (estado `unauthenticated`).
   */
  login(input: TorresLoginInput, options?: TorresRequestOptions): Promise<TorresAuthState>;
  /** Segundo fator pendente (`null`: nenhum). Não é autenticação. */
  getMfaChallenge(): TorresMfaChallenge | null;
  /**
   * Conclui o login com o segundo fator; mesmas garantias de `login`. Código recusado:
   * erro da API e o desafio continua, ou `TorresMfaChallengeEndedError` se ele já não serve.
   */
  verifyMfa(proof: TorresMfaProof, options?: TorresRequestOptions): Promise<TorresAuthState>;
  /** Desiste do segundo fator e volta ao login. Sem efeito durante uma verificação. */
  cancelMfa(): void;
  /** Cancela requisições em andamento e para de publicar estados. */
  dispose(): void;
}

/** Já existe uma troca de empresa ou um logout em andamento. */
export class TorresAuthBusyError extends Error {
  constructor() {
    super("Já existe uma operação de autenticação em andamento.");
    this.name = "TorresAuthBusyError";
  }
}

/** O servidor aceitou o login, mas `getSession()` não confirmou uma sessão autenticada. */
export class TorresAuthSessionNotConfirmedError extends Error {
  /** Por que não confirmou: `null` = o servidor disse que não há sessão; senão, a falha da consulta. */
  readonly reason: TorresAuthErrorKind | null;
  constructor(reason: TorresAuthErrorKind | null) {
    super("Login aceito, mas a sessão não foi confirmada pelo servidor.");
    this.name = "TorresAuthSessionNotConfirmedError";
    this.reason = reason;
  }
}

/** O desafio do segundo fator já não serve: é preciso entrar de novo com a senha. */
export class TorresMfaChallengeEndedError extends Error {
  readonly reason: "expired" | "too_many_attempts";
  constructor(reason: "expired" | "too_many_attempts") {
    super("A verificação em duas etapas precisa recomeçar.");
    this.name = "TorresMfaChallengeEndedError";
    this.reason = reason;
  }
}

/** A operação exige sessão autenticada conhecida. */
export class TorresAuthNotAuthenticatedError extends Error {
  constructor() {
    super("Operação exige sessão autenticada.");
    this.name = "TorresAuthNotAuthenticatedError";
  }
}

const TENANT_ROLE_VALUES: readonly string[] = Object.values(UserRole);

/** Permissões só para membro de empresa com empresa ativa e papel conhecido; nunca de outra sessão. */
function permissionsFor(session: TorresSessionView): PermissionChecker | null {
  if (session.principalType !== "TENANT_MEMBER" || session.activeTenantId === null || session.role === null) return null;
  if (!TENANT_ROLE_VALUES.includes(session.role)) return null;
  return createPermissionChecker(session.role);
}

const freezeState = <S extends TorresAuthState>(state: S): S => Object.freeze(state);

/** Erros cujo resultado no servidor é conhecido: a troca NÃO aconteceu. */
const SWITCH_NOT_APPLIED: ReadonlySet<string> = new Set([
  "not_found",
  "validation",
  "forbidden",
  "rate_limited",
  "unavailable",
  "server",
  "http",
]);

/** Login: erros em que a sessão PODE ter sido criada no servidor. */
const LOGIN_OUTCOME_UNKNOWN: ReadonlySet<string> = new Set(["network", "invalid_response", "unknown"]);
/** Na verificação, também 5xx: o código é de uso único, e repetir uma que deu certo seria recusado. */
const MFA_OUTCOME_UNKNOWN: ReadonlySet<string> = new Set([...LOGIN_OUTCOME_UNKNOWN, "server", "http"]);

export function createTorresAuthController(options: TorresAuthControllerOptions): TorresAuthController {
  const { api } = options;
  let state: TorresAuthState = freezeState({ status: "initializing" });
  let generation = 0;
  let disposed = false;
  let revalidation: Promise<TorresAuthState> | null = null;
  let mutation: { kind: TorresAuthOperation; promise: Promise<TorresAuthState> } | null = null;
  let challenge: { readonly view: TorresMfaChallenge; rejections: number } | null = null;
  const listeners = new Set<TorresAuthListener>();
  const controllers = new Set<AbortController>();

  function publish(next: TorresAuthState): TorresAuthState {
    if (disposed) return state;
    state = freezeState(next);
    // Outra sessão no navegador (ex.: login em outra aba): o segundo fator pendente não vale mais.
    if (state.status !== "unauthenticated") challenge = null;
    notify();
    return state;
  }

  function notify(): void {
    for (const listener of [...listeners]) {
      try {
        listener(state);
      } catch {
        // Um ouvinte com erro não impede os outros nem corrompe o estado.
      }
    }
  }

  function setChallenge(next: typeof challenge): void {
    if (disposed || challenge === next) return;
    challenge = next;
    notify();
  }

  /** Sinal próprio da operação, ligado ao do chamador e cancelado por `dispose()`. */
  function linkSignal(external?: AbortSignal): { signal: AbortSignal; release: () => void } {
    const controller = new AbortController();
    controllers.add(controller);
    const onAbort = () => controller.abort();
    if (external?.aborted) controller.abort();
    else external?.addEventListener("abort", onAbort, { once: true });
    return {
      signal: controller.signal,
      release: () => {
        controllers.delete(controller);
        external?.removeEventListener("abort", onAbort);
      },
    };
  }

  const isCurrent = (gen: number) => !disposed && gen === generation;

  /** Estado anterior tem dados de sessão/empresa que precisam ser limpos antes de outro principal? */
  const pendingCleanup = (previous: TorresAuthState) => previous.status === "error" && previous.error === "cleanup_failed";

  /** O navegador tinha (ou pode ter tido) uma sessão cujos dados precisam ser limpos antes de outra identidade. */
  const hadSession = (previous: TorresAuthState) =>
    previous.status === "authenticated" || previous.status === "transitioning" || pendingCleanup(previous);

  /** Roda o gancho de fronteira; `false` = falhou (o estado já foi para `cleanup_failed`). */
  async function crossBoundary(reason: TorresAuthBoundaryReason, gen: number): Promise<boolean> {
    if (!options.onBoundary) return true;
    try {
      await options.onBoundary({ reason });
      return true;
    } catch {
      if (isCurrent(gen)) publish({ status: "error", error: "cleanup_failed" });
      return false;
    }
  }

  /** Aplica uma resposta de `getSession()` (se ainda for da geração atual). */
  async function applySession(response: TorresSessionResponse, gen: number, previous: TorresAuthState): Promise<TorresAuthState> {
    if (!isCurrent(gen)) return state;
    if (options.beforePublish) {
      try {
        await options.beforePublish({ authenticated: response.authenticated });
      } catch {
        return isCurrent(gen) ? publish({ status: "error", error: "cleanup_failed" }) : state;
      }
      if (!isCurrent(gen)) return state;
    }
    if (!response.authenticated) {
      if (previous.status === "authenticated" || previous.status === "transitioning" || pendingCleanup(previous)) {
        if (!(await crossBoundary("session_ended", gen))) return state;
        if (!isCurrent(gen)) return state;
      }
      return publish({ status: "unauthenticated", lastError: null });
    }
    // Só os campos do contrato: nada além disso (ex.: um token por engano) entra no estado.
    const session: TorresSessionView = Object.freeze({
      authenticated: true,
      principalType: response.principalType,
      activeTenantId: response.activeTenantId,
      role: response.role,
      tenantSelectionRequired: response.tenantSelectionRequired,
      mfaVerified: response.mfaVerified,
      idleExpiresAt: response.idleExpiresAt,
      absoluteExpiresAt: response.absoluteExpiresAt,
    });
    const changedTenant =
      previous.status === "authenticated" &&
      (previous.session.activeTenantId !== session.activeTenantId || previous.session.principalType !== session.principalType);
    if (changedTenant || pendingCleanup(previous)) {
      // Empresa/identidade diferente (ex.: troca feita em outra aba): limpar antes de publicar.
      if (!(await crossBoundary("tenant_changed", gen))) return state;
      if (!isCurrent(gen)) return state;
    }
    return publish({ status: "authenticated", session, permissions: permissionsFor(session), stale: null });
  }

  /** Aplica um erro de `getSession()` sem nunca transformar falha transitória em logout. */
  async function applySessionError(error: unknown, gen: number, previous: TorresAuthState): Promise<TorresAuthState> {
    if (!isCurrent(gen)) return state;
    const kind = torresErrorKind(error);
    if (kind === "aborted") return state;
    if (kind === "unauthorized") return applySession({ authenticated: false }, gen, previous);
    if (previous.status === "authenticated") return publish({ ...previous, stale: kind });
    if (previous.status === "unauthenticated") return publish({ status: "unauthenticated", lastError: kind });
    if (pendingCleanup(previous)) return state;
    return publish({ status: "error", error: kind });
  }

  /** `getSession()` para a geração informada (usado por revalidação e pelas escritas). */
  async function refresh(gen: number, previous: TorresAuthState, external?: AbortSignal): Promise<TorresAuthState> {
    const { signal, release } = linkSignal(external);
    try {
      const response = await api.getSession({ signal });
      return await applySession(response, gen, previous);
    } catch (error) {
      return await applySessionError(error, gen, previous);
    } finally {
      release();
    }
  }

  async function revalidate(requestOptions: TorresRequestOptions = {}): Promise<TorresAuthState> {
    if (disposed) return state;
    // Durante uma escrita, a própria escrita termina com uma revalidação: espera por ela.
    if (mutation) {
      await mutation.promise.catch(() => undefined);
      return state;
    }
    if (revalidation) return revalidation;
    const gen = ++generation;
    const previous = state;
    revalidation = refresh(gen, previous, requestOptions.signal).finally(() => {
      revalidation = null;
    });
    return revalidation;
  }

  function runExclusive(kind: TorresAuthOperation, work: () => Promise<TorresAuthState>): Promise<TorresAuthState> {
    if (mutation) return Promise.reject(new TorresAuthBusyError());
    const promise = work().finally(() => {
      if (mutation?.promise === promise) mutation = null;
    });
    mutation = { kind, promise };
    return promise;
  }

  function switchTenant(tenantId: string, requestOptions: TorresRequestOptions = {}): Promise<TorresAuthState> {
    if (disposed) return Promise.resolve(state);
    if (mutation) return Promise.reject(new TorresAuthBusyError());
    if (state.status !== "authenticated") return Promise.reject(new TorresAuthNotAuthenticatedError());
    return runExclusive("switch_tenant", async () => {
      const gen = ++generation;
      const { signal, release } = linkSignal(requestOptions.signal);
      try {
        await api.switchTenant(tenantId, { signal });
      } catch (error) {
        release();
        if (!isCurrent(gen)) throw error;
        const kind = torresErrorKind(error);
        if (SWITCH_NOT_APPLIED.has(kind)) throw error; // o servidor recusou: nada mudou
        if (kind === "unauthorized" || kind === "session_changed") {
          // Sessão ausente, substituída ou de outra aba: o servidor diz qual é o estado. Nada foi trocado.
          await refresh(gen, state, requestOptions.signal);
          throw error;
        }
        // network, aborted, invalid_response, unknown: a troca pode ter acontecido.
        // Nunca manter o principal anterior; limpar como se tivesse trocado
        // (falha fechada) e consultar o servidor.
        publish({ status: "transitioning", reason: "tenant_switch" });
        if (await crossBoundary("tenant_changed", gen)) {
          if (isCurrent(gen)) await refresh(gen, state);
        }
        throw error;
      }
      release();
      if (!isCurrent(gen)) return state;
      // Confirmada: descarta o principal e as permissões da empresa anterior AGORA.
      publish({ status: "transitioning", reason: "tenant_switch" });
      if (!(await crossBoundary("tenant_changed", gen))) return state;
      if (!isCurrent(gen)) return state;
      // O papel na empresa nova só vem de getSession() (a resposta da troca não o traz).
      return refresh(gen, state);
    });
  }

  function logout(requestOptions: TorresRequestOptions = {}): Promise<TorresAuthState> {
    if (disposed) return Promise.resolve(state);
    return runExclusive("logout", async () => {
      const gen = ++generation;
      const { signal, release } = linkSignal(requestOptions.signal);
      try {
        await api.logout({ signal });
      } catch (error) {
        if (torresErrorKind(error) !== "session_changed" || !isCurrent(gen)) throw error;
        // O navegador já está em outra sessão (outra aba): o servidor não encerrou nenhuma. Como a saída não
        // aconteceu, nada é apagado (poderia ser o trabalho da mesma conta num login novo): a tela antiga é
        // encerrada, e o servidor diz o que mostrar.
        publish({ status: "transitioning", reason: "sign_in" });
        if (!(await crossBoundary("session_ended", gen))) return state;
        if (!isCurrent(gen)) return state;
        return await refresh(gen, state, requestOptions.signal);
      } finally {
        release();
      }
      // Só chega aqui com 204: sessão encerrada no servidor.
      if (!isCurrent(gen)) return state;
      if (!(await crossBoundary("signed_out", gen))) return state;
      if (!isCurrent(gen)) return state;
      return publish({ status: "unauthenticated", lastError: null });
    });
  }

  /**
   * Caminho comum das operações que criam sessão (senha e segundo fator).
   * `request` devolve `false` quando o servidor aceitou sem criar sessão.
   */
  async function signIn(
    request: (signal: AbortSignal) => Promise<boolean>,
    outcomeUnknown: ReadonlySet<string>,
    external?: AbortSignal,
  ): Promise<TorresAuthState> {
    const gen = ++generation;
    const previous = state;

    /**
     * Publica a sessão que o SERVIDOR confirmar. Se havia sessão no navegador,
     * é troca de identidade: descarta o principal e limpa antes.
     */
    const confirmFromServer = async (signal?: AbortSignal): Promise<TorresAuthState> => {
      if (hadSession(previous)) {
        publish({ status: "transitioning", reason: "sign_in" });
        if (!(await crossBoundary("signed_in", gen))) return state;
        if (!isCurrent(gen)) return state;
      }
      return refresh(gen, state, signal);
    };

    const { signal, release } = linkSignal(external);
    let created: boolean;
    try {
      // Credenciais e códigos só passam por aqui: nunca são guardados nem publicados.
      created = await request(signal);
    } catch (error) {
      release();
      if (!isCurrent(gen)) throw error;
      // Resultado desconhecido: a sessão pode ter sido criada no servidor.
      if (outcomeUnknown.has(torresErrorKind(error))) await confirmFromServer();
      // Recusa do servidor ou cancelamento: estado anterior intacto.
      throw error;
    }
    release();
    if (!created || !isCurrent(gen)) return state;

    const after = await confirmFromServer(external);
    if (!isCurrent(gen) || after.status === "authenticated") return after;
    if (after.status === "unauthenticated" && after.lastError === null) {
      // O servidor diz que não há sessão: o login não pegou (ex.: cookie recusado pelo navegador).
      publish({ status: "unauthenticated", lastError: "session_not_confirmed" });
      throw new TorresAuthSessionNotConfirmedError(null);
    }
    const reason = after.status === "unauthenticated" ? after.lastError : after.status === "error" ? after.error : null;
    throw new TorresAuthSessionNotConfirmedError(reason);
  }

  function login(input: TorresLoginInput, requestOptions: TorresRequestOptions = {}): Promise<TorresAuthState> {
    if (disposed) return Promise.resolve(state);
    return runExclusive("login", () => {
      setChallenge(null);
      return signIn(
        async (signal) => {
          const result = await api.login(input, { signal });
          if (result.authenticated) return true;
          setChallenge({ view: Object.freeze({ expiresAt: result.mfaExpiresAt }), rejections: 0 });
          return false;
        },
        LOGIN_OUTCOME_UNKNOWN,
        requestOptions.signal,
      );
    });
  }

  function verifyMfa(proof: TorresMfaProof, requestOptions: TorresRequestOptions = {}): Promise<TorresAuthState> {
    if (disposed) return Promise.resolve(state);
    return runExclusive("verify_mfa", async () => {
      const current = challenge;
      if (!current) throw new TorresMfaChallengeEndedError("expired");
      try {
        return await signIn(
          async (signal) => {
            await api.verifyMfa(proof, { signal });
            return true;
          },
          MFA_OUTCOME_UNKNOWN,
          requestOptions.signal,
        );
      } catch (error) {
        if (error instanceof TorresAuthSessionNotConfirmedError) {
          setChallenge(null); // aceito: o desafio foi consumido
        } else if (torresErrorKind(error) === "unauthorized") {
          // A recusa é a mesma para código errado e desafio encerrado; aqui se sabe quando ele não serve mais.
          current.rejections += 1;
          const reason =
            current.rejections >= TORRES_MFA_LOGIN_MAX_ATTEMPTS ? "too_many_attempts" : Date.now() >= Date.parse(current.view.expiresAt) ? "expired" : null;
          if (reason) {
            setChallenge(null);
            throw new TorresMfaChallengeEndedError(reason);
          }
        }
        throw error;
      }
    });
  }

  return {
    getState: () => state,
    getPendingOperation: () => mutation?.kind ?? null,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start: (requestOptions) => revalidate(requestOptions),
    revalidate,
    switchTenant,
    logout,
    login,
    getMfaChallenge: () => challenge?.view ?? null,
    verifyMfa,
    cancelMfa() {
      if (mutation === null) setChallenge(null);
    },
    dispose() {
      disposed = true;
      challenge = null;
      for (const controller of [...controllers]) controller.abort();
      controllers.clear();
      listeners.clear();
    },
  };
}
