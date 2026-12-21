import {
  offlineDbName,
  OFFLINE_DB_VERSION,
  OFFLINE_STORES,
} from "@/modules/torres-vistoria/draft/lib/constants";
import { StaleOperationError, type StorageContext } from "@/shared/lib/session-storage";
import {
  isPhotoSyncClaimHeld,
  PHOTO_SYNC_CLAIM_TTL_MS,
} from "@/modules/torres-vistoria/domain/photos/photo-assets";
import type { PhotoCaptureMetadata } from "@/modules/torres-vistoria/domain/photos/types";

export type PendingInspectionUpdate = {
  inspectionId: string;
  payload: Record<string, unknown>;
  updatedAt: string;
};

/** `confirmed`: o servidor confirmou arquivo e registro; o original ainda fica pelo prazo de retenção. */
export type StoredPhotoState = "stored" | "failed" | "confirmed";

/**
 * Foto guardada neste aparelho. Os campos opcionais do fim não existem nos registros
 * gravados antes da persistência imediata: ausentes, valem "guardada, nunca enviada".
 */
export type PendingPhotoUpload = {
  id: string;
  inspectionId: string;
  tenantId: string;
  category: string;
  fileName: string;
  mimeType: string;
  blob: Blob;
  latitude?: number | null;
  longitude?: number | null;
  gpsAccuracy?: number | null;
  uploadedBy?: string | null;
  createdAt: string;
  /** Lock local entre abas do mesmo browser. Não atravessa dispositivos. */
  syncClaimedAt?: string | null;
  /** UUID da foto no servidor (linha e arquivo). Estável: repetir o envio não duplica. */
  photoId?: string;
  accountId?: string | null;
  /** Número e placa na hora da captura: identifica a foto mesmo que a vistoria suma do servidor. */
  inspectionLabel?: string | null;
  /** Posição da categoria na vistoria (`sort_order` no servidor). */
  position?: number | null;
  metadata?: Partial<PhotoCaptureMetadata>;
  state?: StoredPhotoState;
  attempts?: number;
  lastAttemptAt?: string | null;
  lastError?: string | null;
  confirmedAt?: string | null;
  /** O usuário removeu, mas o servidor pode já ter a foto: some da tela e falta apagar lá. */
  removedAt?: string | null;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Ainda há algo a fazer com ela no servidor (enviar ou remover). */
export const isPhotoPending = (photo: PendingPhotoUpload): boolean => photo.state !== "confirmed" || Boolean(photo.removedAt);

export type LocalFormSnapshot = {
  inspectionId: string;
  data: Record<string, unknown>;
  updatedAt: string;
};

function openDb(context: StorageContext): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(offlineDbName(context), OFFLINE_DB_VERSION);

    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(OFFLINE_STORES.inspectionUpdates)) {
        db.createObjectStore(OFFLINE_STORES.inspectionUpdates, { keyPath: "inspectionId" });
      }
      if (!db.objectStoreNames.contains(OFFLINE_STORES.photoUploads)) {
        db.createObjectStore(OFFLINE_STORES.photoUploads, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(OFFLINE_STORES.formSnapshots)) {
        db.createObjectStore(OFFLINE_STORES.formSnapshots, { keyPath: "inspectionId" });
      }
    };

    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error ?? new Error("Falha ao abrir IndexedDB"));
  });
}

/**
 * Sessões encerradas por logout, guardadas no próprio banco da conta, na MESMA
 * transação que apaga os dados. O IndexedDB põe em fila as transações de todas as
 * abas: uma gravação de outra aba acontece antes da limpeza (e é apagada) ou depois
 * (e encontra este registro). Não há intervalo entre conferir e gravar.
 */
const ENDED_SESSIONS_ID = "__sessoes_encerradas__";
/** Mais do que isto, uma aba esquecida ainda é recusada pela sessão guardada no navegador. */
const ENDED_SESSIONS_LIMIT = 50;

type EndedSessions = {
  /** Encerradas, com os dados apagados ou preservados: não gravam mais. */
  ids: string[];
  /** As que já tiveram a limpeza feita: ela não se repete. */
  cleared: string[];
  /**
   * Saídas autorizadas a apagar ESTE espaço (modo Torres), uma entrada por pedido. Sem a
   * entrada, a limpeza daquele pedido não apaga nada. Uma gravação de outra sessão a retira.
   */
  exits?: { id: string; sessionId: string }[];
};

