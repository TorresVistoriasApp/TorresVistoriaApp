#!/usr/bin/env node
/**
 * Desenvolvimento Vite com guard contra backend de produção versionada (.env.local + shell).
 * Não altera .env.local. Exceção só para VITE_AUTH_PROVIDER=torres: ver resolveDevLaunch.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PROD_DEV_CONFIRM_ENV } from "./lib/backend-target-guard.mjs";
import { resolveDevLaunch } from "./lib/local-dev-env.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const launch = resolveDevLaunch(repoRoot, process.env, process.argv.slice(2));

if (!launch.ok) {
  console.error(launch.message);
  if (launch.code === "production_dev_blocked") {
    console.error(
      `Para desenvolvimento intencional contra produção, defina ${PROD_DEV_CONFIRM_ENV}=1 no shell (não versionado).`,
    );
  }
  process.exit(1);
}

if (launch.torres) {
  console.log("Modo Torres: aplicativo sem Supabase (VITE_AUTH_PROVIDER=torres fixado para o Vite).");
}

const viteArgs = ["vite", ...process.argv.slice(2)];
const child = spawn(process.platform === "win32" ? "npx.cmd" : "npx", viteArgs, {
  cwd: repoRoot,
  env: launch.env,
  stdio: "inherit",
  shell: process.platform === "win32",
});

child.on("exit", (code, signal) => {
  if (signal) process.kill(process.pid, signal);
  process.exit(code ?? 1);
});
