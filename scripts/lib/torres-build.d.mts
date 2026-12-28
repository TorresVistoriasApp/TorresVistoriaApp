export const TORRES_PRODUCTION_BUILD_ENV: "TORRES_PRODUCTION_BUILD";
export const TORRES_BUILD_ALLOWED_ENV: readonly string[];
export function torresProductionBuildRequested(env?: Record<string, string | undefined>): boolean;
export function assertTorresProductionBuild(input: { mode: string; viteEnv: Record<string, string> }): void;
export function scanTorresBundle(distDir: string): string[];
