import { describe, expect, it } from "vitest";
import { PROD_DEV_CONFIRM_ENV } from "../../../scripts/lib/backend-target-guard.mjs";
import { errorMessageIsSafe } from "../../../scripts/lib/backend-target-guard.mjs";
import {
  evaluateDevBackendTarget,
  resolveEffectiveDevApiUrl,
} from "../../../scripts/lib/local-dev-env.mjs";

const PROD_REF = "aaaaaaaaaaaaaaaaaaaa";
const STAGING_REF = "bbbbbbbbbbbbbbbbbbbb";

describe("resolveEffectiveDevApiUrl", () => {
  it("prioriza variável de shell sobre .env.local", () => {
    const url = resolveEffectiveDevApiUrl(
      { VITE_API_URL: `https://${STAGING_REF}.supabase.co` },
      { VITE_API_URL: `https://${PROD_REF}.supabase.co` },
    );
    expect(url).toContain(PROD_REF);
  });
});

describe("evaluateDevBackendTarget", () => {
  it("bloqueia backend de produção sem confirmação explícita", () => {
    const result = evaluateDevBackendTarget({
      fileVars: {
        VITE_API_URL: `https://${PROD_REF}.supabase.co`,
      },
      productionRef: PROD_REF,
      shellEnv: {},
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("production_dev_blocked");
      expect(errorMessageIsSafe(result.message)).toBe(true);
      expect(result.message).toContain(PROD_DEV_CONFIRM_ENV);
    }
  });

  it("permite produção com TORRES_ALLOW_PROD_DEV=1", () => {
    const result = evaluateDevBackendTarget({
      fileVars: {
        VITE_API_URL: `https://${PROD_REF}.supabase.co`,
      },
      productionRef: PROD_REF,
      shellEnv: { [PROD_DEV_CONFIRM_ENV]: "1" },
      prodDevConfirm: "1",
    });
    expect(result).toEqual({ ok: true, projectRef: PROD_REF });
  });

  it("bloqueia shell contraditório com arquivo", () => {
    const result = evaluateDevBackendTarget({
      fileVars: { VITE_API_URL: `https://${STAGING_REF}.supabase.co` },
      productionRef: PROD_REF,
      shellEnv: { VITE_API_URL: `https://${PROD_REF}.supabase.co` },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("shell_env_contradicts_staging");
  });

  it("permite staging sem URL configurada", () => {
    const result = evaluateDevBackendTarget({
      fileVars: {},
      productionRef: PROD_REF,
      shellEnv: {},
    });
    expect(result).toEqual({ ok: true, projectRef: null });
  });
});
