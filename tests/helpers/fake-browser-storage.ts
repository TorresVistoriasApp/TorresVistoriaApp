type Row = Record<string, unknown>;
type Stores = Map<string, { keyPath: string; rows: Map<unknown, unknown> }>;

const STORES: Record<string, string> = {
  pending_inspection_updates: "inspectionId",
  pending_photo_uploads: "id",
  local_form_snapshots: "inspectionId",
};

/** Só o que `offlineStoreFor` usa do IndexedDB, com eventos assíncronos. */
export function fakeIndexedDb() {
  const databases = new Map<string, Stores>();
  let failing: (name: string) => boolean = () => false;
  let unavailable = false;
  let gate: Promise<void> | null = null;
  let release: (() => void) | null = null;

  const open = (name: string) => {
    const request: Record<string, unknown> = {};
    void Promise.resolve(gate).then(() => {
      if (unavailable) {
        request.error = new Error("IndexedDB indisponível");
        (request.onerror as () => void)?.();
        return;
      }
      const isNew = !databases.has(name);
      if (isNew) databases.set(name, new Map());
      const stores = databases.get(name)!;
      request.result = {
        objectStoreNames: { contains: (store: string) => stores.has(store) },
        createObjectStore: (store: string, { keyPath }: { keyPath: string }) => void stores.set(store, { keyPath, rows: new Map() }),
        transaction: (_names: string | string[], mode: string) => {
          const failed = failing(name) && mode === "readwrite";
          let aborted = false;
          const tx: Record<string, unknown> = {
            abort() {
              aborted = true;
              queueMicrotask(() => (tx.onabort as () => void)?.());
            },
          };
          const done = (result: unknown) => {
            const done: { result: unknown; onsuccess?: () => void } = { result };
            queueMicrotask(() => done.onsuccess?.());
            return done;
          };
          tx.objectStore = (store: string) => {
            const { keyPath, rows } = stores.get(store)!;
            return {
              put: (row: Row) => done(failed ? undefined : void rows.set(row[keyPath], row)),
              getAll: () => done([...rows.values()]),
              get: (key: unknown) => done(rows.get(key)),
              delete: (key: unknown) => done(failed ? undefined : void rows.delete(key)),
              clear: () => done(failed ? undefined : void rows.clear()),
            };
          };
          setTimeout(() => {
            if (aborted) return;
            if (failed) tx.error = new Error("falha simulada do IndexedDB");
            (tx[failed ? "onerror" : "oncomplete"] as () => void)?.();
          });
          return tx;
        },
        close: () => undefined,
      };
      if (isNew) (request.onupgradeneeded as () => void)?.();
      (request.onsuccess as () => void)?.();
    });
    return request;
  };

  return {
    open,
    databases: async () => [...databases.keys()].map((name) => ({ name, version: 1 })),
    names: () => [...databases.keys()].sort(),
    /** Toda gravação passa a falhar (ou só as dos bancos escolhidos). */
    fail: (value: boolean | ((name: string) => boolean)) => void (failing = typeof value === "function" ? value : () => value),
    /** Nem abrir funciona. */
    unavailable: (value: boolean) => void (unavailable = value),
    /** Aberturas ficam sem resposta até `resume()`. */
    hang: () => void (gate = new Promise((resolve) => (release = resolve))),
    resume() {
      release?.();
      gate = null;
    },
    /** Grava direto no "disco", sem passar pelo código do aplicativo. */
    plant(name: string, rows: Record<string, Row[]>) {
      const stores: Stores = new Map(
        Object.entries(STORES).map(([store, keyPath]) => [store, { keyPath, rows: new Map((rows[store] ?? []).map((row) => [row[keyPath], row])) }]),
      );
      databases.set(name, stores);
    },
    /** Grava um registro direto no "disco", num banco já existente. */
    put(name: string, store: string, row: Row) {
      const { keyPath, rows } = databases.get(name)!.get(store)!;
      rows.set(row[keyPath], row);
    },
    /** Conteúdo do "disco" (`null` = banco inexistente). */
    dump(name: string): Record<string, unknown[]> | null {
      const stores = databases.get(name);
      return stores ? Object.fromEntries([...stores].map(([store, { rows }]) => [store, [...rows.values()]])) : null;
    },
  };
}

export function fakeLocalStorage(data: Map<string, string>) {
  return {
    get length() {
      return data.size;
    },
    key: (index: number) => [...data.keys()][index] ?? null,
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => void data.set(key, value),
    removeItem: (key: string) => void data.delete(key),
  };
}
