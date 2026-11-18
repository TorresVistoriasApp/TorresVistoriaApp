import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  CLI_TARGET_REF_ENV,
  errorMessageIsSafe,
} from "../../../scripts/lib/backend-target-guard.mjs";
import { evaluateLegacyStorageRemoteTarget } from "../../../scripts/lib/legacy-storage-target-guard.mjs";

const PROD_REF = "aaaaaaaaaaaaaaaaaaaa";
const STAGING_REF = "bbbbbbbbbbbbbbbbbbbb";

function supabaseUrlFor(ref: string) {
  return `https://${ref}.supabase.co`;
}

function writeConfigToml(dir: string, projectId: string) {
  const supabaseDir = path.join(dir, "supabase");
  fs.mkdirSync(supabaseDir, { recursive: true });
  fs.writeFileSync(
    path.join(supabaseDir, "config.toml"),
    `project_id = "${projectId}"\n`,
    "utf8",
  );
}

function writeLinkRef(dir: string, ref: string) {
  const tempDir = path.join(dir, "supabase", ".temp");
  fs.mkdirSync(tempDir, { recursive: true });
  fs.writeFileSync(path.join(tempDir, "project-ref"), `${ref}\n`, "utf8");
}

describe("evaluateLegacyStorageRemoteTarget", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  function baseInput(dir: string, overrides: Record<string, string> = {}) {
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    return {
      repoRoot: dir,
      supabaseUrl: supabaseUrlFor(STAGING_REF),
      shellEnv: { [CLI_TARGET_REF_ENV]: STAGING_REF, ...overrides },
    };
  }

  it("1. bloqueia destino desconhecido (migração/leitura)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-legacy-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const result = evaluateLegacyStorageRemoteTarget({
      repoRoot: dir,
      supabaseUrl: supabaseUrlFor(STAGING_REF),
      intent: "write",
      shellEnv: { [CLI_TARGET_REF_ENV]: STAGING_REF },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("db_target_unknown");
  });

  it("2. bloqueia divergência link vs DB_PROJECT_ID", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-legacy-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const result = evaluateLegacyStorageRemoteTarget({
      repoRoot: dir,
      supabaseUrl: supabaseUrlFor(STAGING_REF),
      intent: "write",
      shellEnv: {
        DB_PROJECT_ID: PROD_REF,
        [CLI_TARGET_REF_ENV]: STAGING_REF,
      },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("db_target_mismatch");
  });

  it("3. bloqueia sem TORRES_CLI_TARGET_REF", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-legacy-"));
    tmpDirs.push(dir);
    const result = evaluateLegacyStorageRemoteTarget({
      ...baseInput(dir),
      shellEnv: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("cli_target_ref_missing");
  });

  it("4. bloqueia confirmação divergente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-legacy-"));
    tmpDirs.push(dir);
    const result = evaluateLegacyStorageRemoteTarget({
      ...baseInput(dir),
      shellEnv: { [CLI_TARGET_REF_ENV]: PROD_REF },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("cli_target_ref_mismatch");
  });

  it("5. bloqueia produção sem TORRES_ALLOW_PROD_DB_WRITE", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-legacy-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, PROD_REF);
    const result = evaluateLegacyStorageRemoteTarget({
      repoRoot: dir,
      supabaseUrl: supabaseUrlFor(PROD_REF),
      intent: "write",
      shellEnv: { [CLI_TARGET_REF_ENV]: PROD_REF },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("production_db_write_blocked");
  });

  it("6–7. diagnóstico remoto: desconhecido e URL inconsistente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-legacy-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const unknown = evaluateLegacyStorageRemoteTarget({
      repoRoot: dir,
      supabaseUrl: supabaseUrlFor(STAGING_REF),
      intent: "read",
      shellEnv: {},
    });
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.code).toBe("cli_target_ref_missing");

    const mismatch = evaluateLegacyStorageRemoteTarget({
      ...baseInput(dir),
      supabaseUrl: supabaseUrlFor(PROD_REF),
      intent: "read",
    });
    expect(mismatch.ok).toBe(false);
    if (!mismatch.ok) expect(mismatch.code).toBe("supabase_url_target_mismatch");
  });

  it("8. destino coerente permite prosseguir (mock: função retorna ok)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-legacy-"));
    tmpDirs.push(dir);
    const result = evaluateLegacyStorageRemoteTarget({
      ...baseInput(dir),
      intent: "read",
    });
    expect(result).toEqual({ ok: true, projectRef: STAGING_REF, intent: "read" });
  });

  it("9. dry-run usa intent read mas mesma validação de destino", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-legacy-"));
    tmpDirs.push(dir);
    const withoutConfirm = evaluateLegacyStorageRemoteTarget({
      ...baseInput(dir),
      intent: "read",
      shellEnv: {},
    });
    expect(withoutConfirm.ok).toBe(false);

    const migrateSrc = readFileSync(
      path.join(process.cwd(), "scripts/migrate-legacy-storage.mjs"),
      "utf8",
    );
    expect(migrateSrc).toContain('intent: DRY_RUN ? "read" : "write"');
    expect(migrateSrc).toContain("--plan-from-export");
    expect(migrateSrc).not.toMatch(/if \(!DRY_RUN\)[\s\S]*evaluateProductionWriteTarget/);
  });

  it("11. mensagens não expõem refs completas", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-legacy-"));
    tmpDirs.push(dir);
    const result = evaluateLegacyStorageRemoteTarget({
      ...baseInput(dir),
      supabaseUrl: supabaseUrlFor(PROD_REF),
      intent: "read",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(errorMessageIsSafe(result.message)).toBe(true);
      expect(result.message).not.toContain(STAGING_REF);
      expect(result.message).not.toContain(PROD_REF);
    }
  });

  it("12. scripts invocam guard antes da primeira chamada createClient(", () => {
    const repoRoot = process.cwd();
    for (const rel of ["scripts/migrate-legacy-storage.mjs", "scripts/diagnose-legacy-storage.mjs"]) {
      const src = readFileSync(path.join(repoRoot, rel), "utf8");
      const guardIdx = src.indexOf("evaluateLegacyStorageRemoteTarget");
      const clientCallIdx = src.indexOf("createClient(");
      expect(guardIdx).toBeGreaterThan(-1);
      expect(clientCallIdx).toBeGreaterThan(guardIdx);
    }
  });
});

describe("modo dry-run — comportamento estático", () => {
  it("10. não há escrita de storage quando DRY_RUN (caminhos protegidos por if)", () => {
    const src = readFileSync(
      path.join(process.cwd(), "scripts/migrate-legacy-storage.mjs"),
      "utf8",
    );
    expect(src).toContain("if (!DRY_RUN)");
    expect(src).toMatch(/if \(!DRY_RUN\)[\s\S]*copyObject/);
    expect(src).toMatch(/if \(!DRY_RUN\)[\s\S]*markMigrated/);
  });
});