function readEnded(tx: IDBTransaction, then: (ended: EndedSessions) => void): void {
  const request = tx.objectStore(OFFLINE_STORES.formSnapshots).get(ENDED_SESSIONS_ID) as IDBRequest<LocalFormSnapshot | undefined>;
  request.onsuccess = () => then({ ids: [], cleared: [], ...(request.result?.data as Partial<EndedSessions> | undefined) });
}

function writeEnded(tx: IDBTransaction, ended: EndedSessions, sessionId: string | null, { cleared }: { cleared: boolean }): void {
  const add = (list: string[]) => [...new Set([...list, ...(sessionId === null ? [] : [sessionId])])].slice(-ENDED_SESSIONS_LIMIT);
  const next: EndedSessions = { ...ended, ids: add(ended.ids), cleared: cleared ? add(ended.cleared) : ended.cleared };
  if (next.ids.length === 0 && next.exits === undefined) return;
  tx.objectStore(OFFLINE_STORES.formSnapshots).put({
    inspectionId: ENDED_SESSIONS_ID,
    data: next,
    updatedAt: new Date().toISOString(),
  } satisfies LocalFormSnapshot);
}

/** Trabalho desta sessão não pode ser alcançado por uma saída pedida em outra. */
function withoutForeignExits(context: StorageContext, ended: EndedSessions): EndedSessions {
  const exits = ended.exits?.filter((exit) => exit.sessionId === context.sessionId);
  return exits?.length === ended.exits?.length ? ended : { ...ended, exits };
}

/** Sem identificar a sessão não há como confirmar que ela continua: recusa. */
const sessionEnded = (context: StorageContext, { ids }: EndedSessions) => context.sessionId === null || ids.includes(context.sessionId);

/**
 * Executa `fn` numa transação de gravação, só se a sessão do contexto continua.
 * `fn` informa o resultado por `done`; ele só é entregue depois de a transação concluir.
 */
async function guardedWrite<T = void>(
  context: StorageContext,
  storeName: string,
  fn: (store: IDBObjectStore, done: (result: T) => void) => void,
  options?: IDBTransactionOptions,
): Promise<T> {
  context.assertCurrent();
  const db = await openDb(context);
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction([...new Set([storeName, OFFLINE_STORES.formSnapshots])], "readwrite", options);
    let result: T;
    let stale = false;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error ?? new Error("Erro na transação IndexedDB"));
    tx.onabort = () => reject(stale ? new StaleOperationError() : (tx.error ?? new Error("Transação IndexedDB interrompida")));
    readEnded(tx, (ended) => {
      stale = sessionEnded(context, ended) || !context.isCurrent();
      if (stale) return tx.abort();
      const own = withoutForeignExits(context, ended);
      if (own !== ended) writeEnded(tx, own, null, { cleared: false });
      fn(tx.objectStore(storeName), (value) => (result = value));
    });
  });
}

/** Altera só o registro de sessões do espaço, numa transação. `endedSession` passa a constar como encerrada. */
async function updateEnded(context: StorageContext, endedSession: string | null, change: (ended: EndedSessions) => EndedSessions = (ended) => ended): Promise<void> {
  const db = await openDb(context);
  await new Promise<void>((resolve, reject) => {
    // Abrir o banco é assíncrono: quem pediu pode ter desistido.
    context.assertCurrent();
    const tx = db.transaction(OFFLINE_STORES.formSnapshots, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error("Erro na transação IndexedDB"));
    tx.onabort = () => reject(tx.error ?? new Error("Transação IndexedDB interrompida"));
    readEnded(tx, (ended) => writeEnded(tx, change(ended), endedSession, { cleared: false }));
  });
}

/**
 * Leituras e ajustes de registro próprio. `ownRecord`: só ajusta um registro que a operação já possuía (ex.: retirar da
 * fila o que acabou de ser enviado). Vale depois do fim da sessão, porque o nome
 * do banco é sempre o da conta de origem; sem isso o item seria enviado de novo.
 */
