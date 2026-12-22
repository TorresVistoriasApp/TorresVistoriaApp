import { createHash, createHmac } from "node:crypto";

/**
 * Assinatura AWS Signature Version 4 (cabeçalho Authorization), usada com o Cloudflare R2 pela API compatível com
 * S3 (P1.6.7). Implementação própria e pequena, sem SDK: só o necessário para PUT, GET e DELETE de um objeto.
 * Conferida com o exemplo oficial da documentação do S3 em tests/server/photo-storage.test.ts.
 *
 * Nada aqui registra logs: a chave secreta só entra no HMAC.
 */

export interface SigningCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service?: string;
}

export interface SignableRequest {
  method: "GET" | "PUT" | "DELETE" | "HEAD";
  url: URL;
  /** Cabeçalhos a assinar (além de host, x-amz-date e x-amz-content-sha256, acrescentados aqui). */
  headers?: Record<string, string>;
  /** SHA-256 do corpo em hexadecimal (vazio: o do corpo vazio). */
  payloadHash?: string;
}

export const EMPTY_PAYLOAD_HASH = createHash("sha256").update("").digest("hex");

const sha256Hex = (value: string) => createHash("sha256").update(value, "utf8").digest("hex");
const hmac = (key: Buffer | string, value: string) => createHmac("sha256", key).update(value, "utf8").digest();

/** Codificação de URI do SigV4: tudo menos A-Z a-z 0-9 - _ . ~ (e `/` no caminho). */
export function encodeRfc3986(value: string, keepSlash = false): string {
  return [...Buffer.from(value, "utf8")]
    .map((byte) => {
      const char = String.fromCharCode(byte);
      if (/[A-Za-z0-9\-_.~]/.test(char) || (keepSlash && char === "/")) return char;
      return `%${byte.toString(16).toUpperCase().padStart(2, "0")}`;
    })
    .join("");
}

/** `20130524T000000Z` */
export const amzDate = (date: Date) => date.toISOString().replace(/[:-]|\.\d{3}/g, "");

/**
 * Cabeçalhos assinados da requisição (inclui Authorization). O caminho da URL é usado como está, já codificado
 * por quem montou a URL (encodeRfc3986 com `/`).
 */
export function signRequest(request: SignableRequest, credentials: SigningCredentials, now: Date): Record<string, string> {
  const service = credentials.service ?? "s3";
  const timestamp = amzDate(now);
  const day = timestamp.slice(0, 8);
  const payloadHash = request.payloadHash ?? EMPTY_PAYLOAD_HASH;
  const headers: Record<string, string> = {
    ...Object.fromEntries(Object.entries(request.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value.trim()])),
    host: request.url.host,
    "x-amz-content-sha256": payloadHash,
    "x-amz-date": timestamp,
  };
  const names = Object.keys(headers).sort();
  const canonicalQuery = [...request.url.searchParams.entries()]
    .map(([name, value]) => [encodeRfc3986(name), encodeRfc3986(value)] as const)
    .sort(([a, x], [b, y]) => (a === b ? (x < y ? -1 : 1) : a < b ? -1 : 1))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
  const canonicalRequest = [
    request.method,
    request.url.pathname,
    canonicalQuery,
    names.map((name) => `${name}:${headers[name]}\n`).join(""),
    names.join(";"),
    payloadHash,
  ].join("\n");
  const scope = `${day}/${credentials.region}/${service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", timestamp, scope, sha256Hex(canonicalRequest)].join("\n");
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, day), credentials.region), service), "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}`,
  };
}
