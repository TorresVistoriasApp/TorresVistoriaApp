import { queryClient } from "@/infra/query/query-client";
import { clearSignedUrlCache } from "@/infra/storage/signed-url";
import { runSessionCleanup } from "@/core/auth/session-cleanup";
import { createSessionExitMarks } from "@/core/auth/session-exit-marks";
import { createSupabaseSessionGate, type SignOutOutcome } from "@/core/auth/supabase/supabase-session-gate";
import { db } from "@/infra/supabase/client";
import { captureSession } from "@/infra/supabase/session-bound-fetch";
import { isStoredIdentity, isStoredIdentityGone, type SessionIdentity } from "@/infra/supabase/session-identity";
import { clearSessionMemory } from "@/shared/lib/session-memory";
import { closeSessionStorage, createCleanupContext, openSessionStorage } from "@/shared/lib/session-storage";
import { withDeadline } from "@/shared/lib/with-deadline";

const LOCAL_CLEANUP_TIMEOUT_MS = 15_000;

/** Inclui URLs assinadas (memória + Cache Storage do SW) e dados de produto. */
async function clearMemory(): Promise<void> {
  clearSessionMemory();
  await clearSignedUrlCache();
  await queryClient.cancelQueries();
  queryClient.clear();
}

async function clearLocalData({ userId, sessionId }: SessionIdentity): Promise<void> {
  const { context, close } = createCleanupContext(userId, sessionId);
  try {
    await withDeadline(LOCAL_CLEANUP_TIMEOUT_MS, () => runSessionCleanup(context));
  } finally {
    // Prazo esgotado: a tentativa abandonada não pode apagar nada depois daqui.
    close();
  }
}

/** Única por página: o provider a observa, e os serviços de logout encerram a sessão por ela. */
export const supabaseSessionGate = createSupabaseSessionGate({
  clearMemory,
  clearLocalData,
  storage: {
    open: (identity) =>
      openSessionStorage({ accountId: identity.userId, sessionId: identity.sessionId, confirm: () => isStoredIdentity(identity) }),
    close: closeSessionStorage,
  },
  exits: createSessionExitMarks("supabase"),
  async endRemote(identity) {
    if (isStoredIdentityGone(identity)) return;
    const { error } = await db.auth.signOut();
    if (error) throw error;
  },
  isGone: isStoredIdentityGone,
});

/**
 * Logout pedido pelo usuário: encerra no servidor (`remote`) e só resolve depois
 * de apagar os dados da conta. Todo serviço de logout passa por aqui. Rejeita
 * quando a saída não foi confirmada: aí a sessão continua e nada é apagado.
 */
export function finalizeSession(remote: () => Promise<void>, before?: () => Promise<unknown>): Promise<SignOutOutcome> {
  const sameSession = captureSession();
  return supabaseSessionGate.signOut(async () => {
    // A conta mudou durante a auditoria: encerraria a sessão de quem entrou.
    sameSession();
    await remote();
  }, before);
}