function runTransaction<T>(
  context: StorageContext,
  storeName: string,
  mode: IDBTransactionMode,
  fn: (store: IDBObjectStore) => IDBRequest<T> | void,
  { ownRecord = false }: { ownRecord?: boolean } = {},
): Promise<T | void> {
  return openDb(context).then(
    (db) =>
      new Promise<T | void>((resolve, reject) => {
        // Abrir o banco é assíncrono: a sessão pode ter mudado no meio.
        if (!ownRecord) context.assertCurrent();
        const tx = db.transaction(storeName, mode);
        const store = tx.objectStore(storeName);
        const request = fn(store);

        tx.oncomplete = () => {
          // Resposta atrasada: os dados não podem seguir para uma operação já encerrada.
          if (!ownRecord && !context.isCurrent()) {
            reject(new StaleOperationError());
            return;
          }
          if (request && "result" in request) {
            resolve((request as IDBRequest<T>).result);
          } else {
            resolve();
          }
        };
        tx.onerror = () => reject(tx.error ?? new Error("Erro na transação IndexedDB"));
        // Aborto (disco cheio, por exemplo) não dispara `onerror`: sem isto a espera seria infinita.
        tx.onabort = () => reject(tx.error ?? new Error("Transação IndexedDB interrompida"));
      }),
  );
}

/**
 * Ajusta uma foto que ainda está no aparelho (`null` a apaga) e devolve como ela ficou.
 * Vale depois do fim da sessão, como `ownRecord`: nunca recria o que o logout apagou.
 */
async function updatePhoto(
  context: StorageContext,
  id: string,
  change: (photo: PendingPhotoUpload) => PendingPhotoUpload | null,
): Promise<PendingPhotoUpload | null> {
  const db = await openDb(context);
  return new Promise((resolve, reject) => {
    const tx = db.transaction(OFFLINE_STORES.photoUploads, "readwrite");
    let result: PendingPhotoUpload | null = null;
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error ?? new Error("Erro na transação IndexedDB"));
    tx.onabort = () => reject(tx.error ?? new Error("Transação IndexedDB interrompida"));
    const store = tx.objectStore(OFFLINE_STORES.photoUploads);
    const current = store.get(id) as IDBRequest<PendingPhotoUpload | undefined>;
    current.onsuccess = () => {
      if (!current.result) return;
      result = change(current.result);
      if (result === null) store.delete(id);
      else store.put(result);
    };
  });
}

export type LocalWorkSummary = {
  updates: number;
  photos: number;
  drafts: number;
  /** Última alteração guardada (ISO). `null`: sem registros, ou nenhum com data legível. */
  lastActivityAt: string | null;
};

type LocalRows = { updates: PendingInspectionUpdate[]; photos: PendingPhotoUpload[]; drafts: LocalFormSnapshot[] };

function readRows(tx: IDBTransaction, then: (rows: LocalRows) => void): void {
  const updates = tx.objectStore(OFFLINE_STORES.inspectionUpdates).getAll() as IDBRequest<PendingInspectionUpdate[]>;
  const photos = tx.objectStore(OFFLINE_STORES.photoUploads).getAll() as IDBRequest<PendingPhotoUpload[]>;
  const drafts = tx.objectStore(OFFLINE_STORES.formSnapshots).getAll() as IDBRequest<LocalFormSnapshot[]>;
  // As três são atendidas na ordem em que foram pedidas.
  drafts.onsuccess = () =>
    then({ updates: updates.result, photos: photos.result, drafts: drafts.result.filter((row) => row.inspectionId !== ENDED_SESSIONS_ID) });
}

function summarize({ updates, photos: stored, drafts }: LocalRows): LocalWorkSummary {
  // Cópia de foto já confirmada pelo servidor não é trabalho por enviar.
  const photos = stored.filter(isPhotoPending);
  const times = [...updates.map((row) => row.updatedAt), ...photos.map((row) => row.createdAt), ...drafts.map((row) => row.updatedAt)]
    .map((date) => Date.parse(date))
    .filter(Number.isFinite);
  return {
    updates: updates.length,
    photos: photos.length,
    drafts: drafts.length,
    lastActivityAt: times.length > 0 ? new Date(Math.max(...times)).toISOString() : null,
  };
}

export type OfflineStore = ReturnType<typeof offlineStoreFor>;

/**
 * Armazenamento offline da conta do contexto. Depois que a sessão muda, leituras
 * e gravações lançam `StaleOperationError`.
 */
