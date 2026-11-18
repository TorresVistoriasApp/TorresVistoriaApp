/**
 * Guardas operacionais — destino Supabase para testes destrutivos e escrita no banco.
 * Usado por scripts Node, Playwright globalSetup e testes unitários.
 */
import fs from "node:fs";
import path from "node:path";

const SUPABASE_CLOUD_HOST_RE = /^[a-z0-9]{10,32}\.supabase\.co$/i;

export const DESTRUCTIVE_TEST_CONFIRM_ENV = "TORRES_ALLOW_DESTRUCTIVE_TESTS";
export const PROD_DB_WRITE_CONFIRM_ENV = "TORRES_ALLOW_PROD_DB_WRITE";
export const PROD_DEV_CONFIRM_ENV = "TORRES_ALLOW_PROD_DEV";
export const CLI_TARGET_REF_ENV = "TORRES_CLI_TARGET_REF";
/** Confirma escrita no Postgres da stack Docker local (`db reset`, `db seed`, `migration up`). Não substitui prova de host; proíba `--linked`. */
export const LOCAL_DB_WRITE_CONFIRM_ENV = "TORRES_LOCAL_DB_WRITE_CONFIRM";
export const TORRES_ENV_VAR = "TORRES_ENV";
export const E2E_STAGING_FLAG_ENV = "TORRES_E2E_STAGING";

const SAFE_ERROR_HINT =
  "Use um projeto Supabase dedicado (referência diferente da produção versionada), .env.staging.local e as flags documentadas em .env.staging.example.";

/**
 * @param {string} apiUrl
 * @returns {{ ok: true, projectRef: string } | { ok: false, code: string, message: string }}
 */
export function extractSupabaseProjectRefFromApiUrl(apiUrl) {
  const trimmed = apiUrl?.trim();
  if (!trimmed) {
    return {
      ok: false,
      code: "missing_api_url",
      message: `URL da API ausente. Defina VITE_API_URL (ou VITE_SUPABASE_URL). ${SAFE_ERROR_HINT}`,
    };
  }

  let hostname;
  try {
    hostname = new URL(trimmed).hostname.toLowerCase();
  } catch {
    return {
      ok: false,
      code: "invalid_api_url",
      message: `URL da API inválida. ${SAFE_ERROR_HINT}`,
    };
  }

  if (hostname === "127.0.0.1" || hostname === "localhost") {
    return {
      ok: false,
      code: "local_backend",
      message:
        "Backend local detectado. Testes destrutivos remotos exigem um projeto Supabase de staging na nuvem (referência distinta da produção).",
    };
  }

  if (!SUPABASE_CLOUD_HOST_RE.test(hostname)) {
    return {
      ok: false,
      code: "unrecognized_host",
      message: `Host da API não reconhecido como Supabase Cloud. ${SAFE_ERROR_HINT}`,
    };
  }

  const projectRef = hostname.split(".")[0];
  if (!projectRef) {
    return {
      ok: false,
      code: "missing_project_ref",
      message: `Não foi possível extrair a referência do projeto. ${SAFE_ERROR_HINT}`,
    };
  }

  return { ok: true, projectRef };
}

/**
 * @param {string} repoRoot
 * @returns {string}
 */
export function readProductionProjectRefFromConfigToml(repoRoot) {
  const configPath = path.join(repoRoot, "supabase", "config.toml");
  const content = fs.readFileSync(configPath, "utf8");
  const match = content.match(/^project_id\s*=\s*"([^"]+)"/m);
  if (!match?.[1]?.trim()) {
    throw new Error(
      "Não foi possível ler project_id de supabase/config.toml (referência de produção versionada).",
    );
  }
  return match[1].trim();
}

/**
 * @param {string} repoRoot
 * @returns {string | null}
 */
export function readLinkedProjectRef(repoRoot) {
  const refPath = path.join(repoRoot, "supabase", ".temp", "project-ref");
  if (!fs.existsSync(refPath)) return null;
  const ref = fs.readFileSync(refPath, "utf8").trim();
  return ref || null;
}

function isTruthyFlag(value) {
  return value === "1" || value === "true";
}

function stagingEnvDeclared(torresEnv) {
  return torresEnv?.trim().toLowerCase() === "staging";
}

/**
 * @param {object} input
 * @param {string} [input.apiUrl]
 * @param {string} [input.torresEnv]
 * @param {string} input.productionRef
 * @param {string} [input.destructiveConfirm]
 * @param {string} [input.prodDbWriteConfirm]
 * @param {"e2e"|"smoke_laudo"|"db_write"} input.operation
 * @param {string} [input.e2eStagingFlag]
 * @param {string | null} [input.linkedProjectRef]
 */
/**
 * @param {{ linkedProjectRef?: string | null, dbProjectId?: string | null }} sources
 * @returns {{ ok: true, projectRef: string } | { ok: false, code: string, message: string }}
 */
