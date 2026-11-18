#!/usr/bin/env node
/**
 * Build do frontend com validação de env (sem rede).
 * Produção versionada no modo production é permitida (deploy legítimo).
 * Build de staging exige TORRES_STAGING_BUILD=1 ou --mode staging.
 */
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateFrontendBuildEnv } from "./lib/frontend-build-env.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const userArgs = process.argv.slice(2);

function parseViteMode(argv) {
  const modeFlagIdx = argv.indexOf("--mode");
  if (modeFlagIdx >= 0 && argv[modeFlagIdx + 1]) {
    return argv[modeFlagIdx + 1];
  }
  return "production";
}

const mode = parseViteMode(userArgs);
const check = evaluateFrontendBuildEnv({ repoRoot, mode, shellEnv: process.env });
if (!check.ok) {
  console.error(check.message);
  process.exit(1);
}

const tsc = spawnSync("npx", ["tsc", "-b"], {
  cwd: repoRoot,
  stdio: "inherit",
  shell: process.platform === "win32",
});
if (tsc.status !== 0) {
  process.exit(tsc.status ?? 1);
}

const viteArgs = ["vite", "build", ...userArgs];
const vite = spawnSync(process.platform === "win32" ? "npx.cmd" : "npx", viteArgs, {
  cwd: repoRoot,
  stdio: "inherit",
  env: process.env,
  shell: process.platform === "win32",
});

process.exit(vite.status ?? 1);