export function offlineStoreFor(context: StorageContext) {
  return {
    async saveInspectionUpdate(entry: PendingInspectionUpdate): Promise<void> {
      await guardedWrite(context, OFFLINE_STORES.inspectionUpdates, (store) => {
        store.put(entry);
      });
    },

    async getInspectionUpdate(inspectionId: string): Promise<PendingInspectionUpdate | null> {
      const result = await runTransaction<PendingInspectionUpdate>(
        context,
        OFFLINE_STORES.inspectionUpdates,
        "readonly",
        (store) => store.get(inspectionId),
      );
      return (result as PendingInspectionUpdate | undefined) ?? null;
    },

    async listInspectionUpdates(): Promise<PendingInspectionUpdate[]> {
      const result = await runTransaction<PendingInspectionUpdate[]>(
        context,
        OFFLINE_STORES.inspectionUpdates,
        "readonly",
        (store) => store.getAll(),
      );
      return (result as PendingInspectionUpdate[] | undefined) ?? [];
    },

    /** `sent`: versão enviada; uma alteração mais nova da mesma vistoria continua na fila. */
    async removeInspectionUpdate(inspectionId: string, sent?: { updatedAt: string }): Promise<void> {
      if (!sent) {
        await guardedWrite(context, OFFLINE_STORES.inspectionUpdates, (store) => {
          store.delete(inspectionId);
        });
        return;
      }
      await runTransaction(
        context,
        OFFLINE_STORES.inspectionUpdates,
        "readwrite",
        (store) => {
          const current = store.get(inspectionId) as IDBRequest<PendingInspectionUpdate | undefined>;
          current.onsuccess = () => {
            if (current.result?.updatedAt === sent.updatedAt) store.delete(inspectionId);
          };
        },
        { ownRecord: true },
      );
    },

    /**
     * Guarda a foto. Só resolve com a transação concluída no disco (`strict`): por padrão
     * o navegador avisa antes de descarregar, e a foto se perderia numa queda de energia.
     * Repetir com o mesmo id não sobrescreve o que já foi guardado (nem o estado do envio).
     */
    async queuePhotoUpload(entry: PendingPhotoUpload): Promise<void> {
      await guardedWrite(
        context,
        OFFLINE_STORES.photoUploads,
        (store) => {
          const existing = store.get(entry.id);
          existing.onsuccess = () => {
            if (existing.result === undefined) store.put(entry);
          };
        },
        { durability: "strict" },
      );
    },

    async listPhotoUploads(): Promise<PendingPhotoUpload[]> {
      const result = await runTransaction<PendingPhotoUpload[]>(
        context,
        OFFLINE_STORES.photoUploads,
        "readonly",
        (store) => store.getAll(),
      );
      return (result as PendingPhotoUpload[] | undefined) ?? [];
    },

    async removePhotoUpload(id: string): Promise<void> {
      await runTransaction(
        context,
        OFFLINE_STORES.photoUploads,
        "readwrite",
        (store) => {
          store.delete(id);
        },
        { ownRecord: true },
      );
    },

    /**
     * Reserva o item na IndexedDB (transação única). Duas abas no mesmo origin
     * não processam o mesmo id ao mesmo tempo. Dispositivos distintos não compartilham IDB.
     * `steal`: ignora a reserva (a página que a fez pode ter sido fechada). Não duplica: o UUID é o mesmo.
     */
    async tryClaimPhotoUpload(id: string, now = new Date(), { steal = false } = {}): Promise<PendingPhotoUpload | null> {
      return guardedWrite<PendingPhotoUpload | null>(context, OFFLINE_STORES.photoUploads, (store, done) => {
        done(null);
        const getReq = store.get(id) as IDBRequest<PendingPhotoUpload | undefined>;
        getReq.onsuccess = () => {
          const entry = getReq.result;
          if (!entry || entry.state === "confirmed" || entry.removedAt) return;
          if (!steal && isPhotoSyncClaimHeld(entry.syncClaimedAt, now.getTime(), PHOTO_SYNC_CLAIM_TTL_MS)) return;
          const claimed: PendingPhotoUpload = {
            ...entry,
            // Gravado ANTES do envio: se a página morrer no meio, a repetição usa o mesmo UUID.
            photoId: entry.photoId ?? (UUID.test(entry.id) ? entry.id : crypto.randomUUID()),
            attempts: (entry.attempts ?? 0) + 1,
            lastAttemptAt: now.toISOString(),
            syncClaimedAt: now.toISOString(),
          };
          store.put(claimed);
          done(claimed);
        };
      });
    },

    /** Só altera a foto que ainda está na fila: vale depois do fim da sessão. */
    async releasePhotoUploadClaim(id: string): Promise<void> {
      await updatePhoto(context, id, (photo) => ({ ...photo, syncClaimedAt: null }));
    },

    /** O envio falhou: a foto e o arquivo original continuam aqui, com o motivo. */
    async failPhotoUpload(id: string, message: string): Promise<PendingPhotoUpload | null> {
      return updatePhoto(context, id, (photo) =>
        photo.state === "confirmed" ? photo : { ...photo, state: "failed", lastError: message, syncClaimedAt: null },
      );
    },

    /** O servidor confirmou. O original fica até `purgeConfirmedPhotos`. `null`: já não estava aqui. */
    async confirmPhotoUpload(id: string, now = new Date()): Promise<PendingPhotoUpload | null> {
      return updatePhoto(context, id, (photo) => ({
        ...photo, state: "confirmed", confirmedAt: now.toISOString(), lastError: null, syncClaimedAt: null,
      }));
    },

    /**
     * Remoção pedida pelo usuário, só desta foto. Nunca enviada: apaga (`null`). Se algum
     * envio começou, o servidor pode tê-la: fica marcada até ser removida também lá.
     */
    async requestPhotoRemoval(id: string, now = new Date()): Promise<PendingPhotoUpload | null> {
      return guardedWrite<PendingPhotoUpload | null>(context, OFFLINE_STORES.photoUploads, (store, done) => {
        done(null);
        const current = store.get(id) as IDBRequest<PendingPhotoUpload | undefined>;
        current.onsuccess = () => {
          const photo = current.result;
          if (!photo) return;
          if (!photo.attempts) return void store.delete(id);
          const removed = { ...photo, removedAt: now.toISOString() };
          store.put(removed);
          done(removed);
        };
      });
    },

    /** Única limpeza automática de fotos: confirmadas pelo servidor antes de `before`. Pendente nunca sai. */
    async purgeConfirmedPhotos(before: Date): Promise<void> {
      await guardedWrite(context, OFFLINE_STORES.photoUploads, (store) => {
        const all = store.getAll() as IDBRequest<PendingPhotoUpload[]>;
        all.onsuccess = () => {
          for (const photo of all.result) {
            const confirmedAt = Date.parse(photo.confirmedAt ?? "");
            if (!isPhotoPending(photo) && confirmedAt <= before.getTime()) store.delete(photo.id);
          }
        };
      });
    },

    async saveFormSnapshot(entry: LocalFormSnapshot): Promise<void> {
      await guardedWrite(context, OFFLINE_STORES.formSnapshots, (store) => {
        store.put(entry);
      });
    },

    async getFormSnapshot(inspectionId: string): Promise<LocalFormSnapshot | null> {
      const result = await runTransaction<LocalFormSnapshot>(
        context,
        OFFLINE_STORES.formSnapshots,
        "readonly",
        (store) => store.get(inspectionId),
      );
      return (result as LocalFormSnapshot | undefined) ?? null;
    },

    async removeFormSnapshot(inspectionId: string): Promise<void> {
      await guardedWrite(context, OFFLINE_STORES.formSnapshots, (store) => {
        store.delete(inspectionId);
      });
    },

    async countPending(): Promise<number> {
      const [updates, photos] = await Promise.all([
        this.listInspectionUpdates(),
        this.listPhotoUploads(),
      ]);
      return updates.length + photos.filter(isPhotoPending).length;
    },

    /** Só contagens e a data da última alteração: nenhum conteúdo sai daqui. */
    async summary(): Promise<LocalWorkSummary> {
      const db = await openDb(context);
      const rows = await new Promise<LocalRows>((resolve, reject) => {
        context.assertCurrent();
        const tx = db.transaction(Object.values(OFFLINE_STORES), "readonly");
        tx.onerror = () => reject(tx.error ?? new Error("Erro na transação IndexedDB"));
        tx.onabort = tx.onerror;
        readRows(tx, resolve);
      });
      return summarize(rows);
    },

    /**
     * Descarte confirmado pelo usuário: apaga o que ele VIU. Se algo mudou desde então
     * (`lastActivityAt` diferente), ou se a sessão acabou, nada é apagado. `false`: mudou.
     */
    async discard(seen: { lastActivityAt: string | null }): Promise<boolean> {
      context.assertCurrent();
      const db = await openDb(context);
      return new Promise<boolean>((resolve, reject) => {
        const tx = db.transaction(Object.values(OFFLINE_STORES), "readwrite");
        let discarded = false;
        let stale = false;
        tx.oncomplete = () => resolve(discarded);
        tx.onerror = () => reject(tx.error ?? new Error("Erro na transação IndexedDB"));
        tx.onabort = () => reject(stale ? new StaleOperationError() : (tx.error ?? new Error("Transação IndexedDB interrompida")));
        readEnded(tx, (ended) => {
          stale = sessionEnded(context, ended) || !context.isCurrent();
          if (stale) return tx.abort();
          readRows(tx, (rows) => {
            if (summarize(rows).lastActivityAt !== seen.lastActivityAt) return;
            for (const name of Object.values(OFFLINE_STORES)) tx.objectStore(name).clear();
            writeEnded(tx, withoutForeignExits(context, ended), null, { cleared: false });
            discarded = true;
          });
        });
      });
    },

    /** Lança se a sessão do contexto foi encerrada por logout em qualquer aba. */
    async assertSessionOpen(): Promise<void> {
      const db = await openDb(context);
      const ended = await new Promise<EndedSessions>((resolve, reject) => {
        const tx = db.transaction(OFFLINE_STORES.formSnapshots, "readonly");
        tx.onerror = () => reject(tx.error ?? new Error("Erro na transação IndexedDB"));
        tx.onabort = tx.onerror;
        readEnded(tx, resolve);
      });
      if (sessionEnded(context, ended)) throw new StaleOperationError();
      context.assertCurrent();
    },

    /**
     * Registra a sessão como encerrada SEM apagar nada: rascunhos e filas ficam para a
     * próxima sessão da mesma conta neste espaço, e nenhuma aba ainda na sessão antiga
     * grava mais aqui.
     */
    async endSession(): Promise<void> {
      await updateEnded(context, context.sessionId);
    },

    /** A saída `exitId`, pedida na sessão do contexto, passa a poder apagar este espaço. */
    async authorizeExit(exitId: string): Promise<void> {
      const { sessionId } = context;
      if (sessionId === null) throw new StaleOperationError();
      await updateEnded(context, null, (ended) => ({ ...ended, exits: [...(ended.exits ?? []), { id: exitId, sessionId }] }));
    },

    /**
     * A saída `exitId` não pode mais apagar este espaço: não foi aceita, ou a conta entrou
     * de novo (`endSession`: a sessão que a pediu também não grava mais).
     */
    async revokeExit(exitId: string, { endSession = false }: { endSession?: boolean } = {}): Promise<void> {
      await updateEnded(context, endSession ? context.sessionId : null, (ended) => ({ ...ended, exits: ended.exits?.filter((exit) => exit.id !== exitId) }));
    },

    /**
     * Saída confirmada: apaga, só se a autorização DESTE pedido ainda está no espaço. Ela é
     * conferida e consumida na transação que apaga, então repetir, ou chegar depois de a
     * conta entrar de novo, não apaga nada. `onAuthorized` roda dentro da transação.
     */
    async clearForExit(exitId: string, onAuthorized: () => void): Promise<void> {
      const db = await openDb(context);
      await new Promise<void>((resolve, reject) => {
        context.assertCurrent();
        const tx = db.transaction(Object.values(OFFLINE_STORES), "readwrite");
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Erro na transação IndexedDB"));
        tx.onabort = () => reject(tx.error ?? new Error("Transação IndexedDB interrompida"));
        readEnded(tx, (ended) => {
          if (!ended.exits?.some((exit) => exit.id === exitId)) return;
          for (const name of Object.values(OFFLINE_STORES)) tx.objectStore(name).clear();
          writeEnded(tx, { ...ended, exits: ended.exits.filter((exit) => exit.id !== exitId) }, context.sessionId, { cleared: false });
          onAuthorized();
        });
      });
    },

    /**
     * Apaga rascunhos e filas locais e registra a sessão como encerrada, numa
     * transação só — chamado no logout (LGPD / troca de conta). Se outra aba já
     * limpou esta sessão, não apaga de novo: o que houver é de um login mais novo.
     */
    async clearAll(): Promise<void> {
      const db = await openDb(context);
      await new Promise<void>((resolve, reject) => {
        // Abrir o banco é assíncrono: quem pediu a limpeza pode ter desistido.
        context.assertCurrent();
        const tx = db.transaction(Object.values(OFFLINE_STORES), "readwrite");
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error ?? new Error("Erro na transação IndexedDB"));
        tx.onabort = () => reject(tx.error ?? new Error("Transação IndexedDB interrompida"));
        readEnded(tx, (ended) => {
          const { sessionId } = context;
          if (sessionId !== null && ended.cleared.includes(sessionId)) return;
          for (const name of Object.values(OFFLINE_STORES)) tx.objectStore(name).clear();
          writeEnded(tx, ended, sessionId, { cleared: true });
        });
      });
    },
  };
}
