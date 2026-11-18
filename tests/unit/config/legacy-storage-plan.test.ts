import fs, { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildLegacyStoragePlanSummary,
  parseLegacyStoragePendingExport,
} from "../../../scripts/lib/legacy-storage-plan.mjs";

describe("parseLegacyStoragePendingExport", () => {
  it("rejeita export inválido", () => {
    expect(parseLegacyStoragePendingExport({}).ok).toBe(false);
    expect(parseLegacyStoragePendingExport([{ bucket_id: "b" }]).ok).toBe(false);
  });

  it("aceita linhas válidas", () => {
    const result = parseLegacyStoragePendingExport([
      { bucket_id: "reports", old_path: "a.pdf", new_path: "b.pdf" },
    ]);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.rows).toHaveLength(1);
    }
  });
});

describe("buildLegacyStoragePlanSummary", () => {
  it("formata plano sem rede", () => {
    const text = buildLegacyStoragePlanSummary([
      { bucket_id: "reports", old_path: "pending/x.pdf", new_path: "u/v/x.pdf" },
    ]);
    expect(text).toContain("plan-from-export");
    expect(text).toContain("pending/x.pdf");
  });
});

describe("migrate-legacy-storage --plan-from-export", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("caminho plan-from-export não referencia createClient antes do exit", () => {
    const src = readFileSync(
      path.join(process.cwd(), "scripts/migrate-legacy-storage.mjs"),
      "utf8",
    );
    const planExitIdx = src.indexOf("process.exit(0)", src.indexOf("if (planExportPath)"));
    const guardIdx = src.indexOf("const targetGuard = evaluateLegacyStorageRemoteTarget");
    const clientCallIdx = src.indexOf("const supabase = createClient(");
    expect(planExitIdx).toBeGreaterThan(-1);
    expect(guardIdx).toBeGreaterThan(planExitIdx);
    expect(clientCallIdx).toBeGreaterThan(guardIdx);
  });

  it("módulo de plano não importa supabase-js", () => {
    const src = readFileSync(
      path.join(process.cwd(), "scripts/lib/legacy-storage-plan.mjs"),
      "utf8",
    );
    expect(src).not.toContain("@supabase/supabase-js");
    expect(src).not.toContain("createClient");
  });
});