export function resolveSupabaseCliWriteTarget(sources = {}) {
  const linked = sources.linkedProjectRef?.trim() || null;
  const fromEnv = sources.dbProjectId?.trim() || process.env.DB_PROJECT_ID?.trim() || null;

  if (linked && fromEnv && linked !== fromEnv) {
    return {
      ok: false,
      code: "db_target_mismatch",
      message:
        "Destino do CLI ambíguo: o projeto linkado localmente difere de DB_PROJECT_ID. Alinhe supabase link e variáveis antes de continuar.",
    };
  }

  const effective = linked ?? fromEnv;
  if (!effective) {
    return {
      ok: false,
      code: "db_target_unknown",
      message:
        "Destino do CLI Supabase não identificado (link local ou DB_PROJECT_ID). Abortado para evitar escrita acidental. " +
        SAFE_ERROR_HINT,
    };
  }

  return { ok: true, projectRef: effective };
}

/**
 * Mascara referência para saída em terminal (pré-voo).
 * @param {string | null | undefined} ref
 */
export function maskProjectRef(ref) {
  const trimmed = ref?.trim();
  if (!trimmed || trimmed.length < 8) return "(indisponível)";
  return `${trimmed.slice(0, 4)}…${trimmed.slice(-4)}`;
}

/**
 * @param {string} resolvedProjectRef
 * @param {string} [confirmedRef]
 */
export function evaluateCliTargetRefConfirmation(resolvedProjectRef, confirmedRef) {
  const confirm = confirmedRef?.trim();
  if (!confirm) {
    return {
      ok: false,
      code: "cli_target_ref_missing",
      message:
        `Confirmação de destino ausente: defina ${CLI_TARGET_REF_ENV} com a mesma referência do projeto que você pretende usar (link local ou DB_PROJECT_ID).`,
    };
  }
  if (confirm !== resolvedProjectRef) {
    return {
      ok: false,
      code: "cli_target_ref_mismatch",
      message:
        `${CLI_TARGET_REF_ENV} não corresponde ao destino resolvido pelo link/DB_PROJECT_ID. Corrija o vínculo, a variável ou a confirmação antes de continuar.`,
    };
  }
  return { ok: true };
}

/**
 * @param {object} input
 * @param {string} input.productionRef
 * @param {string | null} [input.linkedProjectRef]
 * @param {string | null} [input.dbProjectId]
 * @param {string} [input.prodDbWriteConfirm]
 * @param {string} [input.cliTargetRefConfirm]
 */
export function evaluateSupabaseRemoteWriteDestination(input) {
  const resolved = resolveSupabaseCliWriteTarget({
    linkedProjectRef: input.linkedProjectRef,
    dbProjectId: input.dbProjectId,
  });
  if (!resolved.ok) {
    return resolved;
  }

  const confirmCheck = evaluateCliTargetRefConfirmation(
    resolved.projectRef,
    input.cliTargetRefConfirm ?? process.env[CLI_TARGET_REF_ENV],
  );
  if (!confirmCheck.ok) {
    return confirmCheck;
  }

  const prodCheck = evaluateProductionWriteTarget(
    input.productionRef,
    resolved.projectRef,
    input.prodDbWriteConfirm,
  );
  if (!prodCheck.ok) {
    return prodCheck;
  }

  return { ok: true, projectRef: resolved.projectRef };
}

/**
 * @param {string} productionRef
 * @param {string} targetRef
 * @param {string} [prodDbWriteConfirm]
 */
export function evaluateProductionWriteTarget(productionRef, targetRef, prodDbWriteConfirm) {
  if (targetRef === productionRef) {
    if (!isTruthyFlag(prodDbWriteConfirm ?? process.env[PROD_DB_WRITE_CONFIRM_ENV])) {
      return {
        ok: false,
        code: "production_db_write_blocked",
        message:
          `Operação aponta para o projeto de produção versionado. Defina ${PROD_DB_WRITE_CONFIRM_ENV}=1 somente se for intencional e autorizado.`,
      };
    }
  }
  return { ok: true, projectRef: targetRef };
}

