import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  assertManifestMatches,
  formatMigrationManifest,
  hashMigrationContent,
  loadVerifiedMigrations,
  MigrationManifestError,
  MIGRATIONS_MANIFEST,
  normalizeMigrationContent,
  parseMigrationManifest,
  readMigrationSnapshot,
  updateMigrationManifest,
} from "../../server/src/infra/database/migration-manifest.ts";
import { createMigrationFile, nextMigrationPrefix, MigrationTargetError } from "../../server/src/infra/database/migrations.ts";

/**
 * Digest das 30 migrations existentes quando o manifesto foi criado. Fixo aqui de propósito: editar uma delas E
 * regenerar o manifesto ainda falha. NUNCA atualize este valor; crie uma migration nova.
 */
const FROZEN = { count: 30, digest: "4d621bd7b8cffe5ca17e2c4f72887ab872179f356325aa2f9decbc0ab06c0eb6" };

describe("migrations do repositório", () => {
  it("correspondem exatamente ao manifesto (nenhuma alterada, removida ou sem registro)", async () => {
    const files = await loadVerifiedMigrations();
    expect(files.length).toBeGreaterThanOrEqual(FROZEN.count);
  });

  it("as originais continuam idênticas mesmo que o manifesto seja regenerado", async () => {
    const files = (await readMigrationSnapshot()).slice(0, FROZEN.count);
    const digest = createHash("sha256").update(files.map((file) => `${file.name} ${file.sha256}\n`).join("")).digest("hex");
    expect(digest).toBe(FROZEN.digest);
  });

  it("o manifesto fica fora do diretório que o runner carrega e está no formato gerado", async () => {
    expect(path.basename(path.dirname(MIGRATIONS_MANIFEST))).toBe("server");
    const text = (await readFile(MIGRATIONS_MANIFEST, "utf8")).replace(/\r\n/g, "\n");
    expect(formatMigrationManifest(parseMigrationManifest(text))).toBe(text);
  });
});

describe("normalização", () => {
  const bytes = (text: string) => new TextEncoder().encode(text);

  it("LF, CRLF e CR dão o mesmo hash; qualquer outra diferença muda", () => {
    const hash = (text: string) => hashMigrationContent(normalizeMigrationContent(bytes(text)));
    expect(hash("a\r\nb\r\n")).toBe(hash("a\nb\n"));
    expect(hash("a\rb\r")).toBe(hash("a\nb\n"));
    for (const other of ["a\nb", "a\nb \n", "\uFEFFa\nb\n", "A\nb\n"]) expect(hash(other)).not.toBe(hash("a\nb\n"));
  });

  it("recusa bytes que não são UTF-8", () => {
    expect(() => normalizeMigrationContent(new Uint8Array([0x61, 0xff]))).toThrow(MigrationManifestError);
  });
});

