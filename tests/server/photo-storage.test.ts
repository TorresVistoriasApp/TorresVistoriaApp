import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { loadConfig, type ConfigError } from "../../server/src/config/env.ts";
import { Secret } from "../../server/src/config/secret.ts";
import { photoObjectKey, PHOTO_OBJECT_KEY_PATTERN, PhotoStorageError } from "../../server/src/infra/storage/photo-storage.ts";
import { createR2PhotoStorage } from "../../server/src/infra/storage/r2-photo-storage.ts";
import { amzDate, EMPTY_PAYLOAD_HASH, encodeRfc3986, signRequest } from "../../server/src/infra/storage/s3-signer.ts";

/**
 * P1.6.7 — armazenamento privado das fotos SEM acesso real ao R2: assinatura SigV4 conferida com o exemplo oficial
 * da documentação do S3, cliente R2 com `fetch` simulado e a configuração (tudo-ou-nada, sem repetir valores).
 */

const SECRET = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"; // chave de exemplo da documentação da AWS
const ACCESS = "AKIAIOSFODNN7EXAMPLE";
const TENANT = "00000000-0000-4000-8000-00000000000a";
const INSPECTION = "00000000-0000-4000-8000-000000000201";
const PHOTO = "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const KEY = photoObjectKey(TENANT, INSPECTION, PHOTO);

