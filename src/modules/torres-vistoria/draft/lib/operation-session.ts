import { useState } from "react";
import { db } from "@/infra/supabase/client";
import { identityOfToken } from "@/infra/supabase/session-identity";
import { offlineStoreFor } from "@/modules/torres-vistoria/draft/lib/offline-store";
import { currentStorageContext, StaleOperationError, type StorageContext } from "@/shared/lib/session-storage";
import { withDeadline } from "@/shared/lib/with-deadline";

/**
 * Contexto da sessão em que o componente foi montado. O fim da sessão desmonta a
 * área protegida, então tudo o que ele inicia pertence a essa conta.
 */
export function useStorageContext(): StorageContext {
  return useState(currentStorageContext)[0];
}

const LOCAL_CHECK_TIMEOUT_MS = 5_000;

/**
 * Confere, imediatamente antes de um envio, que o cliente Supabase ainda usaria o
 * token da sessão que iniciou a operação, e que nenhuma aba a encerrou. Consulta a
 * própria fonte do token e o registro de sessões encerradas, e não só o estado da
 * interface. Sem resposta, lança: não confirmar é não enviar.
 */
export async function assertSender(context: StorageContext): Promise<void> {
  context.assertCurrent();
  const { data, error } = await db.auth.getSession();
  const identity = identityOfToken(data.session?.access_token);
  if (error || identity?.userId !== context.accountId || identity.sessionId !== context.sessionId) throw new StaleOperationError();
  await withDeadline(LOCAL_CHECK_TIMEOUT_MS, () => offlineStoreFor(context).assertSessionOpen());
}
