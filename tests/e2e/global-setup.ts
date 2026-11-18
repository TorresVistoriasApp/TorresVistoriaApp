import fs from "node:fs";
import path from "node:path";
import { assertDestructiveBackendTarget } from "../../scripts/lib/backend-target-guard.mjs";
import { loadStagingEnvFromRepo } from "../../scripts/lib/staging-env.mjs";

export default function globalSetup(): void {
  const repoRoot = path.resolve(import.meta.dirname, "../..");
  const stagingPath = path.join(repoRoot, ".env.staging.local");

  if (!fs.existsSync(stagingPath)) {
    throw new Error(
      "E2E bloqueado: crie .env.staging.local a partir de .env.staging.example. Não use .env.local de produção para testes autenticados.",
    );
  }

  const loaded = loadStagingEnvFromRepo(repoRoot);
  if (!loaded.ok) {
    throw new Error(loaded.message);
  }

  for (const [key, value] of Object.entries(loaded.fileVars)) {
    process.env[key] = value;
  }

  const apiUrl =
    loaded.fileVars.VITE_API_URL ?? loaded.fileVars.VITE_SUPABASE_URL ?? "";

  assertDestructiveBackendTarget({
    operation: "e2e",
    apiUrl,
    productionRef: loaded.productionRef,
    torresEnv: loaded.fileVars.TORRES_ENV ?? process.env.TORRES_ENV,
    destructiveConfirm:
      loaded.fileVars.TORRES_ALLOW_DESTRUCTIVE_TESTS ??
      process.env.TORRES_ALLOW_DESTRUCTIVE_TESTS,
    e2eStagingFlag: loaded.fileVars.TORRES_E2E_STAGING ?? process.env.TORRES_E2E_STAGING,
  });
}
