/**
 * Planejamento offline da migração de storage legado (sem rede).
 * O export JSON deve ser obtido separadamente (ex.: consulta autorizada a legacy_storage_path_map).
 */

/**
 * @typedef {{ bucket_id: string, old_path: string, new_path: string }} LegacyStorageRow
 */

/**
 * @param {unknown} raw
 * @returns {{ ok: true, rows: LegacyStorageRow[] } | { ok: false, code: string, message: string }}
 */
export function parseLegacyStoragePendingExport(raw) {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      code: "export_not_array",
      message: "Export deve ser um array JSON de objetos pendentes.",
    };
  }

  const rows = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!item || typeof item !== "object") {
      return {
        ok: false,
        code: "export_invalid_row",
        message: `Linha ${i} do export não é um objeto.`,
      };
    }
    const bucket_id = item.bucket_id;
    const old_path = item.old_path;
    const new_path = item.new_path;
    if (
      typeof bucket_id !== "string" ||
      typeof old_path !== "string" ||
      typeof new_path !== "string" ||
      !bucket_id.trim() ||
      !old_path.trim() ||
      !new_path.trim()
    ) {
      return {
        ok: false,
        code: "export_invalid_row",
        message: `Linha ${i} deve conter bucket_id, old_path e new_path (strings não vazias).`,
      };
    }
    rows.push({ bucket_id, old_path, new_path });
  }

  return { ok: true, rows };
}

/**
 * @param {LegacyStorageRow[]} rows
 * @param {{ label?: string }} [options]
 */
export function buildLegacyStoragePlanSummary(rows, options = {}) {
  const label = options.label ?? "[plan-from-export]";
  const lines = [];
  lines.push(`${label} ${rows.length} objeto(s) no export local (não comprova estado remoto atual).`);

  for (const row of rows) {
    const { bucket_id: bucketId, old_path: oldPath, new_path: newPath } = row;
    if (oldPath === newPath) {
      lines.push(`• ${bucketId}: ${oldPath} (já canônico — marcar migrated_at apenas na execução remota)`);
    } else {
      lines.push(`• ${bucketId}: ${oldPath} → ${newPath}`);
    }
  }

  return lines.join("\n");
}
