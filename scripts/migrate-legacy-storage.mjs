#!/usr/bin/env node
/**
 * ETAPA 13 — Migração física de arquivos no Supabase Storage.
 *
 * Lê `legacy_storage_path_map` (populada pela migration SQL) e copia cada
 * objeto de old_path → new_path. Requer service role.
 *
 * Uso:
 *   SUPABASE_URL=... SUPABASE_SERVICE_ROLE_KEY=... node scripts/migrate-legacy-storage.mjs
 *   node scripts/migrate-legacy-storage.mjs --dry-run
 *   node scripts/migrate-legacy-storage.mjs --plan-from-export=./pending-export.json
 *
 * `--dry-run`: consulta remota (select), sem escrita.
 * `--plan-from-export`: somente arquivo local JSON — sem rede nem credenciais.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { evaluateLegacyStorageRemoteTarget } from "./lib/legacy-storage-target-guard.mjs";
import {
  buildLegacyStoragePlanSummary,
  parseLegacyStoragePendingExport,
} from "./lib/legacy-storage-plan.mjs";

const DRY_RUN = process.argv.includes("--dry-run");
const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

function getPlanExportPath() {
  const eq = process.argv.find((arg) => arg.startsWith("--plan-from-export="));
  if (eq) return eq.slice("--plan-from-export=".length);
  const idx = process.argv.indexOf("--plan-from-export");
  if (idx >= 0 && process.argv[idx + 1]) return process.argv[idx + 1];
  return null;
}

function runPlanFromExport(exportPath) {
  const resolved = path.isAbsolute(exportPath)
    ? exportPath
    : path.join(process.cwd(), exportPath);
  let rawText;
  try {
    rawText = fs.readFileSync(resolved, "utf8");
  } catch {
    console.error("Não foi possível ler o arquivo de export para planejamento local.");
    process.exit(1);
  }

  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    console.error("Export inválido: JSON malformado.");
    process.exit(1);
  }

  const rowsResult = parseLegacyStoragePendingExport(parsed);
  if (!rowsResult.ok) {
    console.error(rowsResult.message);
    process.exit(1);
  }

  console.log(buildLegacyStoragePlanSummary(rowsResult.rows));
  console.log(
    "\nPlanejamento estritamente local — não valida buckets nem objetos no Storage remoto.",
  );
}

const planExportPath = getPlanExportPath();
if (planExportPath) {
  runPlanFromExport(planExportPath);
  process.exit(0);
}

function requireEnv(name) {
  const value = process.env[name];
  if (!value) {
    console.error(`Variável de ambiente obrigatória ausente: ${name}`);
    process.exit(1);
  }
  return value;
}

const supabaseUrl = requireEnv("SUPABASE_URL");

const targetGuard = evaluateLegacyStorageRemoteTarget({
  repoRoot,
  supabaseUrl,
  intent: DRY_RUN ? "read" : "write",
});
if (!targetGuard.ok) {
  console.error(targetGuard.message);
  process.exit(1);
}

const supabase = createClient(
  supabaseUrl,
  requireEnv("SUPABASE_SERVICE_ROLE_KEY"),
  { auth: { persistSession: false, autoRefreshToken: false } },
);

async function fetchPendingMappings() {
  const { data, error } = await supabase
    .from("legacy_storage_path_map")
    .select("bucket_id, old_path, new_path")
    .is("migrated_at", null)
    .order("created_at", { ascending: true });

  if (error) throw error;
  return data ?? [];
}

async function copyObject(bucketId, oldPath, newPath) {
  const { error: copyError } = await supabase.storage.from(bucketId).copy(oldPath, newPath);
  if (copyError) {
    const { data: downloadData, error: downloadError } = await supabase.storage
      .from(bucketId)
      .download(oldPath);

    if (downloadError) throw downloadError;

    const { error: uploadError } = await supabase.storage
      .from(bucketId)
      .upload(newPath, downloadData, { upsert: true, contentType: downloadData.type });

    if (uploadError) throw uploadError;
    return;
  }
}

async function removeOldObject(bucketId, oldPath, newPath) {
  if (oldPath === newPath) return;
  const { error } = await supabase.storage.from(bucketId).remove([oldPath]);
  if (error) {
    console.warn(`  aviso: não foi possível remover ${oldPath}: ${error.message}`);
  }
}

async function markMigrated(bucketId, oldPath) {
  const { error } = await supabase
    .from("legacy_storage_path_map")
    .update({ migrated_at: new Date().toISOString() })
    .eq("bucket_id", bucketId)
    .eq("old_path", oldPath);

  if (error) throw error;
}

async function main() {
  const pending = await fetchPendingMappings();

  if (pending.length === 0) {
    console.log("Nenhum path pendente em legacy_storage_path_map.");
    return;
  }

  console.log(
    `${DRY_RUN ? "[dry-run] " : ""}${pending.length} objeto(s) pendente(s) de migração.`,
  );

  let success = 0;
  let failed = 0;

  for (const row of pending) {
    const { bucket_id: bucketId, old_path: oldPath, new_path: newPath } = row;

    if (oldPath === newPath) {
      console.log(`• ${bucketId}: ${oldPath} (já canônico, marcando)`);
      if (!DRY_RUN) await markMigrated(bucketId, oldPath);
      success += 1;
      continue;
    }

    try {
      console.log(`• ${bucketId}: ${oldPath} → ${newPath}`);
      if (!DRY_RUN) {
        await copyObject(bucketId, oldPath, newPath);
        await removeOldObject(bucketId, oldPath, newPath);
        await markMigrated(bucketId, oldPath);
      }
      success += 1;
    } catch (error) {
      failed += 1;
      const message = error instanceof Error ? error.message : String(error);
      console.error(`  erro: ${message}`);
    }
  }

  console.log(`\nConcluído: ${success} ok, ${failed} falha(s).`);
  if (failed > 0) process.exit(1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
