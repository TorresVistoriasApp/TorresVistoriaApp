import type { Session, SupabaseClient } from "@supabase/supabase-js";
import type { SupabaseSessionGate } from "@/core/auth/supabase/supabase-session-gate";
import { setPageIdentity } from "@/infra/supabase/session-bound-fetch";
import { authStorageKey, identityOfToken, readStoredIdentity, sameIdentity, type SessionIdentity } from "@/infra/supabase/session-identity";

type AuthClient = Pick<SupabaseClient["auth"], "onAuthStateChange" | "getSession">;
type EventSource = Pick<Window, "addEventListener" | "removeEventListener">;

/**
 * Leva à porta da sessão o que o cliente Supabase informa, conferindo antes com a
 * sessão guardada no navegador.
 *
 * Os avisos entre abas são só um atalho: podem chegar atrasados, repetidos, fora de
 * ordem ou não chegar. Aviso que contradiz a sessão guardada é descartado e a fonte
 * é consultada. Quando a aba volta (suspensa, sem rede, do histórico), a conferência
 * é refeita: nesse caso o cliente Supabase não avisa que a sessão sumiu.
 */
export function connectSupabaseSession(
  auth: AuthClient,
  gate: SupabaseSessionGate,
  { page = window, doc = document }: { page?: EventSource; doc?: EventSource } = {},
): () => void {
  let connected = true;
  let informed = false;
  let known: SessionIdentity | null = null;

  function deliver(session: Session | null): Promise<void> {
    informed = true;
    known = identityOfToken(session?.access_token);
    setPageIdentity(known);
    return gate.receive(session);
  }

  /** `undefined`: não deu para ler. */
  function stored(): SessionIdentity | null | undefined {
    try {
      return readStoredIdentity();
    } catch {
      return undefined;
    }
  }

  async function reconcile(): Promise<void> {
    const { data } = await auth.getSession().catch(() => ({ data: { session: null } }));
    if (!connected) return;
    // Sem sessão por falha ao renovar (rede), mas a guardada ainda é a desta aba: nada mudou.
    if (data.session === null && informed && known !== null && sameIdentity(stored() ?? null, known)) return;
    await deliver(data.session);
  }

  function check(): void {
    const now = stored();
    // Ilegível: as gravações e os envios já são recusados; não há sessão nova a mostrar.
    if (!informed || now === undefined) return;
    if (sameIdentity(now, known)) {
      // O token pode ser de uma sessão que outra aba já encerrou.
      if (now !== null) void gate.review();
      return;
    }
    if (now === null) void deliver(null);
    else void reconcile();
  }

  const {
    data: { subscription },
  } = auth.onAuthStateChange((_event, session) => {
    const now = stored();
    if (now === undefined || sameIdentity(now, identityOfToken(session?.access_token))) {
      // Devolver a promessa faz o login só terminar com a sessão já publicada.
      return deliver(session);
    }
    // Sem esperar: o cliente pode estar aguardando este aviso para responder.
    void reconcile();
  });

  // Reserva: um evento recebido antes é mais recente do que esta leitura.
  void auth
    .getSession()
    .then(({ data }) => data.session, () => null)
    .then((session) => {
      if (connected && !informed) void deliver(session);
    });

  // Esta aba saiu, mas outra conta já tinha entrado por outra aba: mostrar a que está no navegador.
  const unsubscribeGate = gate.subscribe(() => {
    const state = gate.getState();
    if (state.status === "ready" && state.session === null && known !== null && stored() !== null) queueMicrotask(check);
  });

  const onStorage = (event: Event) => {
    const { key } = event as StorageEvent;
    if (key === null || key === authStorageKey()) check();
  };
  const listeners: Array<[EventSource, string, (event: Event) => void]> = [
    [page, "storage", onStorage],
    [page, "focus", check],
    [page, "online", check],
    [page, "pageshow", check],
    [doc, "visibilitychange", check],
    [doc, "resume", check],
  ];
  for (const [target, name, listener] of listeners) target.addEventListener(name, listener);

  return () => {
    connected = false;
    subscription.unsubscribe();
    unsubscribeGate();
    for (const [target, name, listener] of listeners) target.removeEventListener(name, listener);
  };
}
