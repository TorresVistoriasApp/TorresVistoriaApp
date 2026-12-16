import type { Session } from "@supabase/supabase-js";
import type { SessionExitMarks } from "@/core/auth/session-exit-marks";
import { identityOfToken, sameIdentity, type SessionIdentity } from "@/infra/supabase/session-identity";
import { withDeadline } from "@/shared/lib/with-deadline";

/**
 * Porta da sessão Supabase: toda mudança de sessão passa por aqui antes de
 * chegar à interface. Sem React, para não depender da vida de componentes.
 *
 * Política ao encerrar:
 * - SAIR (pedido do usuário): apaga da memória e do aparelho os dados da conta.
 * - Sessão encerrada sem pedido (expirada, revogada):
 *   apaga da memória e MANTÉM os dados do aparelho no espaço da própria conta.
 *   Pode haver trabalho de campo não enviado; só a mesma conta volta a vê-lo.
 * - Outra conta, ou a mesma num login novo: nunca é exibida antes de a memória da
 *   sessão anterior ser limpa e de as operações dela serem interrompidas.
 *
 * Enquanto a limpeza roda o estado é `ending`; se falhar, `cleanup_failed`
 * (bloqueio, com nova tentativa). Nos dois nenhuma sessão é publicada. A saída fica
 * registrada no aparelho antes de começar e é retomada se a página fechar no meio.
 *
 * `unverified`: há sessão, mas não deu para saber se existe uma saída pendente.
 * Também bloqueia: "não sei" nunca vale como "não há".
 */

export type SessionGateState =
  | { readonly status: "loading" }
  | { readonly status: "ready"; readonly session: Session | null }
  | { readonly status: "ending" }
  | { readonly status: "cleanup_failed" }
  | { readonly status: "unverified" };

export interface SessionGateDeps {
  /** Caches em memória (consultas, URLs assinadas). */
  clearMemory(): Promise<void>;
  /** Dados do aparelho da sessão encerrada. */
  clearLocalData(ended: SessionIdentity): Promise<void>;
  /** Espaço da sessão publicada. Fechar interrompe as operações em andamento dela. */
  storage: { open(identity: SessionIdentity): void; close(): void };
  /** Saídas pedidas e não concluídas. Sobrevive a recarregar a página e a reiniciar o navegador. */
  exits: SessionExitMarks;
  /** Encerra no servidor e retira do navegador esta sessão, sem pedido novo do usuário. Nunca outra. */
  endRemote(identity: SessionIdentity): Promise<void>;
  /** A sessão guardada no navegador comprovadamente já não é esta (outra aba saiu ou entrou com outra)? */
  isGone(identity: SessionIdentity): boolean;
}

/**
 * - `signed_out`: o servidor confirmou a saída.
 * - `already_ended`: a sessão já estava expirada ou revogada quando o usuário pediu para sair.
 * Saída não confirmada (rede, servidor fora) não é resultado: é rejeição, e a sessão continua.
 */
export type SignOutOutcome = "signed_out" | "already_ended";

/** O servidor encerrou a sessão, mas os dados locais não puderam ser apagados. */
export class SessionCleanupError extends Error {
  constructor() {
    super("Não foi possível apagar os dados locais da sessão encerrada.");
    this.name = "SessionCleanupError";
  }
}

/** A saída não começou: sem registro no aparelho, recarregar a página escaparia da limpeza. */
export class SessionExitNotRecordedError extends Error {
  constructor() {
    super("Não foi possível registrar a saída neste aparelho.");
    this.name = "SessionExitNotRecordedError";
  }
}

export interface SupabaseSessionGate {
  getState(): SessionGateState;
  subscribe(listener: () => void): () => void;
  /**
   * Sessão informada pelo cliente de autenticação (`null` = sem sessão). A
   * renovação do token é publicada na hora; uma sessão nova, depois de conferir as
   * saídas pendentes do aparelho. Resolve quando a porta se decidir.
   */
  receive(session: Session | null): Promise<void>;
  /**
   * Logout pedido. `remote` encerra a sessão no servidor: se falhar, nada é
   * apagado e a sessão continua. Resolve só depois da limpeza. Chamadas
   * simultâneas compartilham a mesma operação.
   *
   * `before`: última ação com a sessão ainda válida (auditoria). Falha dela não
   * impede a saída, mas é onde o cliente pode descobrir que a sessão já acabou.
   */
  signOut(remote: () => Promise<void>, before?: () => Promise<unknown>): Promise<SignOutOutcome>;
  /** Confere se a sessão publicada foi encerrada por outra aba. Chame quando a aba voltar a ser usada. */
  review(): Promise<void>;
  /** Tenta de novo o que falhou (limpeza ou conferência). */
  retry(): Promise<void>;
}

