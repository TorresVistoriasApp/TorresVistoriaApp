import path from "node:path";
import {
  CLI_TARGET_REF_ENV,
  PROD_DB_WRITE_CONFIRM_ENV,
  evaluateCliTargetRefConfirmation,
  evaluateProductionWriteTarget,
  extractSupabaseProjectRefFromApiUrl,
  readLinkedProjectRef,
  readProductionProjectRefFromConfigToml,
  resolveSupabaseCliWriteTarget,
} from "./backend-target-guard.mjs";
import { parseEnvFileAtPath } from "./load-env-file.mjs";
import { pickStagingApiUrl } from "./staging-env.mjs";

export const DB_TYPES_LOCAL_CONFIRM_ENV = "TORRES_DB_TYPES_LOCAL";

function isTruthyFlag(value) {
  return value === "1" || value === "true";
}

/**
 * @param {Record<string, string>} fileVars
 * @param {NodeJS.ProcessEnv} shellEnv
 */
function resolveEffectiveDbProjectId(fileVars, shellEnv) {
  const shellId = shellEnv.DB_PROJECT_ID?.trim();
  const fileId = fileVars.DB_PROJECT_ID?.trim();
  if (shellId && fileId && shellId !== fileId) {
    return {
      ok: false,
      code: "db_project_id_mismatch",
      message:
        "DB_PROJECT_ID no shell difere do valor em .env.local. Alinhe ou limpe o shell antes de gerar tipos.",
    };
  }
  return { ok: true, projectId: shellId || fileId || "" };
}

/**
 * @param {object} input
 * @param {string} input.repoRoot
 * @param {NodeJS.ProcessEnv} [input.shellEnv]
 * @param {boolean} [input.localMode]
 */
export function evaluateDbTypesDestination(input) {
  const shellEnv = input.shellEnv ?? process.env;
  const localMode = Boolean(input.localMode);

  if (localMode) {
    if (!isTruthyFlag(shellEnv[DB_TYPES_LOCAL_CONFIRM_ENV])) {
      return {
        ok: false,
        code: "local_types_not_confirmed",
        message: `Geração local de tipos exige ${DB_TYPES_LOCAL_CONFIRM_ENV}=1 (Postgres local explícito).`,
      };
    }
    return { ok: true, mode: "local" };
  }

  const fileVars = parseEnvFileAtPath(path.join(input.repoRoot, ".env.local"));
  const idResolved = resolveEffectiveDbProjectId(fileVars, shellEnv);
  if (!idResolved.ok) {
    return idResolved;
  }

  const linkedProjectRef = readLinkedProjectRef(input.repoRoot);
  const targetResolved = resolveSupabaseCliWriteTarget({
    linkedProjectRef,
    dbProjectId: idResolved.projectId,
  });
  if (!targetResolved.ok) {
    return targetResolved;
  }

  const confirmCheck = evaluateCliTargetRefConfirmation(
    targetResolved.projectRef,
    shellEnv[CLI_TARGET_REF_ENV],
  );
  if (!confirmCheck.ok) {
    return confirmCheck;
  }

  const apiUrl = resolveEffectiveApiUrlForTypes(fileVars, shellEnv);
  if (apiUrl) {
    const fromUrl = extractSupabaseProjectRefFromApiUrl(apiUrl);
    if (!fromUrl.ok) {
      return fromUrl;
    }
    if (fromUrl.projectRef !== targetResolved.projectRef) {
      return {
        ok: false,
        code: "api_url_project_mismatch",
        message:
          "A URL VITE_* configurada não corresponde ao projeto selecionado (link ou DB_PROJECT_ID). Corrija antes de gerar tipos.",
      };
    }
  }

  const productionRef = readProductionProjectRefFromConfigToml(input.repoRoot);
  const prodCheck = evaluateProductionWriteTarget(
    productionRef,
    targetResolved.projectRef,
    shellEnv[PROD_DB_WRITE_CONFIRM_ENV],
  );
  if (!prodCheck.ok) {
    return {
      ok: false,
      code: prodCheck.code,
      message:
        `${prodCheck.message} (Leitura remota de schema para tipos usa a mesma confirmação explícita de produção.)`,
    };
  }

  return { ok: true, mode: "remote", projectRef: targetResolved.projectRef };
}

/**
 * @param {Record<string, string>} fileVars
 * @param {NodeJS.ProcessEnv} shellEnv
 */
function resolveEffectiveApiUrlForTypes(fileVars, shellEnv) {
  const merged = { ...fileVars };
  for (const key of ["VITE_API_URL", "VITE_SUPABASE_URL"]) {
    const shellValue = shellEnv[key]?.trim();
    if (shellValue) merged[key] = shellValue;
  }
  return pickStagingApiUrl(merged);
}
