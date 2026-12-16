import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createTestDataKeys } from "../../server/support/test-data-keys";

/**
 * Propriedades exigidas por docs/local-data-encryption-spec.md, verificadas com uma
 * implementação de REFERÊNCIA que existe só aqui, sobre a Web Crypto e o KMS de teste.
 * NÃO é código de produção. O aplicativo não cifra nada ainda (o último teste garante).
 * Chaves e dados são fictícios e descartados.
 */

type Scope = { accountId: string; tenantId: string };
type RecordRef = { kind: "draft" | "photo-meta" | "photo-bytes"; id: string };
type Sealed = { id: string; v: 1; keyVersion: number; iv: Uint8Array; data: ArrayBuffer };
type KeyRing = { activeVersion: number; keys: Map<number, CryptoKey> };

const LABEL = "torres:local-data:v1";
const text = new TextEncoder();

/** Servidor: chaves de dados aleatórias por conta e empresa, guardadas só protegidas pelo KMS (de teste). */
function createServer() {
  const { manager } = createTestDataKeys();
  const stored = new Map<string, Awaited<ReturnType<typeof manager.generate>>>();
  return async (scope: Scope, version: number): Promise<Buffer> => {
    const context = { purpose: "torres:local-data" as const, ...scope, keyId: `chave-${version}`, version };
    const slot = JSON.stringify(context);
    if (!stored.has(slot)) stored.set(slot, await manager.generate(context));
    const { wrapped, masterKeyId } = stored.get(slot)!;
    return (await manager.unwrap({ id: context.keyId, version, wrapped, masterKeyId }, context)).reveal();
  };
}
/** Navegador: importa sem possibilidade de exportar e zera o texto recebido. */
async function importInBrowser(raw: Buffer): Promise<CryptoKey> {
  const key = await crypto.subtle.importKey("raw", new Uint8Array(raw), "AES-GCM", false, ["encrypt", "decrypt"]);
  raw.fill(0);
  return key;
}

const aad = ({ accountId, tenantId }: Scope, { kind, id }: RecordRef, version: number) =>
  text.encode([LABEL, accountId, tenantId, kind, id, version].join("\0"));

async function seal(ring: KeyRing, scope: Scope, ref: RecordRef, plain: Uint8Array<ArrayBuffer>): Promise<Sealed> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = aad(scope, ref, ring.activeVersion);
  const data = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData }, ring.keys.get(ring.activeVersion)!, plain);
  return { id: ref.id, v: 1, keyVersion: ring.activeVersion, iv, data };
}

async function open(ring: KeyRing, scope: Scope, ref: RecordRef, sealed: Sealed): Promise<Uint8Array> {
  const key = ring.keys.get(sealed.keyVersion);
  if (!key) throw new Error("versão desconhecida");
  const iv = new Uint8Array(sealed.iv);
  return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad(scope, ref, sealed.keyVersion) }, key, sealed.data));
}

const server = createServer();
const A: Scope = { accountId: "conta-a", tenantId: "empresa-x" };
const DRAFT: RecordRef = { kind: "draft", id: "v1" };
const ringFor = async (scope: Scope, versions = [1]): Promise<KeyRing> => ({
  activeVersion: Math.max(...versions),
  keys: new Map(await Promise.all(versions.map(async (version) => [version, await importInBrowser(await server(scope, version))] as const))),
});
const plain = text.encode(JSON.stringify({ clientName: "Pessoa Fictícia", plate: "ABC1D23" }));
const opens = (promise: Promise<unknown>) => promise.then(() => true, () => false);

describe("chave", () => {
  it("é diferente por conta, por empresa e por versão; a mesma num login novo", async () => {
    const keys = (await Promise.all([server(A, 1), server({ ...A, accountId: "conta-b" }, 1), server({ ...A, tenantId: "empresa-y" }, 1), server(A, 2)])).map((key) => key.toString("hex"));
    expect(new Set(keys).size).toBe(keys.length);
    expect((await server(A, 1)).toString("hex")).toBe(keys[0]);
  });

  it("no navegador não pode ser exportada, e o texto recebido é zerado", async () => {
    const raw = await server(A, 1);
    const key = await importInBrowser(raw);
    expect(key.extractable).toBe(false);
    await expect(crypto.subtle.exportKey("raw", key)).rejects.toThrow();
    await expect(crypto.subtle.exportKey("jwk", key)).rejects.toThrow();
    expect(raw.every((byte) => byte === 0)).toBe(true);
  });
});

