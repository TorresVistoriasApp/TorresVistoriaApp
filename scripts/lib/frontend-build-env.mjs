import fs from "node:fs";
import path from "node:path";
import {
  readProductionProjectRefFromConfigToml,
} from "./backend-target-guard.mjs";
import { parseEnvFileAtPath } from "./load-env-file.mjs";
import { evaluateDevBackendTarget, resolveEffectiveDevApiUrl } from "./local-dev-env.mjs";
import {
  detectShellBackendContradiction,
  pickStagingApiUrl,
  validateStagingFileBackend,
} from "./staging-env.mjs";

export const STAGING_BUILD_FLAG_ENV = "TORRES_STAGING_BUILD";

const PRIVILEGED_VITE_PATTERNS = [
  /service[_-]?role/i,
  /SUPABASE_SERVICE_ROLE/i,
  /sb_secret_/i,
];

/**
 * Mescla camadas de env do Vite (arquivos mais específicos sobrescrevem).
 * @param {string} repoRoot
 * @param {string} mode
 */
export function mergeViteEnvFileLayers(repoRoot, mode = "production") {
  const layers = [
    ".env",
    ".env.local",
    `.env.${mode}`,
    `.env.${mode}.local`,
  ];
  const merged = {};
  for (const rel of layers) {
    Object.assign(merged, parseEnvFileAtPath(path.join(repoRoot, rel)));
  }
  return merged;
}

/**
 * @param {Record<string, string>} fileVars
 * @param {NodeJS.ProcessEnv} shellEnv
 */
export function applyShellOverridesToEnv(fileVars, shellEnv = process.env) {
  const merged = { ...fileVars };
  for (const [key, value] of Object.entries(shellEnv)) {
    if (value !== undefined && key.startsWith("VITE_")) {
      merged[key] = value;
    }
  }
  if (shellEnv.TORRES_ENV?.trim()) {
    merged.TORRES_ENV = shellEnv.TORRES_ENV.trim();
  }
  if (shellEnv[STAGING_BUILD_FLAG_ENV]?.trim()) {
    merged[STAGING_BUILD_FLAG_ENV] = shellEnv[STAGING_BUILD_FLAG_ENV].trim();
  }
  return merged;
}

/**
 * @param {Record<string, string>} vars
 */
export function findPrivilegedViteEnvLeak(vars) {
  for (const [key, value] of Object.entries(vars)) {
    if (!key.startsWith("VITE_")) continue;
    const combined = `${key}=${value}`;
    for (const pattern of PRIVILEGED_VITE_PATTERNS) {
      if (pattern.test(combined)) {
        return {
          ok: false,
          code: "privileged_vite_env",
          message:
            "Variável VITE_* parece conter credencial privilegiada. Apenas chaves anon/public podem ir para o bundle do navegador.",
        };
      }
    }
  }
  return { ok: true };
}

function isTruthyFlag(value) {
  return value === "1" || value === "true";
}

/**
 * @param {{
 *   repoRoot: string,
 *   mode?: string,
 *   shellEnv?: NodeJS.ProcessEnv,
 * }} input
 */
export function evaluateFrontendBuildEnv(input) {
  const mode = input.mode ?? "production";
  const shellEnv = input.shellEnv ?? process.env;
  const fileLayers = mergeViteEnvFileLayers(input.repoRoot, mode);
  const effectiveVars = applyShellOverridesToEnv(fileLayers, shellEnv);
  const productionRef = readProductionProjectRefFromConfigToml(input.repoRoot);

  const privileged = findPrivilegedViteEnvLeak(effectiveVars);
  if (!privileged.ok) return privileged;

  const shellCheck = detectShellBackendContradiction(fileLayers, shellEnv);
  if (!shellCheck.ok) return shellCheck;

  const stagingBuild =
    isTruthyFlag(effectiveVars[STAGING_BUILD_FLAG_ENV]) ||
    isTruthyFlag(shellEnv[STAGING_BUILD_FLAG_ENV]) ||
    mode === "staging";

  if (stagingBuild) {
    const stagingCheck = validateStagingFileBackend(effectiveVars, productionRef);
    if (!stagingCheck.ok) return stagingCheck;
    return { ok: true, mode, intent: "staging_build", projectRef: stagingCheck.projectRef };
  }

  if (mode === "development") {
    const devCheck = evaluateDevBackendTarget({
      fileVars: fileLayers,
      productionRef,
      shellEnv,
      prodDevConfirm: shellEnv.TORRES_ALLOW_PROD_DEV,
    });
    if (!devCheck.ok) return devCheck;
    return { ok: true, mode, intent: "development_build", projectRef: devCheck.projectRef };
  }

  const effectiveUrl = resolveEffectiveDevApiUrl(fileLayers, shellEnv);
  const torresEnv = (effectiveVars.TORRES_ENV ?? shellEnv.TORRES_ENV ?? "").toLowerCase();
  if (torresEnv === "staging" && effectiveUrl) {
    const stagingCheck = validateStagingFileBackend(effectiveVars, productionRef);
    if (!stagingCheck.ok) return stagingCheck;
  }

  return { ok: true, mode, intent: "production_build", projectRef: null };
}

/**
 * Varre artefatos JS do build em busca de vazamento óbvio de credencial privilegiada.
 * @param {string} distDir
 */
export function scanDistForPrivilegedSecrets(distDir) {
  if (!fs.existsSync(distDir) || !fs.existsSync(path.join(distDir, "index.html"))) {
    return {
      ok: false,
      code: "dist_missing",
      message: "Diretório dist/ ausente ou incompleto. Execute npm run build antes do preview.",
    };
  }

  const assetsDir = path.join(distDir, "assets");
  if (!fs.existsSync(assetsDir)) {
    return { ok: true };
  }

  const forbidden = [
    /SUPABASE_SERVICE_ROLE/i,
    /service_role_key/i,
    /sb_secret_/i,
    /whsec_[a-zA-Z0-9]{12,}/i,
  ];
  for (const name of fs.readdirSync(assetsDir)) {
    if (!name.endsWith(".js")) continue;
    const content = fs.readFileSync(path.join(assetsDir, name), "utf8");
    for (const pattern of forbidden) {
      if (pattern.test(content)) {
        return {
          ok: false,
          code: "privileged_secret_in_bundle",
          message:
            "O bundle em dist/ contém padrão de credencial privilegiada. Revise variáveis VITE_* antes de publicar.",
        };
      }
    }
  }

  return { ok: true };
}
