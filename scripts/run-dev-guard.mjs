#!/usr/bin/env node
/**
 * Desenvolvimento Vite com guard contra backend de produção versionada (.env.local + shell).
 * Não altera .env.local.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROD_DEV_CONFIRM_ENV } from "./lib/backend-target-guard.mjs";
import { loadAndValidateLocalDevEnv } from "./lib/local-dev-env.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const validated = loadAndValidateLocalDevEnv(repoRoot);

if (!validated.ok) {
  console.error(validated.message);
  if (validated.code === "production_dev_blocked") {
    console.error(
      `Para desenvolvimento intencional contra produção, defina ${PROD_DEV_CONFIRM_ENV}=1 no shell (não versionado).`,
    );
  }
  process.exit(1);
}

const viteArgs = ["vite", ...process.argv.slice(2)];
const child = spawn(process.platform === "win32" ? "npx.cmd" : "npx", viteArgs, {
  cwd: repoRoot,
  env: process.env,
  stdio: "inherit",
  shell: process.platform === "win32",
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
