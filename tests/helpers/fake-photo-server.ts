type Row = Record<string, unknown>;
type Result = { data: unknown; error: unknown };

/** Falha a aplicar no próximo passo: `lost` grava no servidor, mas a resposta não chega. */
export type Fault = "network" | "lost" | "http500" | "auth" | "hang";
type Step = "upload" | "insert";

const ERRORS = {
  network: { message: "Failed to fetch" },
  lost: { message: "Failed to fetch" },
  http500: { message: "Internal Server Error", statusCode: "500" },
  auth: { message: "JWT expired", code: "PGRST301" },
} as const;

/**
 * Só o que o serviço de fotos usa do cliente Supabase: bucket privado e tabela
 * `inspection_photos`, com chave primária e sem sobrescrita de arquivo, como no real.
 */
export function fakePhotoServer(session: () => unknown) {
  const objects = new Map<string, unknown>();
  const rows = new Map<string, Row>();
  const faults: Array<{ step: Step; fault: Fault }> = [];
  const calls: string[] = [];
  let offline = false;
  /** O que a listagem informa sobre um arquivo do tamanho dado (contrato do Storage: pode ser nulo). */
  let describe: (size: number) => unknown = (size) => ({ size, mimetype: "image/webp" });
  let expired: Row[] = [];
  /** Vistorias que não aceitam mais fotos, como no banco: gatilho de concluída e política de acesso. */
  const refused = new Map<string, "completed" | "gone">();
  const REFUSALS = {
    completed: { code: "P0001", message: "Vistoria concluída não pode ser alterada." },
    gone: { code: "42501", message: 'new row violates row-level security policy for table "inspection_photos"' },
  } as const;

  async function attempt(step: Step, commit: () => Result): Promise<Result> {
    calls.push(step);
    if (offline) return { data: null, error: ERRORS.network };
    const index = faults.findIndex((item) => item.step === step);
    const fault = index < 0 ? null : faults.splice(index, 1)[0]!.fault;
    if (fault === "hang") return new Promise(() => undefined);
    if (fault === null) return commit();
    if (fault === "lost") commit();
    return { data: null, error: ERRORS[fault] };
  }

  const insert = (row: Row) =>
    attempt("insert", () => {
      const id = (row.id as string | undefined) ?? crypto.randomUUID();
      // O gatilho roda antes da chave primária: repetir numa vistoria concluída não devolve 23505.
      const refusal = refused.get(row.inspection_id as string);
      if (refusal) return { data: null, error: REFUSALS[refusal] };
      if (rows.has(id)) return { data: null, error: { code: "23505", message: "duplicate key value violates unique constraint" } };
      const stored = { ...row, id, created_at: new Date().toISOString(), deleted_at: null };
      rows.set(id, stored);
      return { data: stored, error: null };
    });

  function select(table: string) {
    const filters: Array<(row: Row) => boolean> = [];
    const run = async (): Promise<Result> => {
      if (offline) return { data: null, error: ERRORS.network };
      if (table === "inspections") return { data: expired, error: null };
      return { data: [...rows.values()].filter((row) => row.deleted_at === null && filters.every((filter) => filter(row))), error: null };
    };
    const query = {
      eq: (key: string, value: unknown) => (filters.push((row) => row[key] === value), query),
      in: (key: string, values: unknown[]) => (filters.push((row) => values.includes(row[key])), query),
      is: () => query,
      not: () => query,
      lt: () => query,
      order: () => query,
      maybeSingle: async () => {
        const { data, error } = await run();
        return { data: (data as Row[] | null)?.[0] ?? null, error };
      },
      then: (resolve: (result: Result) => unknown, reject: (error: unknown) => unknown) => run().then(resolve, reject),
    };
    return query;
  }

  const db = {
    auth: {
      getSession: async () => ({ data: { session: session() }, error: null }),
      refreshSession: async () => ({ data: {}, error: null }),
    },
    rpc: async (name: string) => (calls.push(`rpc:${name}`), { data: 1, error: null }),
    from: (table: string) => ({
      insert: (row: Row) => ({ select: () => ({ single: () => insert(row) }) }),
      select: () => select(table),
      delete: () => ({
        eq: async (_key: string, id: string) => {
          calls.push(`delete:${table}:${id}`);
          expired = expired.filter((row) => row.id !== id);
          return { data: null, error: null };
        },
      }),
      update: (values: Row) => ({
        eq: async (_key: string, id: string) => {
          const row = rows.get(id);
          if (row) rows.set(id, { ...row, ...values });
          return { data: null, error: null };
        },
      }),
    }),
    storage: {
      from: () => ({
        upload: (path: string, file: unknown) =>
          attempt("upload", () => {
            if (objects.has(path)) return { data: null, error: { statusCode: "409", error: "Duplicate", message: "The resource already exists" } };
            objects.set(path, file);
            return { data: { path }, error: null };
          }),
        list: async (folder: string, { search }: { search: string }) => {
          calls.push("list");
          if (offline) return { data: null, error: ERRORS.network };
          const names = [...objects.keys()].filter((path) => path.slice(0, path.lastIndexOf("/")) === folder).map((path) => path.slice(folder.length + 1));
          return { data: names.filter((name) => name.includes(search)).map((name) => ({ name, metadata: describe((objects.get(`${folder}/${name}`) as Blob).size) })), error: null };
        },
        remove: async (paths: string[]) => {
          calls.push("remove");
          if (offline) return { data: null, error: ERRORS.network };
          paths.forEach((path) => objects.delete(path));
          return { data: [], error: null };
        },
        createSignedUrls: async (paths: string[]) => ({
          data: paths.filter((path) => objects.has(path)).map((path) => ({ path, signedUrl: `https://servidor/${path}` })),
          error: null,
        }),
      }),
    },
  };

  return {
    db, objects, calls,
    /** Concluída em outro aparelho, ou excluída do servidor. */
    refuse: (inspectionId: string, reason: "completed" | "gone") => void refused.set(inspectionId, reason),
    fail: (step: Step, fault: Fault) => void faults.push({ step, fault }),
    describeFiles: (value: (size: number) => unknown) => void (describe = value),
    offline: (value: boolean) => void (offline = value),
    /** Rascunhos vencidos que a consulta de limpeza encontra. */
    expire: (...ids: string[]) => void (expired = ids.map((id) => ({ id }))),
    /** Registros não removidos. */
    rows: () => [...rows.values()].filter((row) => row.deleted_at === null),
  };
}