describe("arquivos × manifesto", () => {
  let root: string, dir: string, manifest: string;
  const A = "20260101000000000_a-um", B = "20260102000000000_b-dois", C = "20260103000000000_c-tres";
  const put = (name: string, sql = `SELECT '${name}';\n`) => writeFile(path.join(dir, `${name}.sql`), sql);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "torres-manifest-"));
    dir = path.join(root, "migrations");
    manifest = path.join(root, "manifest.json");
    await mkdir(dir);
    await put(A);
    await put(B);
    await writeFile(manifest, formatMigrationManifest(await readMigrationSnapshot(dir)));
  });
  afterEach(() => rm(root, { recursive: true, force: true }));

  it("confere e devolve o conteúdo de onde saiu o hash", async () => {
    const files = await loadVerifiedMigrations(dir, manifest);
    expect(files.map((file) => file.name)).toEqual([A, B]);
    for (const file of files) expect(hashMigrationContent(file.content)).toBe(file.sha256);
  });

  it.each([
    ["alterada", () => put(A, "SELECT 2;\n"), "foi alterada"],
    ["removida", () => rm(path.join(dir, `${A}.sql`)), "foi removida"],
    ["última removida", () => rm(path.join(dir, `${B}.sql`)), "foi removida"],
  ])("migration %s: carregamento e atualização recusam", async (_label, change, message) => {
    await change();
    const before = await readFile(manifest, "utf8");
    await expect(loadVerifiedMigrations(dir, manifest)).rejects.toThrow(message);
    await expect(updateMigrationManifest(dir, manifest)).rejects.toThrow(message);
    expect(await readFile(manifest, "utf8")).toBe(before);
  });

  it("migration nova: carregamento recusa até ser registrada; o registro só acrescenta", async () => {
    await put(C);
    await expect(loadVerifiedMigrations(dir, manifest)).rejects.toThrow("não está registrada");
    expect(await updateMigrationManifest(dir, manifest)).toEqual([C]);
    expect(await loadVerifiedMigrations(dir, manifest)).toHaveLength(3);
    expect(await updateMigrationManifest(dir, manifest)).toEqual([]);
  });

  it("migration nova ANTERIOR a uma registrada é recusada", async () => {
    await put("20260101120000000_no-meio");
    await expect(updateMigrationManifest(dir, manifest)).rejects.toThrow("anterior a uma registrada");
  });

  it("arquivo estranho no diretório é recusado", async () => {
    await writeFile(path.join(dir, "extra.js"), "");
    await expect(loadVerifiedMigrations(dir, manifest)).rejects.toThrow(MigrationManifestError);
  });

  it("diretório e manifesto vazios não aprovam", () => {
    expect(() => assertManifestMatches([], [])).toThrow("nenhuma migration");
  });

  it("manifesto ausente é recusado", async () => {
    await expect(loadVerifiedMigrations(dir, path.join(root, "nao-existe.json"))).rejects.toThrow(MigrationManifestError);
  });

  const entry = (name: string, sha256 = "a".repeat(64)) => ({ name, sha256 });
  const doc = (migrations: unknown, extra = {}) => JSON.stringify({ version: 1, algorithm: "sha256-lf", migrations, ...extra });
  it.each([
    ["não JSON", "{"],
    ["null", "null"],
    ["versão desconhecida", doc([], { version: 2 })],
    ["algoritmo desconhecido", doc([], { algorithm: "md5" })],
    ["sem lista", doc({})],
    ["hash inválido", doc([entry(A, "xyz")])],
    ["nome inválido", doc([entry("../fora")])],
    ["repetida", doc([entry(A), entry(A)])],
    ["fora de ordem", doc([entry(B), entry(A)])],
  ])("manifesto recusado: %s", (_label, text) => {
    expect(() => parseMigrationManifest(text)).toThrow(MigrationManifestError);
  });

  it("createMigrationFile gera prefixo posterior ao último, mesmo com ele no futuro", async () => {
    await put("20261227090000000_futura");
    const now = new Date("2026-12-26T12:00:00.000Z");
    const first = path.basename(await createMigrationFile("nova-um", dir, now));
    const second = path.basename(await createMigrationFile("nova-dois", dir, now));
    expect([first, second]).toEqual(["20261227090000001_nova-um.sql", "20261227090000002_nova-dois.sql"]);
  });
});

describe("nextMigrationPrefix", () => {
  const now = new Date("2027-01-05T10:20:30.456Z");
  it("usa o horário atual quando ele já é posterior", () => {
    expect(nextMigrationPrefix(["20261227090000000_x"], now)).toBe("20270105102030456");
    expect(nextMigrationPrefix([], now)).toBe("20270105102030456");
  });
  it("vira o milissegundo, o dia e o ano corretamente", () => {
    expect(nextMigrationPrefix(["20271231235959999_x"], now)).toBe("20280101000000000");
  });
  it.each(["2026_x", "20261399000000000_x"])("recusa prefixo inválido: %s", (name) => {
    expect(() => nextMigrationPrefix([name], now)).toThrow(MigrationTargetError);
  });
});
