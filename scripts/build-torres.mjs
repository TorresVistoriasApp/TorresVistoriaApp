#!/usr/bin/env node
/**
 * Build de produção do frontend no modo Torres, em dist-torres/ (Bloco 4A). O `npm run build` (Vercel/Supabase) não
 * muda. Regras em scripts/lib/torres-build.mjs. Sem rede.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanTorresBundle, TORRES_PRODUCTION_BUILD_ENV } from "./lib/torres-build.mjs";

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "dist-torres");
const run = (script, args, env = process.env) => {
  const result = spawnSync(process.execPath, [path.join(root, script), ...args], { cwd: root, stdio: "inherit", env });
  if (result.status !== 0) process.exit(result.status ?? 1);
};

run("node_modules/typescript/bin/tsc", ["-b"]);
run("node_modules/vite/bin/vite.js", ["build", "--mode", "production", "--outDir", outDir, "--emptyOutDir"], {
  ...process.env,
  [TORRES_PRODUCTION_BUILD_ENV]: "1",
  VITE_AUTH_PROVIDER: "torres",
});

const problems = scanTorresBundle(outDir);
if (problems.length > 0) {
  // Nada reprovado fica pronto para publicar.
  fs.rmSync(outDir, { recursive: true, force: true });
  console.error(`Build Torres recusado e removido:\n- ${problems.join("\n- ")}`);
  process.exit(1);
}
console.log("Build Torres pronto em dist-torres/ (sem Supabase e sem segredos).");
