/**
 * Classifica invocações da Supabase CLI e aplica guard de destino antes de subprocesso.
 */
import {
  LOCAL_DB_WRITE_CONFIRM_ENV,
  evaluateSupabaseRemoteWriteDestination,
  isSupabaseRemoteWriteInvocation,
  readLinkedProjectRef,
  readProductionProjectRefFromConfigToml,
} from "./backend-target-guard.mjs";

const LOCAL_ONLY_HEADS = new Set(["start", "stop", "status", "init"]);
const BLOCKED_HEADS = new Set(["link", "unlink"]);

function isTruthyConfirm(value) {
  return value === "1" || value === "true";
}

/**
 * Detecta `--linked` e `--linked=<valor>` em qualquer posição (não cobre abreviações desconhecidas).
 * @param {string[]} cliArgs
 */
export function cliArgsIncludeLinkedFlag(cliArgs) {
  const tokens = cliArgs.map((part) => part.trim()).filter(Boolean);
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "--linked") return true;
    if (lower.startsWith("--linked=")) return true;
  }
  return false;
}

/**
 * Escrita no Postgres da stack local (Docker), sem `--linked`.
 * @param {string[]} cliArgs
 */
export function isLocalDockerDatabaseMutation(cliArgs) {
  const tokens = cliArgs.map((part) => part.trim()).filter(Boolean);
  if (tokens.length < 2) return false;
  const head = tokens[0].toLowerCase();
  const sub = tokens[1].toLowerCase();
  if (head === "db" && (sub === "reset" || sub === "seed")) return true;
  if (head === "migration" && sub === "up") return true;
  return false;
}

/**
 * @param {NodeJS.ProcessEnv} [shellEnv]
 */
export function evaluateLocalDockerDbWriteConfirmation(shellEnv = process.env) {
  if (!isTruthyConfirm(shellEnv[LOCAL_DB_WRITE_CONFIRM_ENV])) {
    return {
      ok: false,
      code: "local_db_write_confirm_missing",
      message:
        `Escrita no Postgres local (stack Docker) exige ${LOCAL_DB_WRITE_CONFIRM_ENV}=1. ` +
        "Isso confirma intenção operacional apenas — não use --linked e valide URLs loopback após supabase start.",
    };
  }
  return { ok: true };
}

/**
 * @param {string[]} cliArgs
 */
export function evaluateLinkedFlagPolicy(cliArgs) {
  if (cliArgsIncludeLinkedFlag(cliArgs)) {
    return {
      ok: false,
      code: "cli_linked_flag_blocked",
      message:
        "A flag --linked direciona a operação para o projeto remoto linkado. " +
        "Esta invocação foi bloqueada pelo wrapper (use comandos locais sem --linked).",
    };
  }
  return { ok: true };
}

/**
 * @param {string[]} cliArgs
 */
export function isSupabaseCliLocalOnlyInvocation(cliArgs) {
  const tokens = cliArgs.map((part) => part.trim()).filter(Boolean);
  if (tokens.length === 0) return true;

  if (isLocalDockerDatabaseMutation(tokens)) {
    return false;
  }

  const lowered = tokens.map((t) => t.toLowerCase());
  if (lowered.includes("--help") || lowered.includes("-h")) return true;

  const head = lowered[0];
  if (LOCAL_ONLY_HEADS.has(head)) return true;

  if (head === "test" && lowered.includes("db") && lowered.includes("--local")) {
    return true;
  }
  if (head === "gen" && lowered.includes("types") && lowered.includes("--local")) {
    return true;
  }

  return false;
}

/**
 * @typedef {"local_stack_only" | "local_docker_db_write" | "remote_cloud"} SupabaseCliDestinationClass
 */

/**
 * @param {string[]} cliArgs
 * @returns {SupabaseCliDestinationClass}
 */
export function classifySupabaseCliDestination(cliArgs) {
  if (isLocalDockerDatabaseMutation(cliArgs)) {
    return "local_docker_db_write";
  }
  if (isSupabaseCliLocalOnlyInvocation(cliArgs)) {
    return "local_stack_only";
  }
  return "remote_cloud";
}

/**
 * Scripts npm que invocam o binário `supabase` sem o wrapper (bypass).
 * @param {Record<string, string>} scripts
 */
export function findDirectSupabaseCliNpmScripts(scripts) {
  const issues = [];
  for (const [name, command] of Object.entries(scripts ?? {})) {
    const trimmed = command.trim();
    if (/^supabase(\s|$)/.test(trimmed)) {
      issues.push(name);
    }
  }
  return issues;
}

/**
 * @param {string[]} cliArgs
 * @param {{ repoRoot?: string, shellEnv?: NodeJS.ProcessEnv }} [options]
 * @returns {{ ok: false, code: string, message: string } | { ok: true, projectRef?: string, intent?: string, destinationClass?: SupabaseCliDestinationClass }}
 */
export function evaluateSupabaseCliInvocationPolicy(cliArgs, options = {}) {
  const tokens = cliArgs.map((part) => part.trim()).filter(Boolean);
  if (tokens.length === 0) {
    return {
      ok: false,
      code: "cli_args_missing",
      message: "Nenhum argumento passado à Supabase CLI.",
    };
  }

  const head = tokens[0].toLowerCase();
  if (BLOCKED_HEADS.has(head)) {
    return {
      ok: false,
      code: "cli_link_blocked",
      message:
        "supabase link/unlink não é permitido por este wrapper. Execute apenas na fase operacional autorizada, fora dos scripts npm protegidos.",
    };
  }

  const linkedCheck = evaluateLinkedFlagPolicy(tokens);
  if (!linkedCheck.ok) {
    return linkedCheck;
  }

  const destinationClass = classifySupabaseCliDestination(tokens);

  if (destinationClass === "local_stack_only") {
    return { ok: true, destinationClass };
  }

  if (destinationClass === "local_docker_db_write") {
    const localConfirm = evaluateLocalDockerDbWriteConfirmation(options.shellEnv ?? process.env);
    if (!localConfirm.ok) {
      return localConfirm;
    }
    return { ok: true, destinationClass, intent: "local_db_write" };
  }

  const intent = isSupabaseRemoteWriteInvocation(tokens) ? "write" : "read";
  const remote = evaluateSupabaseCliRemoteDestination({
    intent,
    repoRoot: options.repoRoot,
    shellEnv: options.shellEnv,
  });
  if (!remote.ok) {
    return remote;
  }
  return { ...remote, destinationClass: "remote_cloud" };
}

/**
 * @param {{ intent?: "read" | "write", repoRoot?: string, shellEnv?: NodeJS.ProcessEnv }} [input]
 */
export function evaluateSupabaseCliRemoteDestination(input = {}) {
  const repoRoot = input.repoRoot;
  if (!repoRoot) {
    return {
      ok: false,
      code: "repo_root_missing",
      message: "repoRoot ausente para validação de destino da CLI.",
    };
  }

  const env = input.shellEnv ?? process.env;
  const productionRef = readProductionProjectRefFromConfigToml(repoRoot);
  const linkedProjectRef = readLinkedProjectRef(repoRoot);

  const destination = evaluateSupabaseRemoteWriteDestination({
    productionRef,
    linkedProjectRef,
    dbProjectId: env.DB_PROJECT_ID,
    cliTargetRefConfirm: env.TORRES_CLI_TARGET_REF,
    prodDbWriteConfirm: env.TORRES_ALLOW_PROD_DB_WRITE,
  });

  if (!destination.ok) {
    return destination;
  }

  return { ok: true, projectRef: destination.projectRef, intent: input.intent ?? "read" };
}