describe("registro", () => {
  it("reabre numa sessão nova da mesma conta e empresa; nada pessoal fica legível", async () => {
    const sealed = await seal(await ringFor(A), A, DRAFT, plain);
    expect(Buffer.from(sealed.data).toString("latin1")).not.toMatch(/Pessoa|ABC1D23|clientName/);
    expect(Object.keys(sealed).sort()).toEqual(["data", "id", "iv", "keyVersion", "v"]);
    expect(Buffer.from(await open(await ringFor(A), A, DRAFT, sealed))).toEqual(Buffer.from(plain));
  });

  it("não abre para outra conta da mesma empresa nem para outra empresa da mesma conta", async () => {
    const sealed = await seal(await ringFor(A), A, DRAFT, plain);
    for (const other of [{ ...A, accountId: "conta-b" }, { ...A, tenantId: "empresa-y" }]) {
      expect(await opens(open(await ringFor(other), other, DRAFT, sealed))).toBe(false);
      // Nem com a chave certa, se o registro foi copiado para outro espaço.
      expect(await opens(open(await ringFor(A), other, DRAFT, sealed))).toBe(false);
    }
  });

  it("trocado de lugar (outro id ou tipo) ou adulterado em qualquer parte: recusado", async () => {
    const ring = await ringFor(A, [1, 2]);
    const sealed = await seal(ring, A, DRAFT, plain);
    expect(await opens(open(ring, A, { ...DRAFT, id: "v2" }, sealed))).toBe(false);
    expect(await opens(open(ring, A, { ...DRAFT, kind: "photo-meta" }, sealed))).toBe(false);
    const flip = (bytes: Uint8Array, at: number) => bytes.map((byte, index) => (index === at ? byte ^ 1 : byte));
    const data = new Uint8Array(sealed.data);
    for (const at of [0, data.length >> 1, data.length - 1]) {
      expect(await opens(open(ring, A, DRAFT, { ...sealed, data: flip(data, at).buffer as ArrayBuffer }))).toBe(false);
    }
    expect(await opens(open(ring, A, DRAFT, { ...sealed, iv: flip(sealed.iv, 0) }))).toBe(false);
    expect(await opens(open(ring, A, DRAFT, { ...sealed, keyVersion: 1 }))).toBe(false);
    expect(await opens(open(ring, A, DRAFT, { ...sealed, data: sealed.data.slice(0, -1) }))).toBe(false);
  });

  it("gravar o mesmo conteúdo de novo usa outro IV e outro texto cifrado", async () => {
    const ring = await ringFor(A);
    const sealed = await Promise.all(Array.from({ length: 200 }, () => seal(ring, A, DRAFT, plain)));
    expect(new Set(sealed.map(({ iv }) => Buffer.from(iv).toString("hex"))).size).toBe(200);
    expect(new Set(sealed.map(({ data }) => Buffer.from(data).toString("hex"))).size).toBe(200);
  });

  it("foto de 2 MB: volta idêntica", async () => {
    const ring = await ringFor(A);
    const photo = new Uint8Array(randomBytes(2 * 1024 * 1024));
    const ref: RecordRef = { kind: "photo-bytes", id: "f1" };
    expect(Buffer.from(await open(ring, A, ref, await seal(ring, A, ref, photo))).equals(Buffer.from(photo))).toBe(true);
  });
});

describe("rotação e falha", () => {
  it("com a versão nova ativa, o registro antigo abre e é regravado na nova; sem a antiga, falha sem destruir", async () => {
    const old = await seal(await ringFor(A, [1]), A, DRAFT, plain);
    const rotated = await ringFor(A, [1, 2]);
    const rewritten = await seal(rotated, A, DRAFT, new Uint8Array(await open(rotated, A, DRAFT, old)));
    expect(rewritten.keyVersion).toBe(2);
    const onlyNew = await ringFor(A, [2]);
    expect(await opens(open(onlyNew, A, DRAFT, rewritten))).toBe(true);
    const before = Buffer.from(old.data).toString("hex");
    await expect(open(onlyNew, A, DRAFT, old)).rejects.toThrow("versão desconhecida");
    expect(Buffer.from(old.data).toString("hex")).toBe(before);
  });
});

describe("situação atual", () => {
  it("o aplicativo não cifra, não pede chave e não guarda nenhuma: a especificação não está ativada", () => {
    const files = readdirSync("src", { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
    expect(files.length).toBeGreaterThan(100);
    for (const file of files) {
      const source = readFileSync(path.join("src", file), "utf8");
      expect(source, file).not.toMatch(/subtle\s*\.\s*(encrypt|decrypt|importKey|generateKey|deriveKey|wrapKey)|local-data\/key/);
    }
  });
});
