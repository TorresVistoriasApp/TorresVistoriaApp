import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/**
 * Criptografia dos arquivos ANTES de saírem para o destino do backup (AES-256-GCM). O destino nunca vê o conteúdo
 * nem a chave.
 *
 * Formato: `TFB1` · versão da chave (2 bytes) · nonce (12) · conteúdo cifrado · autenticação (16). O nome do objeto e o
 * cabeçalho são autenticados: um arquivo trocado de lugar no destino não abre.
 */

export interface BackupKeyRing {
  activeVersion: number;
  keys: ReadonlyMap<number, { reveal(): Buffer }>;
}

const MAGIC = Buffer.from("TFB1");
const HEADER_BYTES = MAGIC.length + 2 + 12;
const TAG_BYTES = 16;
/** Diferença entre o objeto cifrado e o arquivo. */
export const CIPHER_OVERHEAD_BYTES = HEADER_BYTES + TAG_BYTES;

export type BackupCipherErrorCode = "key_missing" | "corrupt";
export class BackupCipherError extends Error {
  readonly code: BackupCipherErrorCode;
  constructor(code: BackupCipherErrorCode) {
    super(code === "key_missing" ? "Chave de descriptografia do backup ausente." : "Objeto do backup corrompido ou fora do lugar.");
    this.name = "BackupCipherError";
    this.code = code;
  }
}

const context = (name: string, header: Buffer) => Buffer.concat([header, Buffer.from(name, "utf8")]);

export function encryptBackup(ring: BackupKeyRing, name: string, plain: Buffer): Buffer {
  const header = Buffer.alloc(HEADER_BYTES);
  MAGIC.copy(header);
  header.writeUInt16BE(ring.activeVersion, MAGIC.length);
  const nonce = randomBytes(12);
  nonce.copy(header, MAGIC.length + 2);
  const cipher = createCipheriv("aes-256-gcm", ring.keys.get(ring.activeVersion)!.reveal(), nonce);
  cipher.setAAD(context(name, header));
  return Buffer.concat([header, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

export function decryptBackup(ring: BackupKeyRing, name: string, stored: Buffer): Buffer {
  if (stored.length < CIPHER_OVERHEAD_BYTES || !stored.subarray(0, MAGIC.length).equals(MAGIC)) throw new BackupCipherError("corrupt");
  const header = stored.subarray(0, HEADER_BYTES);
  const key = ring.keys.get(header.readUInt16BE(MAGIC.length));
  if (!key) throw new BackupCipherError("key_missing");
  const decipher = createDecipheriv("aes-256-gcm", key.reveal(), header.subarray(MAGIC.length + 2));
  decipher.setAAD(context(name, header));
  decipher.setAuthTag(stored.subarray(stored.length - TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(stored.subarray(HEADER_BYTES, stored.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new BackupCipherError("corrupt");
  }
}
