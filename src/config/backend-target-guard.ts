/**
 * Tipos do guard operacional. Implementação em runtime (Node/CLI/Playwright):
 * `scripts/lib/backend-target-guard.mjs`
 */
export type DestructiveOperation = "e2e" | "smoke_laudo" | "db_write" | "remote_supabase_write";

export type GuardFailureCode =
  | "missing_api_url"
  | "invalid_api_url"
  | "local_backend"
  | "unrecognized_host"
  | "missing_project_ref"
  | "production_backend"
  | "staging_env_not_declared"
  | "destructive_confirm_missing"
  | "e2e_staging_flag_missing"
  | "e2e_staging_credentials_missing"
  | "db_target_unknown"
  | "db_target_mismatch"
  | "production_db_write_blocked";

export type GuardSuccess = { ok: true; projectRef: string };

export type GuardFailure = { ok: false; code: GuardFailureCode; message: string };

export type GuardResult = GuardSuccess | GuardFailure;
