import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  detectShellBackendContradiction,
  loadStagingEnvFromRepo,
  validateStagingFileBackend,
} from "../../../scripts/lib/staging-env.mjs";

const PROD_REF = "aaaaaaaaaaaaaaaaaaaa";
const STAGING_REF = "bbbbbbbbbbbbbbbbbbbb";

function writeStagingFile(dir: string, lines: string[]) {
  fs.writeFileSync(path.join(dir, ".env.staging.local"), lines.join("\n"), "utf8");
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

describe("validateStagingFileBackend", () => {
  it("rejeita arquivo sem URL de API", () => {
    const result = validateStagingFileBackend({}, PROD_REF);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("staging_env_incomplete");
  });

  it("rejeita quando a URL é o mesmo project_id de produção", () => {
    const result = validateStagingFileBackend(
      {
        VITE_API_URL: `https://${PROD_REF}.supabase.co`,
        VITE_API_ANON_KEY: "anon-test-key",
      },
      PROD_REF,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("production_backend");
  });

  it("aceita staging com anon key e ref distinta", () => {
    const result = validateStagingFileBackend(
      {
        VITE_API_URL: `https://${STAGING_REF}.supabase.co`,
        VITE_API_ANON_KEY: "anon-test-key",
      },
      PROD_REF,
    );
    expect(result).toEqual({
      ok: true,
      projectRef: STAGING_REF,
      apiUrl: `https://${STAGING_REF}.supabase.co`,
    });
  });
});

describe("detectShellBackendContradiction", () => {
  it("bloqueia quando VITE_API_URL no shell aponta para outro projeto", () => {
    const fileVars = {
      VITE_API_URL: `https://${STAGING_REF}.supabase.co`,
      VITE_API_ANON_KEY: "k",
    };
    const result = detectShellBackendContradiction(fileVars, {
      VITE_API_URL: `https://${PROD_REF}.supabase.co`,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("shell_env_contradicts_staging");
  });
});

describe("loadStagingEnvFromRepo", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falha se .env.staging.local não existe", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-staging-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const result = loadStagingEnvFromRepo(dir);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("missing_staging_env_file");
  });

  it("carrega arquivo válido de staging", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-staging-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeStagingFile(dir, [
      `VITE_API_URL=https://${STAGING_REF}.supabase.co`,
      "VITE_API_ANON_KEY=anon-test",
      "TORRES_ENV=staging",
    ]);
    const result = loadStagingEnvFromRepo(dir, ".env.staging.local", {});
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.projectRef).toBe(STAGING_REF);
      expect(result.fileVars.VITE_API_URL).toContain(STAGING_REF);
    }
  });
});
