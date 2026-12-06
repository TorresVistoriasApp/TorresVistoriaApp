import { copyFile, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { MIGRATIONS_DIR } from "../../../server/src/infra/database/migrations.ts";

/**
 * Diretório temporário com as migrations do repositório ATÉ a indicada
 * (inclusive), na ordem. SÓ PARA TESTES.
 *
 * Testes que fazem `down` de uma migration específica usam isto: com o
 * diretório completo, `down --count 1` reverteria a migration mais recente do
 * repositório, que muda a cada nova migration. Nenhuma conexão é aberta aqui.
 */
export interface MigrationSubset {
  dir: string;
  /** Nomes copiados (sem `.sql`), em ordem. */
  names: string[];
  remove(): Promise<void>;
}

export async function migrationsUpTo(suffix: string): Promise<MigrationSubset> {
  const files = (await readdir(MIGRATIONS_DIR)).filter((file) => file.endsWith(".sql")).sort();
  const last = files.findIndex((file) => file.endsWith(`_${suffix}.sql`));
  if (last === -1) throw new Error(`Migration ${suffix} não encontrada em server/migrations.`);

  const dir = await mkdtemp(path.join(tmpdir(), "torres-migrations-subset-"));
  const selected = files.slice(0, last + 1);
  for (const file of selected) await copyFile(path.join(MIGRATIONS_DIR, file), path.join(dir, file));
  return {
    dir,
    names: selected.map((file) => file.replace(/\.sql$/, "")),
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}