/**
 * Pedido de saída de uma aba que foi fechada no meio, visto por OUTRA aba em que a
 * conta continua trabalhando. Passado o prazo ele é retirado: aplicá-lo mais tarde
 * apagaria o trabalho feito depois. Sem aba viva, o pedido não vence: é retomado.
 */
const REQUEST_TTL_MS = 2 * 60_000;
const END_REMOTE_TIMEOUT_MS = 15_000;

const identityOf = (session: Session | null): SessionIdentity | null =>
  session && { userId: session.user.id, sessionId: identityOfToken(session.access_token)?.sessionId ?? null };

export function createSupabaseSessionGate(deps: SessionGateDeps): SupabaseSessionGate {
  let state: SessionGateState = { status: "loading" };
  const listeners = new Set<() => void>();
  /** Última sessão informada, ainda que não publicada. */
  let latest: Session | null = null;
  /** Sessão publicada: os dados dela podem estar em memória. */
  let active: SessionIdentity | null = null;
  /** Sessão que pediu para sair. */
  let leaving: SessionIdentity | null = null;
  /** Saída desta página já encerrada e ainda não limpa. */
  let uncleaned: SessionIdentity | null = null;
  /** Último `settle()`; `busy` é falso assim que ele publica (mesmo antes de a promessa resolver). */
  let settling: Promise<void> = Promise.resolve();
  let busy = false;
  let signingOut: Promise<SignOutOutcome> | null = null;
  /** Saída interrompida que está sendo retomada, e a que não pôde ser (o servidor não confirmou). */
  let resuming: SessionIdentity | null = null;
  let waived: SessionIdentity | null = null;
  let reviewTimer: ReturnType<typeof setTimeout> | undefined;

  function publish(next: SessionGateState): void {
    if (next.status === "ending" && state.status === "ending") return;
    state = next;
    for (const listener of [...listeners]) listener();
  }

  function ready(next: SessionIdentity | null): void {
    active = next;
    busy = false;
    publish({ status: "ready", session: latest });
  }

  /** Nunca publica uma sessão com limpeza pendente nem sem ter conseguido conferir. */
  async function settle(): Promise<void> {
    for (;;) {
      const next = identityOf(latest);
      if (active !== null) {
        if (sameIdentity(active, next)) {
          ready(next);
          void review();
          return;
        }
        deps.storage.close();
        publish({ status: "ending" });
        if (sameIdentity(leaving, active)) {
          uncleaned = active;
          await deps.exits.write({ ...active, confirmed: true, at: Date.now() });
        }
        await deps.clearMemory();
        active = null;
        leaving = null;
        continue;
      }

      const { exits, ended, complete } =
        uncleaned !== null ? { exits: [], ended: new Set<string>(), complete: true } : await deps.exits.read();
      // A sessão mudou durante a leitura: decidir pela mais recente.
      if (!sameIdentity(identityOf(latest), next)) continue;
      const pending = uncleaned ?? exits.find((exit) => exit.confirmed || !sameIdentity(exit, next)) ?? null;
      // Registro corrompido não diz qual sessão saiu: supor que é a atual.
      const due = pending !== null && pending.sessionId === null && pending.userId === next?.userId ? next : pending;
      if (due !== null) {
        publish({ status: "ending" });
        // Uma sessão com saída confirmada não volta, mesmo que um aviso atrasado a traga.
        const revived = sameIdentity(due, next);
        if (revived) latest = null;
        await deps.clearLocalData(due);
        await deps.exits.finish(due);
        uncleaned = null;
        if (revived) void deps.endRemote(due).catch(() => undefined);
        continue;
      }
      if (next !== null) {
        if (next.sessionId !== null && ended.has(next.sessionId)) {
          // O token de uma sessão encerrada foi regravado por uma resposta atrasada.
          latest = null;
          void deps.endRemote(next).catch(() => undefined);
          continue;
        }
        if (exits.some((exit) => sameIdentity(exit, next)) && !sameIdentity(waived, next)) {
          busy = false;
          publish({ status: "ending" });
          void resume(next);
          return;
        }
        if (!complete) {
          busy = false;
          return publish({ status: "unverified" });
        }
        deps.storage.open(next);
      }
      return ready(next);
    }
  }

  /**
   * A página fechou no meio de uma saída e a sessão ainda existe: termina o que o
   * usuário pediu em vez de reabrir a conta. Se o servidor não confirmar, vale a
   * mesma regra da saída comum: nada é apagado e a sessão continua.
   */
  async function resume(identity: SessionIdentity): Promise<void> {
    if (resuming !== null) return;
    resuming = identity;
    try {
      await withDeadline(END_REMOTE_TIMEOUT_MS, () => deps.endRemote(identity));
      if (sameIdentity(identityOf(latest), identity)) latest = null;
    } catch {
      if (sameIdentity(identityOf(latest), identity) && !deps.isGone(identity)) {
        waived = identity;
        await deps.exits.withdraw(identity.userId).catch(() => undefined);
      } else if (sameIdentity(identityOf(latest), identity)) latest = null;
    }
    resuming = null;
    await run();
  }

  async function review(): Promise<void> {
    const identity = active;
    if (identity === null || busy || signingOut !== null) return;
    const { exits, ended } = await deps.exits.read();
    if (busy || signingOut !== null || !sameIdentity(active, identity)) return;
    const exit = exits.find((candidate) => sameIdentity(candidate, identity));
    if (exit?.confirmed || (identity.sessionId !== null && ended.has(identity.sessionId))) {
      latest = null;
      void deps.endRemote(identity).catch(() => undefined);
      await run();
    } else if (exit) {
      const remaining = exit.at + REQUEST_TTL_MS - Date.now();
      clearTimeout(reviewTimer);
      if (remaining > 0) reviewTimer = setTimeout(() => void review(), remaining);
      else await deps.exits.withdraw(identity.userId).catch(() => undefined);
    }
  }

  function run(): Promise<void> {
    if (!busy) {
      busy = true;
      settling = settle().catch(() => {
        busy = false;
        publish({ status: "cleanup_failed" });
      });
    }
    return settling;
  }

  function receive(session: Session | null): Promise<void> {
    latest = session;
    // Em andamento: ele publica a sessão mais recente ao terminar.
    // Limpeza com falha: nada é publicado até uma nova tentativa concluir.
    if (busy || state.status === "cleanup_failed") return settling;
    return run();
  }

  async function endSession(remote: () => Promise<void>, before?: () => Promise<unknown>): Promise<SignOutOutcome> {
    const user = active;
    if (user === null) {
      await before?.().catch(() => undefined);
      await remote();
      await deps.clearMemory();
      return "signed_out";
    }
    let outcome: SignOutOutcome = "signed_out";
    leaving = user;
    // O cliente só descarta a sessão local quando o servidor a recusou em
    // definitivo; em falha de rede ele a mantém. Se ela sumiu sem ser por `remote`
    // ter sucesso, já não existia quando o usuário pediu para sair.
    const informed = () => !sameIdentity(identityOf(latest), user);
    const alreadyEnded = () => informed() || deps.isGone(user);
    try {
      await deps.exits.write({ ...user, confirmed: false, at: Date.now() }).catch(() => {
        throw new SessionExitNotRecordedError();
      });
      await before?.().catch(() => undefined);
      if (alreadyEnded()) outcome = "already_ended";
      else await remote();
    } catch (error) {
      if (!alreadyEnded()) {
        leaving = null;
        // Se não der para retirar agora, `review` retira depois, com a sessão ainda viva.
        if (!(error instanceof SessionExitNotRecordedError)) await deps.exits.withdraw(user.userId).catch(() => undefined);
        throw error;
      }
      outcome = "already_ended";
    }
    // O cliente normalmente já avisou (SIGNED_OUT); garante o encerramento se não avisou.
    if (!informed()) void receive(null);
    await settling;
    if (state.status === "cleanup_failed") throw new SessionCleanupError();
    return outcome;
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    receive,
    review,
    signOut(remote, before) {
      signingOut ??= endSession(remote, before).finally(() => {
        signingOut = null;
      });
      return signingOut;
    },
    retry: () => run(),
  };
}
