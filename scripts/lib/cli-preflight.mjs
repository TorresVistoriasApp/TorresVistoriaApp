import {
  CLI_TARGET_REF_ENV,
  maskProjectRef,
  readLinkedProjectRef,
  readProductionProjectRefFromConfigToml,
  resolveSupabaseCliWriteTarget,
} from "./backend-target-guard.mjs";

/**
 * Análise local do destino CLI — sem rede e sem invocar supabase.
 * @param {string} repoRoot
 * @param {NodeJS.ProcessEnv} [env]
 */
export function buildCliPreflightReport(repoRoot, env = process.env) {
  const productionRef = readProductionProjectRefFromConfigToml(repoRoot);
  const linkedProjectRef = readLinkedProjectRef(repoRoot);
  const dbProjectId = env.DB_PROJECT_ID?.trim() || null;
  const cliTargetRef = env[CLI_TARGET_REF_ENV]?.trim() || null;

  const resolved = resolveSupabaseCliWriteTarget({
    linkedProjectRef,
    dbProjectId,
  });

  const issues = [];
  if (!resolved.ok) {
    issues.push({ code: resolved.code, message: resolved.message });
  }

  if (resolved.ok && cliTargetRef && cliTargetRef !== resolved.projectRef) {
    issues.push({
      code: "cli_target_ref_mismatch",
      message:
        `${CLI_TARGET_REF_ENV} não corresponde ao destino resolvido (link/DB_PROJECT_ID).`,
    });
  }

  if (resolved.ok && !cliTargetRef) {
    issues.push({
      code: "cli_target_ref_missing",
      message: `${CLI_TARGET_REF_ENV} não definido — operações remotas de escrita exigem confirmação explícita.`,
    });
  }

  let classification = "unknown";
  if (resolved.ok) {
    classification =
      resolved.projectRef === productionRef
        ? "production_versioned"
        : "non_production_resolved";
  } else if (!linkedProjectRef && !dbProjectId) {
    classification = "unknown";
  }

  const linkMatchesProduction =
    Boolean(linkedProjectRef) && linkedProjectRef === productionRef;

  return {
    ok: issues.length === 0,
    classification,
    linkMatchesProduction,
    hasLinkedProjectRef: Boolean(linkedProjectRef),
    hasDbProjectId: Boolean(dbProjectId),
    masked: {
      productionVersioned: maskProjectRef(productionRef),
      linked: maskProjectRef(linkedProjectRef),
      dbProjectId: maskProjectRef(dbProjectId),
      resolved: resolved.ok ? maskProjectRef(resolved.projectRef) : null,
      cliTargetRef: maskProjectRef(cliTargetRef),
    },
    issues,
  };
}
