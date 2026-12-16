import type { AuthProvider } from "@/config/auth-mode";
import { providerStorageName } from "@/config/provider-storage";
import { withDeadline } from "@/shared/lib/with-deadline";

/**
 * Registro das saídas pedidas e ainda não concluídas, que sobrevive a recarregar a
 * página e a reiniciar o navegador. Fica em DOIS lugares (localStorage e um
 * IndexedDB próprio), que têm cotas e falhas independentes.
 *
 * - `requested`: gravado ANTES de falar com o servidor. Sem ele a saída não começa.
 * - `confirmed`: a sessão acabou; falta apagar os dados. Vale até a limpeza concluir.
 *
 * A conta fica na chave, não no valor: com o valor corrompido ainda se sabe de
 * quem é a limpeza, e ele vale como confirmado.
 *
 * Usado só pelo Supabase. O modo Torres tem outro registro e outras regras: lá, um
 * pedido sem confirmação nunca apaga (`src/app/torres/torres-exit-register.ts`).
 *
 * Concluída a limpeza, a sessão entra na lista de encerradas: se uma resposta
 * atrasada da biblioteca regravar o token dela, ela não volta a ser publicada.
 */
export interface ExitIdentity {
  readonly userId: string;
  readonly sessionId: string | null;
}

export interface SessionExit extends ExitIdentity {
  readonly confirmed: boolean;
  readonly at: number;
}

export interface SessionExitMarks {
  /**
   * `ended`: ids das sessões já encerradas e limpas. `complete: false`: alguma cópia
   * não pôde ser lida, e pode haver mais do que o devolvido. Nunca rejeita.
   */
  read(): Promise<{ exits: SessionExit[]; ended: ReadonlySet<string>; complete: boolean }>;
  /** Lança se nenhuma das cópias puder ser gravada. */
  write(exit: SessionExit): Promise<void>;
  /** Desiste de um pedido não confirmado. Lança se alguma cópia puder ter sobrado. */
  withdraw(userId: string): Promise<void>;
  /** Limpeza concluída. Lança se alguma cópia puder ter sobrado: ela refaria a limpeza sobre dados novos. */
  finish(ended: ExitIdentity): Promise<void>;
}

const MARKS = "marks";
const ENDED = "ended";
const ENDED_LIMIT = 50;
const TIMEOUT_MS = 5_000;

/** As duas fases têm o mesmo tamanho: confirmar não precisa de espaço novo. */
const encode = (exit: SessionExit) => `${exit.confirmed ? "c" : "r"}|${exit.at}|${exit.sessionId ?? ""}`;

function decode(userId: string, value: unknown): SessionExit {
  const parts = typeof value === "string" ? /^([cr])\|(\d+)\|(.*)$/.exec(value) : null;
  if (!parts) return { userId, sessionId: null, confirmed: true, at: 0 };
  return { userId, sessionId: parts[3] || null, confirmed: parts[1] === "c", at: Number(parts[2]) };
}

interface Copy {
  read(): Promise<{ exits: SessionExit[]; ended: string[] }>;
  write(exit: SessionExit): Promise<void>;
  withdraw(userId: string): Promise<void>;
  finish(ended: ExitIdentity): Promise<void>;
}

const localCopy = (KEY_PREFIX: string): Copy => ({
  async read() {
    const exits: SessionExit[] = [];
    for (let index = 0; index < localStorage.length; index += 1) {
      const key = localStorage.key(index);
      if (key?.startsWith(KEY_PREFIX)) exits.push(decode(key.slice(KEY_PREFIX.length), localStorage.getItem(key)));
    }
    return { exits, ended: [] };
  },
  async write(exit) {
    localStorage.setItem(KEY_PREFIX + exit.userId, encode(exit));
  },
  async withdraw(userId) {
    localStorage.removeItem(KEY_PREFIX + userId);
  },
  async finish({ userId }) {
    localStorage.removeItem(KEY_PREFIX + userId);
  },
});

type MarkRow = { userId: string; value: string };
type EndedRow = { sessionId: string; at: number };

