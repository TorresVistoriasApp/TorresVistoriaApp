import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { CLI_TARGET_REF_ENV } from "../../../scripts/lib/backend-target-guard.mjs";
import {
  DB_TYPES_LOCAL_CONFIRM_ENV,
  evaluateDbTypesDestination,
} from "../../../scripts/lib/db-types-guard.mjs";
import { errorMessageIsSafe } from "../../../scripts/lib/backend-target-guard.mjs";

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

describe("evaluateDbTypesDestination", () => {
  const tmpDirs: string[] = [];

  afterEach(() => {
    for (const dir of tmpDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("falha em modo local sem confirmação explícita", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-dbtypes-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const result = evaluateDbTypesDestination({ repoRoot: dir, localMode: true, shellEnv: {} });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("local_types_not_confirmed");
  });

  it("aceita modo local com TORRES_DB_TYPES_LOCAL=1", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-dbtypes-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const result = evaluateDbTypesDestination({
      repoRoot: dir,
      localMode: true,
      shellEnv: { [DB_TYPES_LOCAL_CONFIRM_ENV]: "1" },
    });
    expect(result).toEqual({ ok: true, mode: "local" });
  });

  it("falha quando destino remoto não pode ser resolvido", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-dbtypes-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    const result = evaluateDbTypesDestination({ repoRoot: dir, localMode: false, shellEnv: {} });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("db_target_unknown");
  });

  it("bloqueia produção remota sem TORRES_ALLOW_PROD_DB_WRITE", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-dbtypes-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, PROD_REF);
    const result = evaluateDbTypesDestination({
      repoRoot: dir,
      localMode: false,
      shellEnv: { DB_PROJECT_ID: PROD_REF, [CLI_TARGET_REF_ENV]: PROD_REF },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("production_db_write_blocked");
      expect(errorMessageIsSafe(result.message)).toBe(true);
    }
  });

  it("detecta divergência entre URL VITE_* e DB_PROJECT_ID", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-dbtypes-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    fs.writeFileSync(
      path.join(dir, ".env.local"),
      `DB_PROJECT_ID=${STAGING_REF}\nVITE_API_URL=https://${PROD_REF}.supabase.co\n`,
      "utf8",
    );
    const result = evaluateDbTypesDestination({
      repoRoot: dir,
      localMode: false,
      shellEnv: { [CLI_TARGET_REF_ENV]: STAGING_REF },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("api_url_project_mismatch");
  });

  it("bloqueia remoto sem TORRES_CLI_TARGET_REF", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-dbtypes-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    const result = evaluateDbTypesDestination({
      repoRoot: dir,
      localMode: false,
      shellEnv: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("cli_target_ref_missing");
  });

  it("permite staging remoto quando link e URL alinhados", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "torres-dbtypes-"));
    tmpDirs.push(dir);
    writeConfigToml(dir, PROD_REF);
    writeLinkRef(dir, STAGING_REF);
    fs.writeFileSync(
      path.join(dir, ".env.local"),
      `VITE_API_URL=https://${STAGING_REF}.supabase.co\n`,
      "utf8",
    );
    const result = evaluateDbTypesDestination({
      repoRoot: dir,
      localMode: false,
      shellEnv: { [CLI_TARGET_REF_ENV]: STAGING_REF },
    });
    expect(result).toEqual({ ok: true, mode: "remote", projectRef: STAGING_REF });
  });
});
