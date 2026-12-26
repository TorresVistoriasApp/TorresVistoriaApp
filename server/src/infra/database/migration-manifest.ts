import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { MIGRATIONS_DIR } from "./migrations.ts";

/**
 * Manifesto versionado das migrations: nome e SHA-256 de cada arquivo, em ordem.
 *
 * O histórico do banco (`public.pgmigrations`) guarda só nomes: uma migration editada depois de aplicada passaria
 * despercebida. O manifesto torna a edição e a remoção visíveis no teste e impede a execução remota.
 *
 * Fica FORA de `server/migrations`: o runner tenta carregar todo arquivo daquele diretório.
 * O hash é do texto com fim de linha LF, então o checkout no Windows (CRLF) não o altera.
 */

export const MIGRATIONS_MANIFEST = path.resolve(MIGRATIONS_DIR, "../migrations.manifest.json");

const FILE_PATTERN = /^\d{17}_[a-z0-9][a-z0-9_-]*\.sql$/;
const NAME_PATTERN = /^\d{17}_[a-z0-9][a-z0-9_-]*$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;

export interface MigrationManifestEntry {
  readonly name: string;
  readonly sha256: string;
}

/** Migration lida UMA vez: `content` é exatamente o texto (normalizado) de onde saiu o hash. */
export interface MigrationSnapshot extends MigrationManifestEntry {
  readonly content: string;
}

export class MigrationManifestError extends Error {
  constructor(reason: string) {
    super(`Manifesto de migrations recusado: ${reason}`);
    this.name = "MigrationManifestError";
  }
}

/** Texto UTF-8 com fim de linha LF. Bytes inválidos são recusados (virariam U+FFFD e esconderiam a diferença). */
export function normalizeMigrationContent(bytes: Uint8Array): string {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    throw new MigrationManifestError("há um arquivo de migration que não é UTF-8 válido.");
  }
  return text.replace(/\r\n?/g, "\n");
}

export const hashMigrationContent = (content: string): string => createHash("sha256").update(content, "utf8").digest("hex");

/** Lê todas as migrations para a memória, em ordem. Qualquer arquivo estranho no diretório é recusado. */
export async function readMigrationSnapshot(dir = MIGRATIONS_DIR): Promise<MigrationSnapshot[]> {
  let files: string[];
  try {
    files = (await readdir(dir)).sort();
  } catch {
    throw new MigrationManifestError("o diretório de migrations não pôde ser lido.");
  }
  if (files.some((file) => !FILE_PATTERN.test(file))) {
    throw new MigrationManifestError("o diretório de migrations tem um arquivo que não é <17 dígitos>_<nome>.sql.");
  }
  const snapshot: MigrationSnapshot[] = [];
  for (const file of files) {
    const content = normalizeMigrationContent(await readFile(path.join(dir, file)));
    snapshot.push(Object.freeze({ name: file.slice(0, -".sql".length), sha256: hashMigrationContent(content), content }));
  }
  return snapshot;
}

export function parseMigrationManifest(text: string): MigrationManifestEntry[] {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new MigrationManifestError("o arquivo não é um JSON válido.");
  }
  const manifest = value as { version?: unknown; algorithm?: unknown; migrations?: unknown } | null;
  if (manifest?.version !== 1 || manifest.algorithm !== "sha256-lf" || !Array.isArray(manifest.migrations)) {
    throw new MigrationManifestError("formato desconhecido.");
  }
  const entries = manifest.migrations.map((item: unknown) => {
    const entry = item as { name?: unknown; sha256?: unknown } | null;
    if (typeof entry?.name !== "string" || !NAME_PATTERN.test(entry.name) || typeof entry.sha256 !== "string" || !HASH_PATTERN.test(entry.sha256)) {
      throw new MigrationManifestError("há uma entrada inválida.");
    }
    return { name: entry.name, sha256: entry.sha256 };
  });
  if (entries.some((entry, index) => index > 0 && entry.name.slice(0, 17) <= entries[index - 1]!.name.slice(0, 17))) {
    throw new MigrationManifestError("as entradas estão fora de ordem ou repetidas.");
  }
  return entries;
}

async function readManifest(file: string): Promise<MigrationManifestEntry[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch {
    throw new MigrationManifestError("o arquivo não pôde ser lido.");
  }
  return parseMigrationManifest(text);
}

/** Toda entrada do manifesto existe no diretório, na mesma posição e com o mesmo conteúdo. */
function assertRecordedUnchanged(snapshot: readonly MigrationManifestEntry[], manifest: readonly MigrationManifestEntry[]): void {
  const files = new Map(snapshot.map((entry) => [entry.name, entry.sha256]));
  for (const entry of manifest) {
    const hash = files.get(entry.name);
    if (hash === undefined) throw new MigrationManifestError(`a migration ${entry.name} foi removida ou renomeada.`);
    if (hash !== entry.sha256) throw new MigrationManifestError(`a migration ${entry.name} foi alterada depois de registrada.`);
  }
  const misplaced = snapshot.slice(0, manifest.length).find((entry, index) => entry.name !== manifest[index]!.name);
  if (misplaced) throw new MigrationManifestError(`a migration ${misplaced.name} não está registrada e é anterior a uma registrada.`);
}

/** Correspondência EXATA entre arquivos e manifesto. */
export function assertManifestMatches(snapshot: readonly MigrationManifestEntry[], manifest: readonly MigrationManifestEntry[]): void {
  assertRecordedUnchanged(snapshot, manifest);
  if (snapshot.length > manifest.length) {
    throw new MigrationManifestError(`a migration ${snapshot[manifest.length]!.name} não está registrada (npm run api:migrate:manifest).`);
  }
  if (snapshot.length === 0) throw new MigrationManifestError("nenhuma migration encontrada.");
}

/** Arquivos em memória, já conferidos com o manifesto. */
export async function loadVerifiedMigrations(dir = MIGRATIONS_DIR, manifestFile = MIGRATIONS_MANIFEST): Promise<MigrationSnapshot[]> {
  const snapshot = await readMigrationSnapshot(dir);
  assertManifestMatches(snapshot, await readManifest(manifestFile));
  return snapshot;
}

/** Só ACRESCENTA migrations novas ao fim; alteração ou remoção de uma registrada é erro. Devolve os nomes acrescentados. */
export async function updateMigrationManifest(dir = MIGRATIONS_DIR, manifestFile = MIGRATIONS_MANIFEST): Promise<string[]> {
  const snapshot = await readMigrationSnapshot(dir);
  const manifest = await readManifest(manifestFile);
  assertRecordedUnchanged(snapshot, manifest);
  const added = snapshot.slice(manifest.length);
  if (added.length > 0) await writeFile(manifestFile, formatMigrationManifest(snapshot), "utf8");
  return added.map((entry) => entry.name);
}

export function formatMigrationManifest(entries: readonly MigrationManifestEntry[]): string {
  return `${JSON.stringify({ version: 1, algorithm: "sha256-lf", migrations: entries.map(({ name, sha256 }) => ({ name, sha256 })) }, null, 2)}\n`;
}