describe("assinatura SigV4", () => {
  it("exemplo oficial do S3 (GET Object com Range): mesma assinatura da documentação", () => {
    const headers = signRequest(
      { method: "GET", url: new URL("https://examplebucket.s3.amazonaws.com/test.txt"), headers: { Range: "bytes=0-9" } },
      { accessKeyId: ACCESS, secretAccessKey: SECRET, region: "us-east-1" },
      new Date("2013-05-24T00:00:00Z"),
    );
    expect(headers.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
    expect(headers["x-amz-content-sha256"]).toBe(EMPTY_PAYLOAD_HASH);
    expect(headers["x-amz-date"]).toBe("20130524T000000Z");
  });

  it("codificação de URI e data no formato do SigV4", () => {
    expect(encodeRfc3986("a b/c+d~é", true)).toBe("a%20b/c%2Bd~%C3%A9");
    expect(encodeRfc3986("a/b")).toBe("a%2Fb");
    expect(amzDate(new Date("2026-12-23T10:11:12.345Z"))).toBe("20261223T101112Z");
  });
});

describe("chave do objeto", () => {
  it("empresa, vistoria e foto; no formato que o banco exige", () => {
    expect(KEY).toBe(`tenants/${TENANT}/inspections/${INSPECTION}/photos/${PHOTO}`);
    expect(PHOTO_OBJECT_KEY_PATTERN.test(KEY)).toBe(true);
    expect(PHOTO_OBJECT_KEY_PATTERN.test(`tenants/${TENANT}/inspections/${INSPECTION}/photos/../x`)).toBe(false);
  });
});

const CONFIG = {
  endpoint: "https://conta-exemplo.r2.cloudflarestorage.com",
  bucket: "torres-fotos-teste",
  accessKeyId: new Secret("0123456789abcdef0123456789abcdef"),
  secretAccessKey: new Secret("segredo-de-teste-que-nunca-aparece-0123456789"),
  region: "auto",
  timeoutMs: 5_000,
};

function storageWith(responder: (url: string, init: RequestInit) => Response | Promise<Response>) {
  const fetch = vi.fn(async (url: string, init: RequestInit) => responder(url, init));
  return { storage: createR2PhotoStorage({ config: CONFIG, fetch, now: () => new Date("2026-12-23T12:00:00Z") }), fetch };
}

/** Corpo de erro no formato do S3 e do R2. */
const s3Error = (code: string) => `<?xml version="1.0" encoding="UTF-8"?><Error><Code>${code}</Code><Message>x</Message></Error>`;

describe("cliente R2", () => {
  it("PUT: caminho com bucket e chave, hash real do corpo, sem sobrescrever, credenciais só no Authorization", async () => {
    const { storage, fetch } = storageWith(() => new Response(null, { status: 200 }));
    const body = Buffer.from("conteúdo da foto");
    const sha = createHash("sha256").update(body).digest("hex");
    await storage.put(KEY, body, "image/webp", sha);
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`https://conta-exemplo.r2.cloudflarestorage.com/torres-fotos-teste/${KEY}`);
    const headers = init.headers as Record<string, string>;
    expect(init.method).toBe("PUT");
    expect(init.redirect).toBe("error");
    expect(headers).toMatchObject({ "content-type": "image/webp", "if-none-match": "*", "x-amz-content-sha256": sha, "content-length": String(body.length) });
    expect(headers.host).toBeUndefined();
    expect(headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=0123456789abcdef0123456789abcdef\/20261223\/auto\/s3\/aws4_request, SignedHeaders=content-length;content-type;host;if-none-match;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/);
    expect(JSON.stringify(init)).not.toContain("segredo-de-teste");
    expect(Buffer.from(init.body as Uint8Array).equals(body)).toBe(true);
  });

  it("GET devolve o conteúdo; 404 → not_found; DELETE idempotente (404 também é removido)", async () => {
    const objects = new Map([[KEY, Buffer.from("abc")]]);
    const { storage } = storageWith((url, init) => {
      const key = decodeURIComponent(new URL(url).pathname.split("/").slice(2).join("/"));
      if (init.method === "GET") return objects.has(key) ? new Response(new Uint8Array(objects.get(key)!)) : new Response(s3Error("NoSuchKey"), { status: 404 });
      if (init.method === "DELETE") return objects.delete(key) ? new Response(null, { status: 204 }) : new Response(s3Error("NoSuchKey"), { status: 404 });
      return new Response(null, { status: 500 });
    });
    expect((await storage.get(KEY)).toString()).toBe("abc");
    await storage.delete(KEY);
    await storage.delete(KEY);
    await expect(storage.get(KEY)).rejects.toMatchObject({ code: "not_found", status: 404 });
  });

  it.each([
    ["bucket inexistente", 404, s3Error("NoSuchBucket"), "rejected"],
    ["404 sem corpo", 404, null, "rejected"],
    ["404 de outro serviço (HTML)", 404, "<html><body>NoSuchKey</body></html>", "rejected"],
    ["404 com código só na mensagem", 404, "<Error><Code>AccessDenied</Code><Message><Code>NoSuchKey</Code></Message></Error>", "rejected"],
    ["404 com o código além do limite de leitura", 404, `<Error>${" ".repeat(20_000)}<Code>NoSuchKey</Code></Error>`, "rejected"],
    ["credencial inválida", 403, s3Error("InvalidAccessKeyId"), "rejected"],
    ["sem autorização", 401, s3Error("Unauthorized"), "rejected"],
    ["NoSuchKey fora de um 404", 400, s3Error("NoSuchKey"), "rejected"],
    ["prazo no servidor", 408, null, "unavailable"],
    ["limite de requisições", 429, s3Error("SlowDown"), "unavailable"],
    ["erro interno", 500, s3Error("InternalError"), "unavailable"],
  ] as const)("GET e DELETE: %s nunca é objeto inexistente nem removido", async (_label, status, body, code) => {
    const { storage } = storageWith(() => new Response(body, { status }));
    await expect(storage.get(KEY)).rejects.toMatchObject({ code, status });
    await expect(storage.delete(KEY)).rejects.toMatchObject({ code, status });
  });

  it("404 cuja resposta cai no meio → unavailable (pode tentar de novo)", async () => {
    const broken = () => new Response(new ReadableStream({ pull: (controller) => controller.error(new Error("conexão caiu")) }), { status: 404 });
    await expect(storageWith(broken).storage.get(KEY)).rejects.toMatchObject({ code: "unavailable", status: 404 });
  });

  it.each([
    [200, "text/html; charset=utf-8"],
    [200, "application/xml"],
    [200, "application/problem+json"],
    [206, "application/pdf"],
  ])("GET: resposta %i %s não é o objeto → rejected", async (status, type) => {
    const { storage } = storageWith(() => new Response("conteúdo", { status, headers: { "content-type": type } }));
    await expect(storage.get(KEY)).rejects.toMatchObject({ code: "rejected", status });
  });

  it.each(["image/webp", "application/pdf", "application/octet-stream"])("GET: 200 %s é entregue", async (type) => {
    const { storage } = storageWith(() => new Response("conteúdo", { headers: { "content-type": type } }));
    expect((await storage.get(KEY)).toString()).toBe("conteúdo");
  });

  it.each([
    [500, "unavailable"],
    [503, "unavailable"],
    [429, "unavailable"],
    [403, "rejected"],
    [412, "rejected"],
  ] as const)("resposta %i → %s, sem chave, URL nem credencial na mensagem", async (status, code) => {
    const { storage } = storageWith(() => new Response("<Error><Key>x</Key></Error>", { status }));
    const error = await storage.put(KEY, Buffer.from("a"), "image/webp", "0".repeat(64)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PhotoStorageError);
    expect(error).toMatchObject({ code, status });
    expect(String((error as Error).message)).not.toMatch(/tenants|r2\.cloudflarestorage|segredo|0123456789abcdef/);
  });

  it("falha de rede ou prazo → unavailable, sem detalhes do erro original", async () => {
    const { storage } = storageWith(() => {
      throw new TypeError(`fetch failed: https://conta-exemplo.r2.cloudflarestorage.com/${KEY}`);
    });
    const error = await storage.get(KEY).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ code: "unavailable", status: null });
    expect((error as Error).message).not.toContain("cloudflarestorage");
  });
});

