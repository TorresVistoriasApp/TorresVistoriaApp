#!/usr/bin/env node
/**
 * Preview do build estático — valida dist/ (sem rede).
 * A URL do backend já está embutida no bundle pelo último `npm run build`.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanDistForPrivilegedSecrets } from "./lib/frontend-build-env.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const distDir = path.join(repoRoot, "dist");

const scan = scanDistForPrivilegedSecrets(distDir);
if (!scan.ok) {
  console.error(scan.message);
  process.exit(1);
}

const viteArgs = ["vite", "preview", ...process.argv.slice(2)];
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
