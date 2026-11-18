/**
 * Validação de destino para scripts de storage legado (leitura ou escrita remota).
 * Deve rodar antes de createClient / primeira requisição de rede.
 */
import {
  CLI_TARGET_REF_ENV,
  PROD_DB_WRITE_CONFIRM_ENV,
  evaluateSupabaseRemoteWriteDestination,
  extractSupabaseProjectRefFromApiUrl,
  readLinkedProjectRef,
  readProductionProjectRefFromConfigToml,
  resolveSupabaseCliWriteTarget,
} from "./backend-target-guard.mjs";

/**
 * @param {{
 *   repoRoot: string,
 *   supabaseUrl: string,
 *   shellEnv?: NodeJS.ProcessEnv,
 *   intent?: "read" | "write",
 * }} input
 * @returns {{ ok: true, projectRef: string, intent: "read" | "write" } | { ok: false, code: string, message: string }}
 */
export function evaluateLegacyStorageRemoteTarget(input) {
  const intent = input.intent ?? "read";
  const env = input.shellEnv ?? process.env;

  const fromUrl = extractSupabaseProjectRefFromApiUrl(input.supabaseUrl);
  if (!fromUrl.ok) {
    return fromUrl;
  }

  const productionRef = readProductionProjectRefFromConfigToml(input.repoRoot);
  const linkedProjectRef = readLinkedProjectRef(input.repoRoot);
  const dbProjectId = env.DB_PROJECT_ID?.trim() || null;

  const resolved = resolveSupabaseCliWriteTarget({
    linkedProjectRef,
    dbProjectId,
  });
  if (!resolved.ok) {
    return resolved;
  }

  if (fromUrl.projectRef !== resolved.projectRef) {
    return {
      ok: false,
      code: "supabase_url_target_mismatch",
      message:
        "SUPABASE_URL não corresponde ao destino resolvido pelo link local ou DB_PROJECT_ID. Alinhe credenciais e vínculo antes de continuar.",
    };
  }

  const destination = evaluateSupabaseRemoteWriteDestination({
    productionRef,
    linkedProjectRef,
    dbProjectId,
    cliTargetRefConfirm: env[CLI_TARGET_REF_ENV],
    prodDbWriteConfirm: env[PROD_DB_WRITE_CONFIRM_ENV],
  });
  if (!destination.ok) {
    return destination;
  }

  return { ok: true, projectRef: destination.projectRef, intent };
}
