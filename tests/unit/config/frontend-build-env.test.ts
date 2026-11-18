import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { errorMessageIsSafe } from "../../../scripts/lib/backend-target-guard.mjs";
import {
  STAGING_BUILD_FLAG_ENV,
  evaluateFrontendBuildEnv,
  findPrivilegedViteEnvLeak,
  mergeViteEnvFileLayers,
  scanDistForPrivilegedSecrets,
} from "../../../scripts/lib/frontend-build-env.mjs";

const PROD_REF = "aaaaaaaaaaaaaaaaaaaa";
const STAGING_REF = "bbbbbbbbbbbbbbbbbbbb";

function writeConfigToml(dir: string, projectId: string) {
  const supabaseDir = path.join(dir, "supabase");
  fs.mkdirSync(supabaseDir, { recursive: true });
  fs.writeFileSync(
    path.join(supabaseDir, "config.toml"),
    `project_id = "${projectId}"\n`,
    "utf8",
  );
}

describe("findPrivilegedViteEnvLeak", () => {
  it("rejeita VITE_* com service role", () => {
    const result = findPrivilegedViteEnvLeak({
      VITE_API_ANON_KEY: "service_role_leak",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("privileged_vite_env");
  });
});

describe("evaluateFrontendBuildEnv", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("modo development bloqueia URL de produção sem confirmação", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-fe-build-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    fs.writeFileSync(
      path.join(dir, ".env.development.local"),
      `VITE_API_URL=https://${PROD_REF}.supabase.co\nVITE_API_ANON_KEY=anon\n`,
      "utf8",
    );
    const result = evaluateFrontendBuildEnv({
      repoRoot: dir,
      mode: "development",
      shellEnv: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("production_dev_blocked");
  });

  it("build staging exige backend não-prod", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-fe-build-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    fs.writeFileSync(
      path.join(dir, ".env.production"),
      `VITE_API_URL=https://${PROD_REF}.supabase.co\nVITE_API_ANON_KEY=anon\n`,
      "utf8",
    );
    const result = evaluateFrontendBuildEnv({
      repoRoot: dir,
      mode: "production",
      shellEnv: { [STAGING_BUILD_FLAG_ENV]: "1" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("production_backend");
  });

  it("build production permite URL de produção versionada", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-fe-build-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    fs.writeFileSync(
      path.join(dir, ".env.production"),
      `VITE_API_URL=https://${PROD_REF}.supabase.co\nVITE_API_ANON_KEY=anon\n`,
      "utf8",
    );
    const result = evaluateFrontendBuildEnv({
      repoRoot: dir,
      mode: "production",
      shellEnv: {},
    });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.intent).toBe("production_build");
  });

  it("bloqueia shell divergente do arquivo", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-fe-build-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    fs.writeFileSync(
      path.join(dir, ".env.production"),
      `VITE_API_URL=https://${STAGING_REF}.supabase.co\n`,
      "utf8",
    );
    const result = evaluateFrontendBuildEnv({
      repoRoot: dir,
      mode: "production",
      shellEnv: { VITE_API_URL: `https://${PROD_REF}.supabase.co` },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("shell_env_contradicts_staging");
  });

  it("TORRES_ENV=staging no build production valida backend de staging", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-fe-build-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    fs.writeFileSync(
      path.join(dir, ".env.production"),
      `VITE_API_URL=https://${PROD_REF}.supabase.co\nVITE_API_ANON_KEY=anon\nTORRES_ENV=staging\n`,
      "utf8",
    );
    const result = evaluateFrontendBuildEnv({
      repoRoot: dir,
      mode: "production",
      shellEnv: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("production_backend");
  });

  it("mensagens não expõem secrets", () => {
    const result = findPrivilegedViteEnvLeak({
      VITE_X: "service_role_abc",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(errorMessageIsSafe(result.message)).toBe(true);
      expect(result.message).not.toContain("abc");
    }
  });
});

describe("scanDistForPrivilegedSecrets", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falha se dist ausente", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-fe-dist-"));
    tmpDirs.push(dir);
    const result = scanDistForPrivilegedSecrets(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("dist_missing");
  });

  it("detecta service_role no bundle", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-fe-dist-"));
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, "index.html"), "<!doctype html>", "utf8");
    const assets = path.join(dir, "assets");
    fs.mkdirSync(assets, { recursive: true });
    fs.writeFileSync(path.join(assets, "index-abc.js"), "var x='SUPABASE_SERVICE_ROLE_KEY';", "utf8");
    const result = scanDistForPrivilegedSecrets(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("privileged_secret_in_bundle");
  });
});

describe("scripts npm protegidos", () => {
  it("build e preview passam por guards", () => {
    const pkg = JSON.parse(readFileSync(path.join(process.cwd(), "package.json"), "utf8"));
    expect(pkg.scripts.build).toContain("run-build-guard");
    expect(pkg.scripts.preview).toContain("run-preview-guard");
  });

  it("mergeViteEnvFileLayers respeita modo", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-fe-merge-"));
    fs.writeFileSync(path.join(dir, ".env.production"), "VITE_FF_TEST=prod\n", "utf8");
    const merged = mergeViteEnvFileLayers(dir, "production");
    expect(merged.VITE_FF_TEST).toBe("prod");
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
