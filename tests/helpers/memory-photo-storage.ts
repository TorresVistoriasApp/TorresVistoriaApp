import { createHash } from "node:crypto";
import { PHOTO_OBJECT_KEY_PATTERN, PhotoStorageError, type PhotoStorage } from "../../server/src/infra/storage/photo-storage.ts";
import { LAUDO_OBJECT_KEY_PATTERN } from "../../server/src/modules/vistoria/laudos/laudo-requirements.ts";

/**
 * Armazenamento de fotos em memória para testes (P1.6.7), no lugar do R2: mesma interface, mesmas garantias que a
 * API espera do R2 (chave no formato da API, nunca sobrescreve, hash conferido no PUT, DELETE idempotente) e falhas
 * injetáveis por operação. Nenhuma credencial, nenhuma rede.
 */
export type MemoryStorageFailure = "unavailable" | "rejected" | "not_found" | "corrupt" | "hang";

export interface MemoryPhotoStorage extends PhotoStorage {
  readonly objects: Map<string, { body: Buffer; contentType: string }>;
  /** Operações feitas, em ordem (sem conteúdo). */
  readonly calls: Array<{ op: "put" | "get" | "delete"; key: string }>;
  /** Próxima falha de cada operação (consumida na primeira chamada). */
  failNext(op: "put" | "get" | "delete", failure: MemoryStorageFailure): void;
  /** Segura a próxima operação até `release()`. */
  holdNext(op: "put" | "get" | "delete"): { reached: Promise<void>; release: () => void };
}

export function createMemoryPhotoStorage(): MemoryPhotoStorage {
  const objects = new Map<string, { body: Buffer; contentType: string }>();
  const calls: MemoryPhotoStorage["calls"] = [];
  const failures = new Map<string, MemoryStorageFailure>();
  const holds = new Map<string, { reached: () => void; gate: Promise<void> }>();

  async function enter(op: "put" | "get" | "delete", key: string) {
    // Fotos (P1.6.7) e PDFs de laudo (P1.6.10): só as chaves no formato da API.
    if (!PHOTO_OBJECT_KEY_PATTERN.test(key) && !LAUDO_OBJECT_KEY_PATTERN.test(key)) throw new Error(`chave fora do formato da API: ${key}`);
    calls.push({ op, key });
    const hold = holds.get(op);
    if (hold) {
      holds.delete(op);
      hold.reached();
      await hold.gate;
    }
    const failure = failures.get(op);
    failures.delete(op);
    if (failure === "unavailable" || failure === "rejected" || failure === "not_found") throw new PhotoStorageError(failure, failure === "not_found" ? 404 : failure === "rejected" ? 403 : 503);
    return failure;
  }

  return {
    objects,
    calls,
    failNext: (op, failure) => void failures.set(op, failure),
    holdNext(op) {
      let reached!: () => void;
      let release!: () => void;
      const reachedPromise = new Promise<void>((resolve) => (reached = resolve));
      const gate = new Promise<void>((resolve) => (release = resolve));
      holds.set(op, { reached, gate });
      return { reached: reachedPromise, release };
    },
    async put(key, body, contentType, sha256Hex) {
      await enter("put", key);
      if (createHash("sha256").update(body).digest("hex") !== sha256Hex) throw new PhotoStorageError("integrity", 400);
      if (objects.has(key)) throw new PhotoStorageError("rejected", 412); // If-None-Match: *
      objects.set(key, { body: Buffer.from(body), contentType });
    },
    async get(key) {
      const failure = await enter("get", key);
      const object = objects.get(key);
      if (!object) throw new PhotoStorageError("not_found", 404);
      if (failure === "corrupt") return Buffer.concat([object.body, Buffer.from([0])]);
      return Buffer.from(object.body);
    },
    async delete(key) {
      await enter("delete", key);
      objects.delete(key);
    },
  };
}
