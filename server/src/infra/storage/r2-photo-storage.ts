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
 * - DELETE idempotente (404 conta como removido);
 * - prazo por operação (`timeoutMs`); erro sempre `PhotoStorageError`, sem chave, URL nem credencial.
 */

export interface R2StorageOptions {
  config: PhotoStorageConfig;
  /** Padrão: `globalThis.fetch`. */
  fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /** Padrão: relógio real (injetado nos testes de assinatura). */
  now?: () => Date;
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

  const failure = (status: number) => new PhotoStorageError(status >= 500 || status === 429 ? "unavailable" : "rejected", status);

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
      if (response.status === 404) {
        await response.body?.cancel();
        throw new PhotoStorageError("not_found", 404);
      }
      if (!response.ok) {
        await response.body?.cancel();
        throw failure(response.status);
      }
      try {
        return Buffer.from(await response.arrayBuffer());
      } catch {
        throw new PhotoStorageError("unavailable");
      }
    },

    async delete(key) {
      const response = await send("DELETE", key);
      await response.body?.cancel();
      if (!response.ok && response.status !== 404) throw failure(response.status);
    },
  };
}
