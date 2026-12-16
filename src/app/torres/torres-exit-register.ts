import { providerStorageName } from "@/config/provider-storage";
import { withDeadline } from "@/shared/lib/with-deadline";

/**
 * Registro das saídas do modo Torres neste aparelho. Sobrevive a recarregar a página.
 *
 * Cada pedido de saída tem identidade própria (`id`): nenhuma saída substitui, confirma
 * nem retira outra, mesmo da mesma conta ou da mesma sessão. `confirmed` só é gravado por
 * quem recebeu o aceite do servidor para AQUELE pedido; registro ilegível ou de versão
 * anterior nunca vale como confirmação.
 *
 * O registro diz o que retomar. Quem autoriza apagar é o espaço de cada empresa, na
 * transação que apaga (`offline-store.ts`).
 *
 * O Supabase tem outro registro, com outras regras (`session-exit-marks.ts`).
 */
export interface TorresExit {
  readonly id: string;
  readonly accountId: string;
  readonly sessionId: string;
  /** Empresas cujos espaços o pedido alcança. Nenhuma outra é apagada por ele. */
  readonly tenantIds: readonly string[];
  readonly at: number;
}

export type RegisteredTorresExit = TorresExit & { readonly confirmed: boolean };

/** Sessão mais recente que o servidor confirmou para a conta neste navegador. */
type LatestSession = { accountId: string; sessionId: string; at: number };

const EXITS = "exits";
const LATEST = "latest_sessions";
const TIMEOUT_MS = 5_000;

/** `run` recebe a transação e devolve como ler o resultado depois de ela concluir. */
function inTransaction<T>(mode: IDBTransactionMode, run: (tx: IDBTransaction) => () => T): Promise<T> {
  return withDeadline(
    TIMEOUT_MS,
    (expired) =>
      new Promise<T>((resolve, reject) => {
        const opening = indexedDB.open(providerStorageName("torres-exit-register", "torres"), 1);
        opening.onupgradeneeded = () => {
          opening.result.createObjectStore(EXITS, { keyPath: "id" });
          opening.result.createObjectStore(LATEST, { keyPath: "accountId" });
        };
        opening.onerror = () => reject(opening.error ?? new Error("Falha ao abrir IndexedDB"));
        opening.onsuccess = () => {
          const db = opening.result;
          // Quem pediu já desistiu: um registro gravado agora não teria dono.
          if (expired()) return db.close();
          const tx = db.transaction([EXITS, LATEST], mode);
          const result = run(tx);
          const fail = () => {
            db.close();
            reject(tx.error ?? new Error("Erro na transação IndexedDB"));
          };
          tx.onerror = fail;
          tx.onabort = fail;
          tx.oncomplete = () => {
            db.close();
            resolve(result());
          };
        };
      }),
  );
}

const isExit = (row: Partial<RegisteredTorresExit>): row is RegisteredTorresExit =>
  typeof row.id === "string" &&
  typeof row.accountId === "string" &&
  typeof row.sessionId === "string" &&
  Array.isArray(row.tenantIds) &&
  typeof row.at === "number";

export const torresExitRegister = {
  async read(): Promise<RegisteredTorresExit[]> {
    return inTransaction("readonly", (tx) => {
      const rows = tx.objectStore(EXITS).getAll() as IDBRequest<Partial<RegisteredTorresExit>[]>;
      return () => rows.result.filter(isExit).map((row) => ({ ...row, confirmed: row.confirmed === true }));
    });
  },

  /** `false`: a conta já entrou de novo neste navegador, e esta sessão não pode mais pedir que se apague nada. */
  async request(exit: TorresExit): Promise<boolean> {
    return inTransaction("readwrite", (tx) => {
      let accepted = false;
      const latest = tx.objectStore(LATEST).get(exit.accountId) as IDBRequest<LatestSession | undefined>;
      latest.onsuccess = () => {
        accepted = !latest.result || latest.result.sessionId === exit.sessionId;
        if (accepted) tx.objectStore(EXITS).put({ ...exit, confirmed: false } satisfies RegisteredTorresExit);
      };
      return () => accepted;
    });
  },

  /** O servidor aceitou ESTE pedido. `false`: ele foi retirado enquanto isso, e não é recriado. */
  async confirm(id: string): Promise<boolean> {
    return inTransaction("readwrite", (tx) => {
      const exits = tx.objectStore(EXITS);
      const current = exits.get(id) as IDBRequest<RegisteredTorresExit | undefined>;
      current.onsuccess = () => {
        if (current.result) exits.put({ ...current.result, confirmed: true });
      };
      return () => current.result !== undefined;
    });
  },

  /** Limpeza concluída, ou pedido sem efeito. */
  async remove(id: string): Promise<void> {
    await inTransaction("readwrite", (tx) => {
      tx.objectStore(EXITS).delete(id);
      return () => undefined;
    });
  },

  /** `at`: quando o servidor foi consultado. Uma consulta mais antiga não volta atrás. */
  async recordSession(session: LatestSession): Promise<void> {
    await inTransaction("readwrite", (tx) => {
      const sessions = tx.objectStore(LATEST);
      const known = sessions.get(session.accountId) as IDBRequest<LatestSession | undefined>;
      known.onsuccess = () => {
        if (!known.result || known.result.at <= session.at) sessions.put(session);
      };
      return () => undefined;
    });
  },
};
