import { providerStorageName } from "@/config/provider-storage";
import { activeDraftServiceKey, activeDraftStorageKey, QUARANTINED_LEGACY_STORAGE } from "@/modules/torres-vistoria/draft/lib/constants";
import { offlineStoreFor } from "@/modules/torres-vistoria/draft/lib/offline-store";
import type { StorageContext } from "@/shared/lib/session-storage";

/**
 * Apaga rascunhos, vistorias pendentes, fila de fotos e ponteiros do espaço do
 * contexto (provedor e, no Supabase, conta). Falha é PROPAGADA: quem chama
 * bloqueia a interface. Sem IndexedDB ou localStorage não há o que apagar.
 *
 * Contexto fechado no meio (prazo esgotado) interrompe: uma limpeza atrasada não
 * pode apagar o que a conta gravou depois de entrar de novo.
 */
export async function clearLocalDrafts(context: StorageContext): Promise<void> {
  if (typeof indexedDB !== "undefined") await offlineStoreFor(context).clearAll();
  context.assertCurrent();
  removePointers(context);
}

/** Como `clearLocalDrafts`, só se a saída `exitId` ainda está autorizada neste espaço (modo Torres). */
export async function clearLocalDraftsForExit(context: StorageContext, exitId: string): Promise<void> {
  await offlineStoreFor(context).clearForExit(exitId, () => removePointers(context));
}

function removePointers(context: StorageContext): void {
  const storage = availableLocalStorage();
  storage?.removeItem(activeDraftStorageKey(context));
  storage?.removeItem(activeDraftServiceKey(context));
}

/** O próprio acesso a `localStorage` lança quando o navegador o bloqueia (modo privado restrito). */
function availableLocalStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

/** Encerra a sessão do contexto preservando os dados. Sem IndexedDB não há o que proteger. */
export async function endLocalDraftSession(context: StorageContext): Promise<void> {
  if (typeof indexedDB !== "undefined") await offlineStoreFor(context).endSession();
}

export type TorresSpaces =
  /** Todos os espaços da conta (lista vazia: não há nenhum). */
  | { readonly status: "listed"; readonly tenantIds: readonly string[] }
  /** O navegador não lista os bancos, ou a consulta falhou. Pode haver espaços que não aparecem. */
  | { readonly status: "unknown" };

/** Empresas em que a conta tem dados Torres neste aparelho, pelos nomes do IndexedDB e das chaves. */
export async function listTorresSpaces(accountId: string): Promise<TorresSpaces> {
  const names: string[] = [];
  if (typeof indexedDB !== "undefined") {
    if (typeof indexedDB.databases !== "function") return { status: "unknown" };
    try {
      for (const { name } of await indexedDB.databases()) if (name) names.push(name);
    } catch {
      return { status: "unknown" };
    }
  }
  const storage = availableLocalStorage();
  for (let index = 0; index < (storage?.length ?? 0); index += 1) names.push(storage!.key(index) ?? "");

  const suffix = `:${accountId}`;
  const prefixes = [QUARANTINED_LEGACY_STORAGE.indexedDb, ...QUARANTINED_LEGACY_STORAGE.localStorageKeys].map((base) => `${providerStorageName(base, "torres")}:`);
  const tenants = new Set<string>();
  for (const name of names) {
    const prefix = prefixes.find((candidate) => name.startsWith(candidate));
    const tenantId = prefix && name.endsWith(suffix) ? name.slice(prefix.length, -suffix.length) : "";
    if (tenantId && !tenantId.includes(":")) tenants.add(tenantId);
  }
  return { status: "listed", tenantIds: [...tenants] };
}
