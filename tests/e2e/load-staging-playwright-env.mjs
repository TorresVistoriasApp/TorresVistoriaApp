import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadStagingEnvFromRepo } from "../../scripts/lib/staging-env.mjs";

const repoRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "../..");

/**
 * Usado pelo playwright.config antes do webServer — falha cedo se staging inválido.
 * @returns {Record<string, string>}
 */
export function loadPlaywrightStagingEnv() {
  const stagingPath = path.join(repoRoot, ".env.staging.local");
  if (!fs.existsSync(stagingPath)) {
    throw new Error(
      "Playwright bloqueado: .env.staging.local ausente. Crie a partir de .env.staging.example.",
    );
  }

  const loaded = loadStagingEnvFromRepo(repoRoot);
  if (!loaded.ok) {
    throw new Error(loaded.message);
  }

  return {
    ...loaded.fileVars,
    VITE_DEMO_MODE: "false",
    TORRES_E2E_STAGING: loaded.fileVars.TORRES_E2E_STAGING ?? "1",
    TORRES_STAGING_DEV: "1",
  };
}