export function evaluateDestructiveBackendTarget(input) {
  const { operation, productionRef } = input;

  if (operation === "db_write" || operation === "remote_supabase_write") {
    if (input.explicitProjectRef?.trim()) {
      const targetRef = input.explicitProjectRef.trim();
      const confirmCheck = evaluateCliTargetRefConfirmation(
        targetRef,
        input.cliTargetRefConfirm ?? process.env[CLI_TARGET_REF_ENV],
      );
      if (!confirmCheck.ok) {
        return confirmCheck;
      }
      const prodCheck = evaluateProductionWriteTarget(
        productionRef,
        targetRef,
        input.prodDbWriteConfirm,
      );
      if (!prodCheck.ok) {
        return prodCheck;
      }
      return { ok: true, projectRef: targetRef };
    }

    return evaluateSupabaseRemoteWriteDestination({
      productionRef,
      linkedProjectRef: input.linkedProjectRef,
      dbProjectId: input.dbProjectId,
      prodDbWriteConfirm: input.prodDbWriteConfirm,
      cliTargetRefConfirm: input.cliTargetRefConfirm,
    });
  }

  const extracted = extractSupabaseProjectRefFromApiUrl(input.apiUrl ?? "");
  if (!extracted.ok) {
    return extracted;
  }

  const { projectRef } = extracted;
  const torresEnv = input.torresEnv ?? process.env[TORRES_ENV_VAR];

  if (!stagingEnvDeclared(torresEnv)) {
    return {
      ok: false,
      code: "staging_env_not_declared",
      message: `Defina ${TORRES_ENV_VAR}=staging para testes destrutivos. ${TORRES_ENV_VAR} sozinho não comprova isolamento.`,
    };
  }

  if (projectRef === productionRef) {
    return {
      ok: false,
      code: "production_backend",
      message:
        "O backend configurado corresponde ao projeto de produção versionado. Testes destrutivos bloqueados.",
    };
  }

  if (!isTruthyFlag(input.destructiveConfirm ?? process.env[DESTRUCTIVE_TEST_CONFIRM_ENV])) {
    return {
      ok: false,
      code: "destructive_confirm_missing",
      message: `Confirmação ausente: defina ${DESTRUCTIVE_TEST_CONFIRM_ENV}=1 após validar a referência do projeto de staging.`,
    };
  }

  if (operation === "e2e") {
    if (!isTruthyFlag(input.e2eStagingFlag ?? process.env[E2E_STAGING_FLAG_ENV])) {
      return {
        ok: false,
        code: "e2e_staging_flag_missing",
        message: `E2E bloqueado: defina ${E2E_STAGING_FLAG_ENV}=1 com credenciais exclusivas de staging (E2E_STAGING_*).`,
      };
    }
    const hasStagingCreds = Boolean(
      process.env.E2E_STAGING_INSPECTOR_EMAIL?.trim() &&
        process.env.E2E_STAGING_INSPECTOR_PASSWORD?.trim(),
    );
    if (!hasStagingCreds) {
      return {
        ok: false,
        code: "e2e_staging_credentials_missing",
        message:
          "E2E bloqueado: defina E2E_STAGING_INSPECTOR_EMAIL e E2E_STAGING_INSPECTOR_PASSWORD (contas só de staging).",
      };
    }
  }

  return { ok: true, projectRef };
}

/**
 * @param {Parameters<typeof evaluateDestructiveBackendTarget>[0]} input
 * @returns {void}
 */
export function assertDestructiveBackendTarget(input) {
  const result = evaluateDestructiveBackendTarget(input);
  if (!result.ok) {
    const err = new Error(result.message);
    err.code = result.code;
    throw err;
  }
}

const DB_WRITE_SUBCOMMANDS = new Set(["push", "reset", "seed", "pull"]);
const REMOTE_WRITE_SUBCOMMANDS = new Set(["deploy", "delete"]);

/**
 * @param {string[]} cliArgs
 * @returns {boolean}
 */
export function isSupabaseDbWriteInvocation(cliArgs) {
  return classifySupabaseCliInvocation(cliArgs).kind === "db_write";
}

/**
 * @param {string[]} cliArgs
 * @returns {{ kind: "read" | "db_write" | "functions_write" | "secrets_write" | "config_write" | "unknown" }}
 */
export function classifySupabaseCliInvocation(cliArgs) {
  const tokens = cliArgs.map((part) => part.trim()).filter(Boolean);
  if (tokens.length === 0) return { kind: "unknown" };

  const [head, sub] = tokens;
  const headLower = head.toLowerCase();

  if (headLower === "db" && sub && DB_WRITE_SUBCOMMANDS.has(sub.toLowerCase())) {
    return { kind: "db_write" };
  }
  if (headLower === "migration") {
    const migrationSub = sub?.toLowerCase();
    if (migrationSub === "up" || migrationSub === "repair") {
      return { kind: "db_write" };
    }
  }
  if (headLower === "functions" && sub && REMOTE_WRITE_SUBCOMMANDS.has(sub.toLowerCase())) {
    return { kind: "functions_write" };
  }
  if (headLower === "secrets") {
    const secretsSub = sub?.toLowerCase();
    if (secretsSub === "set" || secretsSub === "unset") {
      return { kind: "secrets_write" };
    }
  }
  if (headLower === "config" && sub?.toLowerCase() === "push") {
    return { kind: "config_write" };
  }

  return { kind: "read" };
}

/**
 * @param {string[]} cliArgs
 * @returns {boolean}
 */
export function isSupabaseRemoteWriteInvocation(cliArgs) {
  const kind = classifySupabaseCliInvocation(cliArgs).kind;
  return (
    kind === "db_write" ||
    kind === "functions_write" ||
    kind === "secrets_write" ||
    kind === "config_write"
  );
}

/**
 * @param {string} message
 * @returns {boolean}
 */
export function errorMessageIsSafe(message) {
  const lower = message.toLowerCase();
  if (/eyJ[a-z0-9_-]{10,}/i.test(message)) return false;
  if (/whsec_|service_role|anon[_-]?key/i.test(lower)) return false;
  if (/password\s*[:=]/i.test(message)) return false;
  if (/[a-z0-9]{20,}\.supabase\.co/i.test(message)) return false;
  return true;
}
