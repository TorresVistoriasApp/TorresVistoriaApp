#!/usr/bin/env node
/**
 * Desenvolvimento Vite isolado em staging (.env.staging.local exclusivo).
 * Não altera .env.local. Não inicia se o backend for produção versionada.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadStagingEnvFromRepo } from "./lib/staging-env.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const loaded = loadStagingEnvFromRepo(repoRoot);
if (!loaded.ok) {
  console.error(loaded.message);
  if (
    loaded.code === "staging_env_incomplete" ||
    loaded.code === "production_backend" ||
    loaded.code === "missing_api_url"
  ) {
    console.error("Crie .env.staging.local a partir de .env.staging.example.");
  }
  process.exit(1);
}

const childEnv = { ...process.env };
for (const [key, value] of Object.entries(loaded.fileVars)) {
  childEnv[key] = value;
}
childEnv.TORRES_STAGING_DEV = "1";
childEnv.TORRES_ENV = childEnv.TORRES_ENV?.trim() || "staging";

const viteArgs = ["vite", ...process.argv.slice(2)];
const child = spawn(process.platform === "win32" ? "npx.cmd" : "npx", viteArgs, {
  cwd: repoRoot,
  env: childEnv,
  stdio: "inherit",
  shell: process.platform === "win32",
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