/** `run` recebe a transação e devolve como ler o resultado depois de ela concluir. */
function inTransaction<T>(DB_NAME: string, mode: IDBTransactionMode, run: (tx: IDBTransaction) => () => T): Promise<T> {
  return withDeadline(
    TIMEOUT_MS,
    (expired) =>
      new Promise<T>((resolve, reject) => {
        const opening = indexedDB.open(DB_NAME, 1);
        opening.onupgradeneeded = () => {
          opening.result.createObjectStore(MARKS, { keyPath: "userId" });
          opening.result.createObjectStore(ENDED, { keyPath: "sessionId" });
        };
        opening.onerror = () => reject(opening.error ?? new Error("Falha ao abrir IndexedDB"));
        opening.onsuccess = () => {
          const db = opening.result;
          // Quem pediu já desistiu: uma marca gravada agora não teria dono.
          if (expired()) return db.close();
          const tx = db.transaction([MARKS, ENDED], mode);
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

const indexedDbCopy = (DB_NAME: string): Copy => ({
  async read() {
    return inTransaction(DB_NAME, "readonly", (tx) => {
      const marks = tx.objectStore(MARKS).getAll() as IDBRequest<MarkRow[]>;
      const ended = tx.objectStore(ENDED).getAll() as IDBRequest<EndedRow[]>;
      return () => ({
        exits: marks.result.map((row) => decode(row.userId, row.value)),
        ended: ended.result.map((row) => row.sessionId),
      });
    });
  },
  async write(exit) {
    await inTransaction(DB_NAME, "readwrite", (tx) => {
      tx.objectStore(MARKS).put({ userId: exit.userId, value: encode(exit) } satisfies MarkRow);
      return () => undefined;
    });
  },
  async withdraw(userId) {
    await inTransaction(DB_NAME, "readwrite", (tx) => {
      tx.objectStore(MARKS).delete(userId);
      return () => undefined;
    });
  },
  async finish({ userId, sessionId }) {
    await inTransaction(DB_NAME, "readwrite", (tx) => {
      tx.objectStore(MARKS).delete(userId);
      if (sessionId !== null) {
        const ended = tx.objectStore(ENDED);
        ended.put({ sessionId, at: Date.now() } satisfies EndedRow);
        const all = ended.getAll() as IDBRequest<EndedRow[]>;
        all.onsuccess = () => {
          const oldest = all.result.sort((a, b) => b.at - a.at).slice(ENDED_LIMIT);
          for (const row of oldest) ended.delete(row.sessionId);
        };
      }
      return () => undefined;
    });
  },
});

async function onEveryCopy(copies: readonly Copy[], run: (copy: Copy) => Promise<void>): Promise<void> {
  const results = await Promise.allSettled(copies.map(run));
  if (results.some((result) => result.status === "rejected")) {
    throw new Error("Não foi possível concluir o registro da saída neste aparelho.");
  }
}

export function createSessionExitMarks(provider: AuthProvider): SessionExitMarks {
  const copies = [
    localCopy(providerStorageName("torres:session-cleanup-pending:", provider)),
    indexedDbCopy(providerStorageName("torres-session-exit", provider)),
  ];
  return {
    async read() {
      const results = await Promise.allSettled(copies.map((copy) => copy.read()));
      const byUser = new Map<string, SessionExit>();
      const ended = new Set<string>();
      for (const result of results) {
        if (result.status === "rejected") continue;
        for (const id of result.value.ended) ended.add(id);
        for (const exit of result.value.exits) {
          const known = byUser.get(exit.userId);
          if (!known) {
            byUser.set(exit.userId, exit);
            continue;
          }
          // Cópias diferentes: a confirmação de qualquer uma vale, e a sessão sai da que estiver íntegra.
          const recent = exit.at > known.at ? exit : known;
          byUser.set(exit.userId, {
            ...recent,
            sessionId: recent.sessionId ?? exit.sessionId ?? known.sessionId,
            confirmed: exit.confirmed || known.confirmed,
          });
        }
      }
      return { exits: [...byUser.values()], ended, complete: results.every((result) => result.status === "fulfilled") };
    },
    async write(exit) {
      // Basta a primeira: esperar por um IndexedDB travado só atrasaria a saída.
      await Promise.any(copies.map((copy) => copy.write(exit)));
    },
    withdraw: (userId) => onEveryCopy(copies, (copy) => copy.withdraw(userId)),
    finish: (ended) => onEveryCopy(copies, (copy) => copy.finish(ended)),
  };
}
