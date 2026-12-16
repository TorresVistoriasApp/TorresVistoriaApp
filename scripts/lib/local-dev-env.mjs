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

export const AUTH_PROVIDER_ENV = "VITE_AUTH_PROVIDER";
const TORRES_PROVIDER = "torres";

/**
 * Subcomandos do Vite que não sobem o servidor de desenvolvimento. A exceção do
 * modo Torres não vale para eles: `preview` serviria um `dist` Supabase já pronto.
 */
const NON_SERVE_COMMANDS = new Set(["build", "preview", "optimize"]);

/**
 * O provedor declarado é EXATAMENTE `torres`? Shell tem precedência sobre o
 * arquivo, como no Vite; uma variável de shell presente, mesmo vazia, decide.
 * Espaço, maiúscula, aspas ou comentário na linha → não é Torres (falha fechada).
 * @param {Record<string, string>} fileVars
 * @param {NodeJS.ProcessEnv} [shellEnv]
 */
export function isTorresDevProvider(fileVars, shellEnv = process.env) {
  return (shellEnv[AUTH_PROVIDER_ENV] ?? fileVars[AUTH_PROVIDER_ENV]) === TORRES_PROVIDER;
}

/**
 * Decide se `npm run dev` pode iniciar e com qual ambiente.
 *
 * Única exceção à proteção de produção: provedor exatamente `torres`, no servidor
 * de desenvolvimento. O modo Torres não importa nem inicializa o cliente Supabase
 * (regra B1), então a URL do arquivo não é usada. As demais recusas (URL inválida,
 * shell contraditório) continuam valendo, e o provedor vai FIXADO para o Vite:
 * nenhum outro arquivo `.env*` consegue voltar ao Supabase depois da exceção.
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} [shellEnv]
 * @param {string[]} [viteArgs]
 */
export function resolveDevLaunch(repoRoot, shellEnv = process.env, viteArgs = []) {
  const validated = loadAndValidateLocalDevEnv(repoRoot, shellEnv);
  const torres =
    isTorresDevProvider(validated.fileVars, shellEnv) && !viteArgs.some((arg) => NON_SERVE_COMMANDS.has(arg));

  if (!validated.ok && !(torres && validated.code === "production_dev_blocked")) {
    return { ok: false, code: validated.code, message: validated.message };
  }
  return { ok: true, torres, env: torres ? { ...shellEnv, [AUTH_PROVIDER_ENV]: TORRES_PROVIDER } : shellEnv };
}
