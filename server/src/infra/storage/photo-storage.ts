/**
 * Armazenamento PRIVADO dos arquivos das fotos (P1.6.7). A API é a única que fala com ele: o navegador nunca
 * recebe credencial, chave de objeto nem URL do armazenamento; recebe os bytes pela própria API, depois da
 * autorização de cada requisição.
 *
 * Implementações:
 * - r2-photo-storage.ts: Cloudflare R2 pela API compatível com S3 (bucket privado, requisições assinadas SigV4);
 * - testes: adaptador em memória (tests/helpers/memory-photo-storage.ts), com falhas injetáveis.
 *
 * Erros: sempre `PhotoStorageError`, com um código fixo e SEM chave, URL, cabeçalho ou credencial na mensagem.
 */

export interface PhotoStorage {
  /** Grava o objeto (sobrescrever não acontece: cada chave é nova e aleatória). */
  put(key: string, body: Buffer, contentType: string, sha256Hex: string): Promise<void>;
  /** Conteúdo do objeto. `PhotoStorageError("not_found")` só se o armazenamento afirmar que o OBJETO não existe. */
  get(key: string): Promise<Buffer>;
  /** Remove o objeto. Remover o que não existe é sucesso (idempotente). */
  delete(key: string): Promise<void>;
}

/**
 * - `not_found`: o armazenamento respondeu que o objeto não existe no bucket configurado;
 * - `unavailable`: rede, prazo, limite ou erro do servidor: tentar de novo;
 * - `rejected`: credencial, bucket, endpoint ou resposta inesperada: nada se sabe do objeto;
 * - `integrity`: conteúdo diferente do esperado.
 */
export type PhotoStorageErrorCode = "not_found" | "unavailable" | "rejected" | "integrity";

export class PhotoStorageError extends Error {
  readonly code: PhotoStorageErrorCode;
  /** Status HTTP devolvido pelo armazenamento, se houve resposta. */
  readonly status: number | null;

  constructor(code: PhotoStorageErrorCode, status: number | null = null) {
    super(`Armazenamento de fotos: ${code}${status === null ? "" : ` (${status})`}`);
    this.name = "PhotoStorageError";
    this.code = code;
    this.status = status;
  }
}

/** Chave do objeto: empresa e vistoria (do escopo e do caminho) + identificador ALEATÓRIO da foto. */
export function photoObjectKey(tenantId: string, inspectionId: string, photoId: string): string {
  return `tenants/${tenantId}/inspections/${inspectionId}/photos/${photoId}`;
}

export const PHOTO_OBJECT_KEY_PATTERN = /^tenants\/[0-9a-f-]{36}\/inspections\/[0-9a-f-]{36}\/photos\/[0-9a-f-]{36}$/;
