import type { PhotoStorageConfig } from "../../config/env.ts";
import { PhotoStorageError, type PhotoStorage } from "./photo-storage.ts";
import { EMPTY_PAYLOAD_HASH, encodeRfc3986, signRequest } from "./s3-signer.ts";

/**
 * Cloudflare R2 pela API compatível com S3 (P1.6.7): bucket PRIVADO, endereçamento por caminho
 * (`<endpoint>/<bucket>/<chave>`), requisições assinadas SigV4 no servidor com credencial de escopo restrito ao
 * bucket. Nada de URL pública, ACL ou acesso do navegador.
 *
 * - PUT com `x-amz-content-sha256` = hash real do corpo (o R2 recusa conteúdo alterado no caminho) e
 *   `If-None-Match: *` (nunca sobrescreve um objeto existente);
 * - GET confere o tamanho e o hash devolvidos contra o esperado por quem chama;
 * - DELETE idempotente (objeto comprovadamente inexistente conta como removido);
 * - inexistência (`not_found`) SÓ com o código `NoSuchKey` do S3. Qualquer outro 404 (bucket ou endpoint errado,
 *   proxy no caminho) é `rejected`: não prova nada sobre o objeto;
 * - resposta 200 em formato que a API nunca grava (página HTML, XML, JSON) é `rejected`: não é o objeto;
 * - prazo por operação (`timeoutMs`); erro sempre `PhotoStorageError`, sem chave, URL nem credencial.
 */

export interface R2StorageOptions {
  config: PhotoStorageConfig;
  /** Padrão: `globalThis.fetch`. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** Padrão: relógio real (injetado nos testes de assinatura). */
  now?: () => Date;
}

const ERROR_BODY_MAX_BYTES = 16 * 1024;
const S3_ERROR_PATTERN = /^\uFEFF?\s*(?:<\?xml[^>]*\?>\s*)?<Error\b[^>]*>[\s\S]*?<Code>\s*([A-Za-z0-9]+)\s*<\/Code>/;
/** Os objetos são imagens e PDFs: texto, XML ou JSON é resposta de outro serviço. */
const FOREIGN_CONTENT_TYPE = /^\s*(?:text\/|application\/(?:[\w.+-]*\+)?(?:xml|json)\b)/i;

/** Código de erro do S3 no corpo, lido até o limite; `null` se o corpo não for um erro do S3. */
async function s3ErrorCode(response: Response): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (size < ERROR_BODY_MAX_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      size += value.length;
    }
  } catch {
    // Conexão caiu no meio da resposta: nada provado; pode ser tentado de novo.
    throw new PhotoStorageError("unavailable", response.status);
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return S3_ERROR_PATTERN.exec(Buffer.concat(chunks).subarray(0, ERROR_BODY_MAX_BYTES).toString("utf8"))?.[1] ?? null;
}

export function createR2PhotoStorage({ config, fetch = (input, init) => globalThis.fetch(input, init), now = () => new Date() }: R2StorageOptions): PhotoStorage {
  const credentials = () => ({ accessKeyId: config.accessKeyId.reveal(), secretAccessKey: config.secretAccessKey.reveal(), region: config.region });
  const urlOf = (key: string) => new URL(`${config.endpoint.replace(/\/+$/, "")}/${encodeRfc3986(config.bucket)}/${encodeRfc3986(key, true)}`);

  async function send(method: "GET" | "PUT" | "DELETE", key: string, init: { body?: Buffer; payloadHash?: string; headers?: Record<string, string> } = {}) {
    const url = urlOf(key);
    const signed = signRequest({ method, url, headers: init.headers, payloadHash: init.payloadHash ?? EMPTY_PAYLOAD_HASH }, credentials(), now());
    // `host` vem da URL; não é enviado à parte.
    const { host: _host, ...headers } = signed;
    try {
      return await fetch(url.toString(), {
        method,
        headers,
        body: init.body ? new Uint8Array(init.body) : undefined,
        redirect: "error",
        signal: AbortSignal.timeout(config.timeoutMs),
      });
    } catch {
      // Rede, DNS, TLS, prazo: nenhum detalhe (a mensagem do erro pode conter a URL).
      throw new PhotoStorageError("unavailable");
    }
  }

  const failure = (status: number) => new PhotoStorageError(status >= 500 || status === 429 || status === 408 ? "unavailable" : "rejected", status);
  /** 404: só `NoSuchKey` prova que o objeto não existe. */
  const notFound = async (response: Response) =>
    (await s3ErrorCode(response)) === "NoSuchKey" ? new PhotoStorageError("not_found", 404) : new PhotoStorageError("rejected", 404);

  return {
    async put(key, body, contentType, sha256Hex) {
      const response = await send("PUT", key, {
        body,
        payloadHash: sha256Hex,
        headers: { "content-type": contentType, "content-length": String(body.length), "if-none-match": "*" },
      });
      await response.body?.cancel();
      if (!response.ok) throw failure(response.status);
    },

    async get(key) {
      const response = await send("GET", key);
      if (response.status === 404) throw await notFound(response);
      if (!response.ok) {
        await response.body?.cancel();
        throw failure(response.status);
      }
      if (response.status !== 200 || FOREIGN_CONTENT_TYPE.test(response.headers.get("content-type") ?? "")) {
        await response.body?.cancel();
        throw new PhotoStorageError("rejected", response.status);
      }
      try {
        return Buffer.from(await response.arrayBuffer());
      } catch {
        throw new PhotoStorageError("unavailable");
      }
    },

    async delete(key) {
      const response = await send("DELETE", key);
      if (response.status === 404) {
        const error = await notFound(response);
        if (error.code === "not_found") return;
        throw error;
      }
      await response.body?.cancel();
      if (!response.ok) throw failure(response.status);
    },
  };
}
