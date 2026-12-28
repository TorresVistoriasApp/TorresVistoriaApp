import { createHash, randomBytes } from "node:crypto";
import { gunzipSync, gzipSync } from "node:zlib";
import { PhotoStorageError } from "../storage/photo-storage.ts";
import type { ListedObject, ObjectStore } from "../storage/r2-photo-storage.ts";
import { BackupCipherError, CIPHER_OVERHEAD_BYTES, decryptBackup, encryptBackup, type BackupKeyRing } from "./file-cipher.ts";

/**
 * Destino da cópia dos arquivos: outro bucket, de outro provedor, só com conteúdo cifrado.
 *
 * - `files/v1/objects/<chave original>`: um objeto por arquivo. As chaves originais são aleatórias e nunca reusadas,
 *   então nada é sobrescrito nem apagado: esta classe não tem como excluir;
 * - `files/v1/manifests/<instante>-<full|delta>-<aleatório>`: chave, tamanho, SHA-256 e data de cada arquivo. Cada
 *   execução acrescenta um `delta`; o `full` reúne tudo, para a leitura não crescer sem limite.
 */
export const BACKUP_OBJECTS_PREFIX = "files/v1/objects/";
export const BACKUP_MANIFESTS_PREFIX = "files/v1/manifests/";
const MANIFEST_NAME = /^files\/v1\/manifests\/(\d{8}T\d{9}Z)-(full|delta)-[0-9a-f]{8}$/;
/** Um `full` pode não ter visto o `delta` de uma execução simultânea: relê os deltas do dia anterior a ele. */
const FULL_OVERLAP_MS = 86_400_000;
const MAX_DELTAS = 200;

export interface ManifestEntry {
  key: string;
  size: number;
  sha256: string;
  copiedAt: string;
}

export const sha256Hex = (body: Buffer) => createHash("sha256").update(body).digest("hex");
const stampOf = (date: Date) => date.toISOString().replace(/[-:.]/g, "");
const dateOf = (stamp: string) =>
  Date.parse(`${stamp.slice(0, 4)}-${stamp.slice(4, 6)}-${stamp.slice(6, 11)}:${stamp.slice(11, 13)}:${stamp.slice(13, 15)}.${stamp.slice(15, 18)}Z`);

function parseManifest(body: Buffer): ManifestEntry[] {
  try {
    const value = JSON.parse(gunzipSync(body).toString("utf8")) as { format?: unknown; entries?: unknown };
    if (value.format !== 1 || !Array.isArray(value.entries)) throw new Error();
    return value.entries.map((entry: unknown) => {
      const [key, size, sha256, copiedAt] = entry as unknown[];
      if (typeof key !== "string" || !Number.isInteger(size) || typeof sha256 !== "string" || !/^[0-9a-f]{64}$/.test(sha256) || typeof copiedAt !== "string") throw new Error();
      return { key, size: size as number, sha256, copiedAt };
    });
  } catch {
    throw new BackupCipherError("corrupt");
  }
}

export function createFileBackupStore(store: ObjectStore, keys: BackupKeyRing, now: () => Date = () => new Date()) {
  const read = async (name: string) => decryptBackup(keys, name, await store.get(name));
  const write = (name: string, plain: Buffer) => {
    const body = encryptBackup(keys, name, plain);
    return store.put(name, body, "application/octet-stream", sha256Hex(body));
  };

  return {
    /** Arquivos presentes no destino: chave original → tamanho do conteúdo. */
    async list(): Promise<Map<string, number>> {
      return new Map((await store.list(BACKUP_OBJECTS_PREFIX)).map((entry) => [entry.key.slice(BACKUP_OBJECTS_PREFIX.length), entry.size - CIPHER_OVERHEAD_BYTES]));
    },

    /** Conteúdo original, autenticado. */
    read: (key: string) => read(BACKUP_OBJECTS_PREFIX + key),

    /** `false` se já havia um objeto com esta chave (nunca sobrescreve). */
    async add(key: string, plain: Buffer): Promise<boolean> {
      try {
        await write(BACKUP_OBJECTS_PREFIX + key, plain);
        return true;
      } catch (error) {
        if (error instanceof PhotoStorageError && error.status === 412) return false;
        throw error;
      }
    },

    async loadManifest(): Promise<{ entries: Map<string, ManifestEntry>; needsFull: boolean }> {
      const names = (await store.list(BACKUP_MANIFESTS_PREFIX))
        .map((entry: ListedObject) => ({ name: entry.key, match: MANIFEST_NAME.exec(entry.key) }))
        .filter((entry) => entry.match !== null)
        .map((entry) => ({ name: entry.name, at: dateOf(entry.match![1]!), kind: entry.match![2] }))
        .sort((a, b) => a.at - b.at);
      const full = names.findLast((entry) => entry.kind === "full");
      const deltas = names.filter((entry) => entry.kind === "delta" && (!full || entry.at >= full.at - FULL_OVERLAP_MS));
      const entries = new Map<string, ManifestEntry>();
      for (const { name } of [...(full ? [full] : []), ...deltas]) for (const entry of parseManifest(await read(name))) entries.set(entry.key, entry);
      return { entries, needsFull: !full || deltas.length >= MAX_DELTAS || now().getTime() - full.at >= FULL_OVERLAP_MS };
    },

    async saveManifest(kind: "full" | "delta", entries: Iterable<ManifestEntry>): Promise<void> {
      const body = gzipSync(JSON.stringify({ format: 1, entries: [...entries].map((entry) => [entry.key, entry.size, entry.sha256, entry.copiedAt]) }));
      await write(`${BACKUP_MANIFESTS_PREFIX}${stampOf(now())}-${kind}-${randomBytes(4).toString("hex")}`, body);
    },
  };
}
export type FileBackupStore = ReturnType<typeof createFileBackupStore>;
