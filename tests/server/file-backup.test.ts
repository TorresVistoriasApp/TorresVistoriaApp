import { createHash, randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { BACKUP_MANIFESTS_PREFIX, BACKUP_OBJECTS_PREFIX, createFileBackupStore } from "../../server/src/infra/backup/file-backup-store.ts";
import { createJobLogger } from "../../server/src/infra/logging/job-logger.ts";
import { runFileBackup, verifyFileBackup } from "../../server/src/infra/backup/file-backup.ts";
import { BackupCipherError, decryptBackup, encryptBackup, type BackupKeyRing } from "../../server/src/infra/backup/file-cipher.ts";
import { PhotoStorageError } from "../../server/src/infra/storage/photo-storage.ts";
import { createObjectStore, type ObjectStore } from "../../server/src/infra/storage/r2-photo-storage.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { checkFiles, RECOVERY_EMISSIONS_SQL, RECOVERY_LAUDOS_SQL, RECOVERY_PHOTOS_SQL, restoreMissingFiles, type RecoveryClient } from "../../server/src/modules/vistoria/recovery/file-recovery.ts";

const ring = (...versions: number[]): BackupKeyRing => ({ activeVersion: versions.at(-1)!, keys: new Map(versions.map((version) => [version, new Secret(Buffer.alloc(32, version))])) });
const sha = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const tenant = randomUUID();
const keyOf = (kind: "photos" | "laudos", id = randomUUID()) => `tenants/${tenant}/inspections/${randomUUID()}/${kind}/${id}${kind === "laudos" ? ".pdf" : ""}`;

/** Bucket em memória, com a mesma recusa de sobrescrita do cliente real. */
function bucket(initial: Record<string, Buffer> = {}) {
  const objects = new Map(Object.entries(initial));
  const failing = new Set<string>();
  const store: ObjectStore = {
    put: async (key, body) => {
      if (failing.has("put")) throw new PhotoStorageError("unavailable");
      if (objects.has(key)) throw new PhotoStorageError("rejected", 412);
      objects.set(key, body);
    },
    get: async (key) => {
      if (failing.has("get")) throw new PhotoStorageError("unavailable");
      const body = objects.get(key);
      if (!body) throw new PhotoStorageError("not_found", 404);
      return body;
    },
    delete: async () => {
      throw new Error("o backup nunca apaga");
    },
    list: async (prefix) => {
      if (failing.has("list")) throw new PhotoStorageError("unavailable");
      return [...objects].filter(([key]) => key.startsWith(prefix)).map(([key, body]) => ({ key, size: body.length }));
    },
  };
  return { objects, failing, store };
}
const quiet = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

function world(files = 3) {
  const source = bucket(Object.fromEntries(Array.from({ length: files }, (_, i) => [keyOf(i % 2 ? "laudos" : "photos"), randomBytes(200 + i)])));
  const target = bucket();
  const clock = { now: new Date("2026-12-28T12:00:00Z") };
  const backup = (keys = ring(1)) => createFileBackupStore(target.store, keys, () => clock.now);
  const run = () => runFileBackup({ source: source.store, backup: backup(), logger: quiet(), now: () => clock.now });
  const verify = (all = true, keys = ring(1)) => verifyFileBackup({ backup: backup(keys), logger: quiet(), all, now: () => clock.now });
  return { source, target, clock, backup, run, verify, later: (ms: number) => { clock.now = new Date(clock.now.getTime() + ms); } };
}

describe("cifra", () => {
  it("abre só com a chave, o nome e o conteúdo certos", () => {
    const plain = randomBytes(1_000);
    const stored = encryptBackup(ring(1, 2), "a", plain);
    expect(decryptBackup(ring(1, 2, 3), "a", stored)).toEqual(plain);
    expect(stored.includes(plain.subarray(0, 16))).toBe(false);
    expect(() => decryptBackup(ring(1), "a", stored)).toThrow(expect.objectContaining({ code: "key_missing" }));
    expect(() => decryptBackup(ring(2), "b", stored)).toThrow(expect.objectContaining({ code: "corrupt" }));
    for (const position of [0, 5, 10, 500, stored.length - 1]) {
      const changed = Buffer.from(stored);
      changed[position]! ^= 1;
      expect(() => decryptBackup(ring(1, 2), "a", changed)).toThrow(BackupCipherError);
    }
    expect(() => decryptBackup(ring(1, 2), "a", stored.subarray(0, 20))).toThrow(expect.objectContaining({ code: "corrupt" }));
  });
});

describe("cópia dos arquivos", () => {
  it("copia tudo cifrado, registra no manifesto e não repete", async () => {
    const w = world();
    expect(await w.run()).toMatchObject({ status: "completed", sourceFiles: 3, copied: 3 });
    for (const [key, body] of w.source.objects) {
      expect(await w.backup().read(key)).toEqual(body);
      expect((await w.backup().loadManifest()).entries.get(key)).toEqual({ key, size: body.length, sha256: sha(body), copiedAt: w.clock.now.toISOString() });
    }
    const before = w.target.objects.size;
    expect(await w.run()).toMatchObject({ status: "completed", copied: 0 });
    expect(w.target.objects.size).toBe(before);
  });

  it("falha no meio: registra o que copiou e completa na execução seguinte", async () => {
    const w = world(4);
    const get = w.source.store.get;
    let calls = 0;
    w.source.store.get = (key) => (++calls === 2 ? Promise.reject(new PhotoStorageError("unavailable")) : get(key));
    expect(await w.run()).toMatchObject({ status: "incomplete", reason: "copy_failed", copied: 3, failures: 1 });
    expect(await w.run()).toMatchObject({ status: "completed", copied: 1 });
  });

  it("gravado sem registro no manifesto: confere e adota, sem copiar de novo", async () => {
    const w = world(1);
    const [[key, body]] = [...w.source.objects] as [[string, Buffer]];
    await w.backup().add(key, body);
    expect(await w.run()).toMatchObject({ status: "completed", copied: 0 });
    expect((await w.backup().loadManifest()).entries.has(key)).toBe(true);
    const other = world(1);
    await other.backup().add([...other.source.objects.keys()][0]!, Buffer.from("outro"));
    expect(await other.run()).toMatchObject({ status: "incomplete", reason: "content_mismatch", mismatched: 1 });
  });

  it("original alterado não substitui a cópia boa", async () => {
    const w = world(2);
    await w.run();
    const [key, body] = [...w.source.objects][0]!;
    w.source.objects.set(key, Buffer.concat([body, Buffer.from("x")]));
    expect(await w.run()).toMatchObject({ reason: "content_mismatch", copied: 0 });
    expect(await w.backup().read(key)).toEqual(body);
  });

  it("exclusão no destino é acusada e reposta; exclusão no principal não chega ao destino", async () => {
    const w = world(4);
    await w.run();
    const [lost, removed] = [...w.source.objects.keys()] as [string, string];
    w.target.objects.delete(BACKUP_OBJECTS_PREFIX + lost);
    expect(await w.verify()).toMatchObject({ status: "incomplete", reason: "missing", missing: 1 });
    w.source.objects.delete(removed);
    expect(await w.run()).toMatchObject({ reason: "backup_objects_were_missing", restoredInBackup: 1, onlyInBackup: 1 });
    expect(await w.run()).toMatchObject({ status: "completed", onlyInBackup: 1 });
    expect(await w.backup().read(removed)).toBeInstanceOf(Buffer);
  });

  it("principal vazio ou fora do ar: nunca conclui em silêncio", async () => {
    const w = world(4);
    await w.run();
    w.source.failing.add("list");
    expect(await w.run()).toMatchObject({ status: "incomplete", reason: "unavailable" });
    w.source.failing.clear();
    w.source.objects.clear();
    expect(await w.run()).toMatchObject({ status: "incomplete", reason: "source_shrunk" });
  });

  it("manifesto: um completo por dia, lido junto com os incrementos; adulterado, para tudo", async () => {
    const w = world(2);
    await w.run();
    w.later(60_000);
    w.source.objects.set(keyOf("photos"), randomBytes(50));
    await w.run();
    const names = [...w.target.objects.keys()].filter((name) => name.startsWith(BACKUP_MANIFESTS_PREFIX));
    expect(names.map((name) => /-(full|delta)-/.exec(name)![1]).sort()).toEqual(["delta", "delta", "full"]);
    expect((await w.backup().loadManifest()).entries.size).toBe(3);
    w.later(86_400_000);
    await w.run();
    expect([...w.target.objects.keys()].filter((name) => name.includes("-full-"))).toHaveLength(2);
    const last = [...w.target.objects.keys()].findLast((name) => name.includes("-full-"))!;
    w.target.objects.set(last, randomBytes(100));
    expect(await w.run()).toMatchObject({ status: "incomplete", reason: "corrupt" });
    expect(await w.verify()).toMatchObject({ status: "incomplete", reason: "corrupt" });
  });

  it("verificação: acusa adulteração e chave ausente, e cobre tudo em 30 dias", async () => {
    const w = world(40);
    await w.run();
    expect(await w.verify()).toMatchObject({ status: "completed", verified: 40 });
    expect(await w.verify(true, ring(2))).toMatchObject({ status: "incomplete", reason: "key_missing" });
    let seen = 0;
    for (let day = 0; day < 30; day += 1) {
      seen += (await w.verify(false)).verified;
      w.later(86_400_000);
    }
    expect(seen).toBe(40);
    const name = BACKUP_OBJECTS_PREFIX + [...w.source.objects.keys()][0]!;
    const body = Buffer.from(w.target.objects.get(name)!);
    body[60]! ^= 1;
    w.target.objects.set(name, body);
    expect(await w.verify()).toMatchObject({ status: "incomplete", reason: "corrupt", corrupt: 1, verified: 39 });
  });

  it("parada pedida e nomes fora do formato", async () => {
    const w = world(3);
    w.source.objects.set("tenants/estranho", Buffer.from("x"));
    expect(await runFileBackup({ source: w.source.store, backup: w.backup(), logger: quiet(), stopRequested: () => true })).toMatchObject({ status: "incomplete", reason: "interrupted", copied: 0 });
    expect(await w.run()).toMatchObject({ status: "completed", copied: 3, ignored: 1 });
  });
});

describe("listagem S3", () => {
  const config = { endpoint: "https://s3.exemplo.test", bucket: "copia", accessKeyId: new Secret("id"), secretAccessKey: new Secret("segredo"), region: "auto", timeoutMs: 1_000 };
  const page = (body: string, truncated: boolean, token = "") => `<?xml version="1.0"?><ListBucketResult><IsTruncated>${truncated}</IsTruncated>${body}${token && `<NextContinuationToken>${token}</NextContinuationToken>`}</ListBucketResult>`;
  const entry = (key: string, size: number) => `<Contents><Key>${key}</Key><Size>${size}</Size></Contents>`;
  const respond = (...bodies: string[]) => vi.fn(async (_url: unknown) => new Response(bodies.shift(), { status: 200, headers: { "content-type": "application/xml" } }));

  it("segue as páginas e decodifica os nomes", async () => {
    const fetch = respond(page(entry("a&amp;b", 1), true, "t/1=="), page(entry("c", 2), false));
    expect(await createObjectStore({ config, fetch: fetch as never }).list("p/")).toEqual([{ key: "a&b", size: 1 }, { key: "c", size: 2 }]);
    expect(String(fetch.mock.calls[1]![0])).toContain("continuation-token=t%2F1%3D%3D");
  });

  it.each([
    ["cortada", page(entry("a", 1), false).slice(0, -5)],
    ["sem continuação", page(entry("a", 1), true)],
    ["objeto sem tamanho", page("<Contents><Key>a</Key></Contents>", false)],
    ["outro documento", "<html></html>"],
  ])("resposta %s é erro, nunca lista parcial", async (_name, body) => {
    await expect(createObjectStore({ config, fetch: respond(body) as never }).list("")).rejects.toMatchObject({ code: "rejected" });
  });
});

describe("recuperação", () => {
  interface Row { id: string; object_key: string; body?: Buffer; stored?: boolean; deleted?: boolean; purged?: boolean; state?: string }
  function database(photos: Row[], laudos: Row[], emissions: Row[]) {
    const statements: string[] = [];
    const file = (row: Row) => ({ size_bytes: row.body?.length ?? 1, sha256: sha(row.body ?? Buffer.alloc(1)), stored: true, deleted: false, purged: false, ...row });
    const client: RecoveryClient = {
      query: async (text: string) => {
        statements.push(text);
        const rows = text.includes("tenancy.tenants") ? [{ id: tenant }] : text === RECOVERY_PHOTOS_SQL ? photos.map(file) : text === RECOVERY_LAUDOS_SQL ? laudos.map(file) : text === RECOVERY_EMISSIONS_SQL ? emissions : [];
        return { rows: rows as never[] };
      },
    };
    return { client, statements };
  }
  const row = (kind: "photos" | "laudos", extra: Partial<Row> = {}): Row => { const id = randomUUID(); return { id, object_key: keyOf(kind, id), body: randomBytes(100), ...extra }; };
  const emissionOf = (laudo: Row, state = "confirmed"): Row => ({ id: laudo.id, object_key: laudo.object_key, state });
  async function backupOf(...rows: Row[]) {
    const target = bucket();
    const store = createFileBackupStore(target.store, ring(1));
    for (const item of rows) await store.add(item.object_key, item.body!);
    return { target, store };
  }

  it("traz só o que o banco espera; foto já removida não volta; repetir não grava", async () => {
    const [photo, removed, laudo, orphan, never] = [row("photos"), row("photos", { deleted: true }), row("laudos"), row("laudos"), row("laudos")];
    const db = database([photo, removed], [laudo], [emissionOf(laudo), emissionOf(orphan, "orphaned"), emissionOf(never, "pending")]);
    const { store } = await backupOf(photo, removed, laudo, orphan);
    const main = bucket();
    const deps = { client: db.client, storage: main.store, backup: store, logger: quiet() };
    expect(await restoreMissingFiles(deps)).toMatchObject({ status: "completed", expected: 4, restored: 3, notInBackup: 0 });
    expect([...main.objects.keys()].sort()).toEqual([photo, laudo, orphan].map((item) => item.object_key).sort());
    expect(await restoreMissingFiles(deps)).toMatchObject({ status: "completed", restored: 0, alreadyPresent: 3 });
    expect(db.statements.filter((sql) => /insert|update|delete /i.test(sql))).toEqual([]);
  });

  it("cópia que não confere com o banco ou não existe: não grava e acusa", async () => {
    const [wrong, absent] = [row("laudos"), row("photos")];
    const { store } = await backupOf({ ...wrong, body: randomBytes(100) });
    const main = bucket();
    const logger = quiet();
    expect(await restoreMissingFiles({ client: database([absent], [wrong], []).client, storage: main.store, backup: store, logger })).toMatchObject({ status: "incomplete", rejected: 1, notInBackup: 1 });
    expect(main.objects.size).toBe(0);
    expect(JSON.stringify(logger.error.mock.calls)).toContain(wrong.id);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain("tenants/");
  });

  it("classifica cada divergência, sem apagar nada", async () => {
    const [good, noPdf, changed, photo, noPhoto, dead] = [row("laudos"), row("laudos"), row("laudos"), row("photos"), row("photos"), row("photos", { deleted: true })];
    const [pending, orphan, stray, strayPhoto] = [row("laudos"), row("laudos"), row("laudos"), row("photos")];
    const db = database([photo, noPhoto, dead], [good, noPdf, changed], [emissionOf(good), emissionOf(noPdf), emissionOf(pending, "pending"), emissionOf(orphan, "orphaned")]);
    const main = bucket(Object.fromEntries([good, photo, dead, pending, orphan, stray, strayPhoto].map((item) => [item.object_key, item.body!])));
    main.objects.set(changed.object_key, randomBytes(100));
    main.objects.set("tenants/estranho", Buffer.from("x"));
    const before = [...main.objects.keys()];
    const logger = quiet();
    expect(await checkFiles({ client: db.client, storage: main.store, logger })).toMatchObject({
      status: "attention", laudos: 3, photos: 2, verified: 2, laudosMissingPdf: 1, photosMissing: 1, hashMismatch: 1, pdfsWithoutLaudo: 2, photosOrphaned: 1,
      laudosWithoutEmission: 1, emissionsUnsettled: 1, unverifiable: 0, unknownObjects: 1,
    });
    expect([...main.objects.keys()]).toEqual(before);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain(tenant);
  });

  it("tudo certo: ok; armazenamento instável: não conclui que o arquivo sumiu", async () => {
    const laudo = row("laudos");
    const db = database([], [laudo], [emissionOf(laudo)]);
    const main = bucket({ [laudo.object_key]: laudo.body! });
    expect(await checkFiles({ client: db.client, storage: main.store, logger: quiet() })).toMatchObject({ status: "ok", verified: 1 });
    main.store.get = async () => { throw new PhotoStorageError("not_found", 404); };
    expect(await checkFiles({ client: db.client, storage: main.store, logger: quiet() })).toMatchObject({ status: "incomplete", unverifiable: 1, laudosMissingPdf: 0 });
  });
});

describe("log dos processos", () => {
  it("mostra o id do laudo e continua ocultando o resto", () => {
    const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
    const id = randomUUID();
    createJobLogger("teste").error({ code: "X", id, laudoId: "x".repeat(40), other: id, email: "a@exemplo.test" }, "m");
    const line = String(write.mock.calls[0]![0]);
    write.mockRestore();
    expect(JSON.parse(line)).toMatchObject({ id, laudoId: "[REDACTED]", other: "[REDACTED]", email: "[REDACTED]" });
  });
});
