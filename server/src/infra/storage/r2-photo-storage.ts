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

type RequestParts = { body?: Buffer; payloadHash?: string; headers?: Record<string, string> };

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

export interface ListedObject {
  key: string;
  size: number;
}

/** O mesmo cliente com listagem, para o backup e a recuperação. A API não lista. */
export interface ObjectStore extends PhotoStorage {
  /** Todos os objetos com o prefixo. Resposta incompleta ou fora do formato é erro, nunca lista parcial. */
  list(prefix: string): Promise<ListedObject[]>;
}

const xmlText = (value: string) => value.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&amp;/g, "&");

function parseListing(xml: string): { objects: ListedObject[]; next: string | null } | null {
  const truncated = /<IsTruncated>(true|false)<\/IsTruncated>/.exec(xml)?.[1];
  if (!/<ListBucketResult\b/.test(xml) || !/<\/ListBucketResult>\s*$/.test(xml) || truncated === undefined) return null;
  const objects: ListedObject[] = [];
  for (const [, block] of xml.matchAll(/<Contents>([\s\S]*?)<\/Contents>/g)) {
    const key = /<Key>([^<]+)<\/Key>/.exec(block!)?.[1];
    const size = /<Size>(\d+)<\/Size>/.exec(block!)?.[1];
    if (key === undefined || size === undefined) return null;
    objects.push({ key: xmlText(key), size: Number(size) });
  }
  const token = /<NextContinuationToken>([^<]+)<\/NextContinuationToken>/.exec(xml)?.[1];
  if (truncated === "true" && token === undefined) return null;
  return { objects, next: truncated === "true" ? xmlText(token!) : null };
}

export const createR2PhotoStorage = (options: R2StorageOptions): PhotoStorage => createObjectStore(options);

export function createObjectStore({ config, fetch = (input, init) => globalThis.fetch(input, init), now = () => new Date() }: R2StorageOptions): ObjectStore {
  const credentials = () => ({ accessKeyId: config.accessKeyId.reveal(), secretAccessKey: config.secretAccessKey.reveal(), region: config.region });
  const bucketUrl = `${config.endpoint.replace(/\/+$/, "")}/${encodeRfc3986(config.bucket)}`;
  const urlOf = (key: string) => new URL(`${bucketUrl}/${encodeRfc3986(key, true)}`);

  const send = (method: "GET" | "PUT" | "DELETE", key: string, init: RequestParts = {}) => sendTo(method, urlOf(key), init);
  async function sendTo(method: "GET" | "PUT" | "DELETE", url: URL, init: RequestParts = {}) {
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
    async list(prefix) {
      const objects: ListedObject[] = [];
      let token: string | null = null;
      do {
        const query: Array<[string, string]> = [["list-type", "2"], ["max-keys", "1000"], ["prefix", prefix], ...(token === null ? [] : [["continuation-token", token] as [string, string]])];
        const response = await sendTo("GET", new URL(`${bucketUrl}?${query.map(([name, value]) => `${name}=${encodeRfc3986(value)}`).join("&")}`));
        if (response.status !== 200) {
          await response.body?.cancel();
          throw failure(response.status);
        }
        const text = await response.text().catch(() => {
          throw new PhotoStorageError("unavailable");
        });
        const page = parseListing(text);
        if (!page) throw new PhotoStorageError("rejected", 200);
        objects.push(...page.objects);
        token = page.next;
      } while (token !== null);
      return objects;
    },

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