const R2 = {
  R2_ENDPOINT: "https://conta-exemplo.r2.cloudflarestorage.com",
  R2_BUCKET: "torres-fotos",
  R2_ACCESS_KEY_ID: "0123456789abcdef0123456789abcdef",
  R2_SECRET_ACCESS_KEY: "segredo-de-teste-que-nunca-aparece-0123456789",
};
const issuesOf = (env: Record<string, string>) => {
  try {
    loadConfig({ NODE_ENV: "test", ...env });
    return [];
  } catch (error) {
    return (error as ConfigError).issues;
  }
};

describe("configuração do R2", () => {
  it("sem variáveis: sem armazenamento (rotas em 503); completa: valores em Secret, região auto, prazo padrão", () => {
    expect(loadConfig({ NODE_ENV: "test" }).photoStorage).toBeNull();
    const config = loadConfig({ NODE_ENV: "test", ...R2 }).photoStorage!;
    expect(config).toMatchObject({ endpoint: R2.R2_ENDPOINT, bucket: "torres-fotos", region: "auto", timeoutMs: 15_000 });
    expect(config.secretAccessKey.reveal()).toBe(R2.R2_SECRET_ACCESS_KEY);
    expect(JSON.stringify(config)).not.toContain(R2.R2_SECRET_ACCESS_KEY);
    expect(JSON.stringify(config)).not.toContain(R2.R2_ACCESS_KEY_ID);
  });

  it.each([
    [{ R2_BUCKET: "torres-fotos" }, "tudo-ou-nada"],
    [{ ...R2, R2_SECRET_ACCESS_KEY: "" }, "tudo-ou-nada"],
    [{ R2_REGION: "auto" }, "R2_REGION exige"],
    [{ ...R2, R2_ENDPOINT: "http://conta.r2.cloudflarestorage.com" }, "https"],
    [{ ...R2, R2_ENDPOINT: "https://conta.r2.cloudflarestorage.com/bucket" }, "só a origem"],
    [{ ...R2, R2_BUCKET: "Fotos_Torres" }, "R2_BUCKET"],
    [{ ...R2, R2_ACCESS_KEY_ID: "curta" }, "R2_ACCESS_KEY_ID"],
    [{ ...R2, R2_SECRET_ACCESS_KEY: "tem espaço no meio de tudo isso" }, "R2_SECRET_ACCESS_KEY"],
  ])("%j → recusada (%s), sem repetir valores", (env, message) => {
    const issues = issuesOf(env as Record<string, string>);
    expect(issues.join("\n")).toContain(message);
    expect(issues.join("\n")).not.toMatch(/segredo-de-teste|0123456789abcdef|Fotos_Torres|curta/);
  });

  it("http só em loopback e fora de production (emulador S3 local)", () => {
    expect(issuesOf({ ...R2, R2_ENDPOINT: "http://127.0.0.1:9000" })).toEqual([]);
    expect(issuesOf({ ...R2, R2_ENDPOINT: "http://localhost:9000" })).toEqual([]);
  });
});
