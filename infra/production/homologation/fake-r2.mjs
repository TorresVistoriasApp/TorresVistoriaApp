/**
 * R2 simulado da homologação: S3 mínimo em https (PUT com If-None-Match, GET, DELETE, listagem em páginas curtas), objetos só na memória. Confere a
 * assinatura SigV4, o bucket e o hash do corpo, como o R2. O controle (`/__control`) só responde no loopback do container:
 *   hold=laudos | none   grava o PDF e segura a resposta, para interromper a emissão no meio
 *   status=503 | none    responde erro a tudo
 *   missing=NoSuchBucket | NoSuchKey | none    404 a tudo: bucket inexistente, ou bucket errado que existe
 *   remove=<chave> | copy=<de>,<para> | corrupt=<chave>    altera os objetos por fora da API
 * A credencial `backup` é só de leitura.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { signRequest } from "/app/server/dist/infra/storage/s3-signer.js";

const secret = (name) => readFileSync(`/homologation/secrets/${name}`, "utf8").trim();
const credentials = new Map(["api", "maintenance", "backup"].map((who) => [secret(`r2_${who}_access_key_id`), secret(`r2_${who}_secret_access_key`)]));
const prefix = `/${process.env.R2_BUCKET}/`;
const objects = new Map();
const log = [];
let hold = "none";
let failure = 0;
let absent = "none";
let waiting = [];
const release = () => { for (const done of waiting) done(); waiting = []; };

function authorized(request, url, payloadHash) {
  const match = /^AWS4-HMAC-SHA256 Credential=([^/]+)\/\d{8}\/([^/]+)\/s3\/aws4_request, SignedHeaders=([^,]+), Signature=[0-9a-f]{64}$/.exec(request.headers.authorization ?? "");
  const secretAccessKey = match && credentials.get(match[1]);
  const stamp = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z$/.exec(request.headers["x-amz-date"] ?? "");
  if (!secretAccessKey || !stamp || request.headers["x-amz-content-sha256"] !== payloadHash) return false;
  const now = new Date(`${stamp[1]}-${stamp[2]}-${stamp[3]}T${stamp[4]}:${stamp[5]}:${stamp[6]}Z`);
  if (Math.abs(Date.now() - now.getTime()) > 15 * 60_000) return false;
  const own = ["host", "x-amz-content-sha256", "x-amz-date"];
  const headers = Object.fromEntries(match[3].split(";").filter((name) => !own.includes(name)).map((name) => [name, String(request.headers[name] ?? "")]));
  const expected = signRequest({ method: request.method, url, headers, payloadHash }, { accessKeyId: match[1], secretAccessKey, region: match[2] }, now);
  return expected.authorization === request.headers.authorization;
}

https.createServer({ cert: secret("r2_tls_cert"), key: secret("r2_tls_key") }, async (request, response) => {
  const chunks = [];
  for await (const chunk of request) chunks.push(chunk);
  const body = Buffer.concat(chunks);
  const url = new URL(request.url, `https://${request.headers.host}`);
  const key = decodeURIComponent(url.pathname);
  const reply = (status, content) => { log.push(`${request.method} ${status}`); response.writeHead(status).end(content); };
  if (failure) return reply(failure);
  if (!authorized(request, url, createHash("sha256").update(body).digest("hex"))) return reply(403);
  // Corpo de erro como o do S3: a API só aceita "objeto inexistente" com NoSuchKey.
  const missing = (code) => reply(404, `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code></Error>`);
  if (absent !== "none") return missing(absent);
  if (request.method !== "GET" && request.headers.authorization.includes(secret("r2_backup_access_key_id"))) return reply(403);
  if (`${key}/` === prefix && request.method === "GET" && url.searchParams.get("list-type") === "2") {
    const from = url.searchParams.get("continuation-token") ?? "";
    const matching = [...objects.keys()].map((name) => name.slice(prefix.length)).filter((name) => name.startsWith(url.searchParams.get("prefix") ?? "") && name > from).sort();
    const page = matching.slice(0, 5);
    const more = matching.length > page.length;
    return reply(200, `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${page.map((name) => `<Contents><Key>${name}</Key><Size>${objects.get(prefix + name).length}</Size></Contents>`).join("")}${more ? `<NextContinuationToken>${page.at(-1)}</NextContinuationToken>` : ""}</ListBucketResult>`);
  }
  if (!key.startsWith(prefix)) return missing("NoSuchBucket");
  if (request.method === "GET") return objects.has(key) ? reply(200, objects.get(key)) : missing("NoSuchKey");
  if (request.method === "DELETE") { objects.delete(key); return reply(204); }
  if (request.method !== "PUT") return reply(405);
  if (request.headers["if-none-match"] === "*" && objects.has(key)) return reply(412);
  objects.set(key, body);
  if (hold === "laudos" && key.includes("/laudos/")) await new Promise((resolve) => waiting.push(resolve));
  reply(200);
}).listen(9443, "0.0.0.0");

http.createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  if (url.searchParams.has("hold")) { hold = url.searchParams.get("hold"); if (hold === "none") release(); }
  if (url.searchParams.has("status")) failure = Number(url.searchParams.get("status")) || 0;
  if (url.searchParams.has("missing")) absent = url.searchParams.get("missing");
  if (url.searchParams.has("remove")) objects.delete(url.searchParams.get("remove"));
  if (url.searchParams.has("copy")) { const [from, to] = url.searchParams.get("copy").split(","); objects.set(to, objects.get(from)); }
  if (url.searchParams.has("corrupt")) { const key = url.searchParams.get("corrupt"); const body = Buffer.from(objects.get(key)); body[body.length >> 1] ^= 255; objects.set(key, body); }
  response.end(JSON.stringify({ hold, waiting: waiting.length, refused: log.filter((line) => line.endsWith("403")).length, objects: [...objects].map(([key, value]) => ({ key, size: value.length, sha256: createHash("sha256").update(value).digest("hex") })) }));
}).listen(9444, "127.0.0.1");
