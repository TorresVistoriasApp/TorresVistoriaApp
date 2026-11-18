#!/usr/bin/env node
/**
 * Pré-voo local do destino Supabase CLI — sem rede, sem supabase link/push.
 */
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLI_TARGET_REF_ENV } from "./lib/backend-target-guard.mjs";
import { buildCliPreflightReport } from "./lib/cli-preflight.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const report = buildCliPreflightReport(repoRoot);

console.log("Pré-voo Supabase (somente evidências locais — não comprova projeto remoto)");
console.log(`  Produção versionada (config.toml): ${report.masked.productionVersioned}`);
console.log(`  Link local (project-ref):          ${report.masked.linked}`);
console.log(`  DB_PROJECT_ID (shell):             ${report.masked.dbProjectId}`);
console.log(`  Destino resolvido:                 ${report.masked.resolved ?? "(não resolvido)"}`);
console.log(`  ${CLI_TARGET_REF_ENV}:             ${report.masked.cliTargetRef}`);
console.log(`  Classificação:                     ${report.classification}`);

if (report.linkMatchesProduction) {
  console.log(
    "\nAviso: o link local coincide com a produção versionada. Escritas remotas exigem autorização explícita de produção.",
  );
}

if (!report.ok) {
  console.error("\nInconsistências detectadas:");
  for (const issue of report.issues) {
    console.error(`  - [${issue.code}] ${issue.message}`);
  }
  console.error(
    "\nCorrija o ambiente antes de db:push, functions deploy ou outras escritas remotas via npm run supabase:cli.",
  );
  console.error("Comandos diretos npx supabase podem contornar estes guards.");
  process.exit(1);
}

console.log("\nContexto local coerente para confirmação de destino (não substitui staging isolado nem autorização de escrita).");
process.exit(0);
