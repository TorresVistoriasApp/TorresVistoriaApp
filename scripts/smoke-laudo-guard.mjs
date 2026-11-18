/**
 * Pré-condições do futuro smoke de laudo oficial — não emite laudo nem chama Edge Functions.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertDestructiveBackendTarget } from "./lib/backend-target-guard.mjs";
import { loadStagingEnvFromRepo } from "./lib/staging-env.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

if (!fs.existsSync(path.join(repoRoot, ".env.staging.local"))) {
  console.error(
    "Smoke bloqueado: crie .env.staging.local a partir de .env.staging.example (não use .env.local de produção).",
  );
  process.exit(1);
}

const loaded = loadStagingEnvFromRepo(repoRoot);
if (!loaded.ok) {
  console.error(loaded.message);
  process.exit(1);
}

for (const [key, value] of Object.entries(loaded.fileVars)) {
  process.env[key] = value;
}

const apiUrl =
  loaded.fileVars.VITE_API_URL ?? loaded.fileVars.VITE_SUPABASE_URL ?? "";

try {
  assertDestructiveBackendTarget({
    operation: "smoke_laudo",
    apiUrl,
    productionRef: loaded.productionRef,
    torresEnv: loaded.fileVars.TORRES_ENV ?? process.env.TORRES_ENV,
    destructiveConfirm:
      loaded.fileVars.TORRES_ALLOW_DESTRUCTIVE_TESTS ??
      process.env.TORRES_ALLOW_DESTRUCTIVE_TESTS,
  });
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(
    "\nSmoke de laudo ainda não executa emissão. Corrija o ambiente antes de implementar o fluxo completo.",
  );
  process.exit(1);
}

console.log(
  "Pré-validação do smoke de laudo: OK (referência distinta da produção e flags destrutivas presentes).",
);
console.log("A emissão oficial do PDF não foi executada neste comando.");
