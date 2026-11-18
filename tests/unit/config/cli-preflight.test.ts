import fs, { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_TARGET_REF_ENV } from "../../../scripts/lib/backend-target-guard.mjs";
import { buildCliPreflightReport } from "../../../scripts/lib/cli-preflight.mjs";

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

function writeLinkRef(dir: string, ref: string) {
  const tempDir = path.join(dir, "supabase", ".temp");
  fs.mkdirSync(tempDir, { recursive: true });
  fs.writeFileSync(path.join(tempDir, "project-ref"), `${ref}\n`, "utf8");
}

describe("buildCliPreflightReport", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("configuração coerente de staging retorna ok", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-preflight-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const report = buildCliPreflightReport(dir, {
      [CLI_TARGET_REF_ENV]: STAGING_REF,
    });
    expect(report.ok).toBe(true);
    expect(report.classification).toBe("non_production_resolved");
    expect(report.masked.resolved).toContain("…");
    expect(report.masked.resolved).not.toContain(STAGING_REF);
  });

  it("falha quando confirmação diverge do destino resolvido", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-preflight-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const report = buildCliPreflightReport(dir, {
      [CLI_TARGET_REF_ENV]: PROD_REF,
    });
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === "cli_target_ref_mismatch")).toBe(true);
  });

  it("falha quando destino é desconhecido", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-preflight-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const report = buildCliPreflightReport(dir, {});
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === "db_target_unknown")).toBe(true);
  });

  it("falha quando link e DB_PROJECT_ID divergem", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-preflight-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const other = "cccccccccccccccccccc";
    const report = buildCliPreflightReport(dir, {
      DB_PROJECT_ID: other,
      [CLI_TARGET_REF_ENV]: STAGING_REF,
    });
    expect(report.ok).toBe(false);
    expect(report.issues.some((i) => i.code === "db_target_mismatch")).toBe(true);
  });

  it("scripts de pré-voo não importam rede nem child_process", () => {
    const repoRoot = path.resolve(process.cwd());
    const lib = readFileSync(
      path.join(repoRoot, "scripts/lib/cli-preflight.mjs"),
      "utf8",
    );
    const cli = readFileSync(path.join(repoRoot, "scripts/supabase-preflight.mjs"), "utf8");
    for (const src of [lib, cli]) {
      expect(src).not.toMatch(/child_process/);
      expect(src).not.toMatch(/\bfetch\s*\(/);
      expect(src).not.toMatch(/https:\/\//);
    }
    expect(cli).not.toMatch(/spawn\(/);
  });
});
