import fs from "node:fs";
import path from "node:path";
import {
  extractSupabaseProjectRefFromApiUrl,
  readProductionProjectRefFromConfigToml,
} from "./backend-target-guard.mjs";
import { parseEnvFileAtPath } from "./load-env-file.mjs";

const STAGING_API_KEYS = ["VITE_API_URL", "VITE_SUPABASE_URL"];
const STAGING_ANON_KEYS = ["VITE_API_ANON_KEY", "VITE_SUPABASE_ANON_KEY"];

/**
 * @param {Record<string, string>} vars
 */
export function pickStagingApiUrl(vars) {
  for (const key of STAGING_API_KEYS) {
    const value = vars[key]?.trim();
    if (value) return value;
  }
  return "";
}

/**
 * @param {Record<string, string>} vars
 */
export function pickStagingAnonKey(vars) {
  for (const key of STAGING_ANON_KEYS) {
    const value = vars[key]?.trim();
    if (value) return value;
  }
  return "";
}

/**
 * @param {Record<string, string>} fileVars
 * @param {string} productionRef
 */
export function validateStagingFileBackend(fileVars, productionRef) {
  const apiUrl = pickStagingApiUrl(fileVars);
  if (!apiUrl) {
    return {
      ok: false,
      code: "staging_env_incomplete",
      message:
        "Arquivo de staging incompleto: defina VITE_API_URL (ou VITE_SUPABASE_URL) com o backend de staging.",
    };
  }
  if (!pickStagingAnonKey(fileVars)) {
    return {
      ok: false,
      code: "staging_env_incomplete",
      message:
        "Arquivo de staging incompleto: defina VITE_API_ANON_KEY (ou VITE_SUPABASE_ANON_KEY).",
    };
  }

  const extracted = extractSupabaseProjectRefFromApiUrl(apiUrl);
  if (!extracted.ok) {
    return extracted;
  }
  if (extracted.projectRef === productionRef) {
    return {
      ok: false,
      code: "production_backend",
      message:
        "O backend no arquivo de staging corresponde ao projeto de produção versionado. Use um projeto dedicado.",
    };
  }

  return { ok: true, projectRef: extracted.projectRef, apiUrl };
}

/**
 * @param {Record<string, string>} fileVars
 * @param {NodeJS.ProcessEnv} shellEnv
 */
export function detectShellBackendContradiction(fileVars, shellEnv = process.env) {
  const fileUrl = pickStagingApiUrl(fileVars);
  if (!fileUrl) return { ok: true };

  const fileExtracted = extractSupabaseProjectRefFromApiUrl(fileUrl);
  if (!fileExtracted.ok) return { ok: true };

  for (const key of STAGING_API_KEYS) {
    const shellValue = shellEnv[key]?.trim();
    if (!shellValue || shellValue === fileVars[key]?.trim()) continue;

    const shellExtracted = extractSupabaseProjectRefFromApiUrl(shellValue);
    if (!shellExtracted.ok) continue;

    if (shellExtracted.projectRef !== fileExtracted.projectRef) {
      return {
        ok: false,
        code: "shell_env_contradicts_staging",
        message:
          `Variável de shell ${key} aponta para outro projeto Supabase que o arquivo de staging. Limpe o shell ou use um terminal novo antes de E2E/dev:staging.`,
      };
    }
  }

  return { ok: true };
}

/**
 * @param {string} repoRoot
 * @param {string} [relativePath]
 * @param {NodeJS.ProcessEnv} [shellEnv]
 */
export function loadStagingEnvFromRepo(
  repoRoot,
  relativePath = ".env.staging.local",
  shellEnv = process.env,
) {
  const fullPath = path.join(repoRoot, relativePath);
  if (!fs.existsSync(fullPath)) {
    return {
      ok: false,
      code: "missing_staging_env_file",
      message:
        "Arquivo .env.staging.local ausente. Crie a partir de .env.staging.example (não use .env.local de produção).",
    };
  }
  const fileVars = parseEnvFileAtPath(fullPath);
  const productionRef = readProductionProjectRefFromConfigToml(repoRoot);

  const fileCheck = validateStagingFileBackend(fileVars, productionRef);
  if (!fileCheck.ok) {
    return fileCheck;
  }

  const shellCheck = detectShellBackendContradiction(fileVars, shellEnv);
  if (!shellCheck.ok) {
    return shellCheck;
  }

  return {
    ok: true,
    fileVars,
    productionRef,
    projectRef: fileCheck.projectRef,
    envFilePath: fullPath,
  };
}
