import path from "node:path";
import {
  PROD_DEV_CONFIRM_ENV,
  extractSupabaseProjectRefFromApiUrl,
  readProductionProjectRefFromConfigToml,
} from "./backend-target-guard.mjs";
import { parseEnvFileAtPath } from "./load-env-file.mjs";
import { detectShellBackendContradiction } from "./staging-env.mjs";

function isTruthyFlag(value) {
  return value === "1" || value === "true";
}

/**
 * URL efetiva que o Vite verá (process.env tem prioridade sobre .env.local no disco).
 * @param {Record<string, string>} fileVars
 * @param {NodeJS.ProcessEnv} shellEnv
 */
export function resolveEffectiveDevApiUrl(fileVars, shellEnv = process.env) {
  for (const key of ["VITE_API_URL", "VITE_SUPABASE_URL"]) {
    const shellValue = shellEnv[key]?.trim();
    if (shellValue) return shellValue;
    const fileValue = fileVars[key]?.trim();
    if (fileValue) return fileValue;
  }
  return "";
}

/**
 * @param {object} input
 * @param {Record<string, string>} input.fileVars
 * @param {string} input.productionRef
 * @param {NodeJS.ProcessEnv} [input.shellEnv]
 * @param {string} [input.prodDevConfirm]
 */
export function evaluateDevBackendTarget(input) {
  const shellEnv = input.shellEnv ?? process.env;
  const shellCheck = detectShellBackendContradiction(input.fileVars, shellEnv);
  if (!shellCheck.ok) {
    return shellCheck;
  }

  const apiUrl = resolveEffectiveDevApiUrl(input.fileVars, shellEnv);
  if (!apiUrl) {
    return { ok: true, projectRef: null };
  }

  const extracted = extractSupabaseProjectRefFromApiUrl(apiUrl);
  if (!extracted.ok) {
    return extracted;
  }

  if (extracted.projectRef === input.productionRef) {
    const confirm = input.prodDevConfirm ?? shellEnv[PROD_DEV_CONFIRM_ENV];
    if (!isTruthyFlag(confirm)) {
      return {
        ok: false,
        code: "production_dev_blocked",
        message:
          `O backend efetivo de desenvolvimento corresponde ao projeto de produção versionado. Defina ${PROD_DEV_CONFIRM_ENV}=1 somente se for intencional e autorizado.`,
      };
    }
  }

  return { ok: true, projectRef: extracted.projectRef };
}

/**
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} [shellEnv]
 */
export function loadAndValidateLocalDevEnv(repoRoot, shellEnv = process.env) {
  const envPath = path.join(repoRoot, ".env.local");
  const fileVars = parseEnvFileAtPath(envPath);
  const productionRef = readProductionProjectRefFromConfigToml(repoRoot);

  const check = evaluateDevBackendTarget({
    fileVars,
    productionRef,
    shellEnv,
    prodDevConfirm: shellEnv[PROD_DEV_CONFIRM_ENV],
  });

  if (!check.ok) {
    return { ...check, fileVars, envFilePath: envPath, productionRef };
  }

  return {
    ok: true,
    fileVars,
    envFilePath: envPath,
    productionRef,
    projectRef: check.projectRef,
    effectiveApiUrl: resolveEffectiveDevApiUrl(fileVars, shellEnv) || null,
  };
}
