import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  assertDestructiveBackendTarget,
  classifySupabaseCliInvocation,
  evaluateDestructiveBackendTarget,
  evaluateSupabaseRemoteWriteDestination,
  errorMessageIsSafe,
  extractSupabaseProjectRefFromApiUrl,
  isSupabaseDbWriteInvocation,
  isSupabaseRemoteWriteInvocation,
  readProductionProjectRefFromConfigToml,
  resolveSupabaseCliWriteTarget,
} from "../../../scripts/lib/backend-target-guard.mjs";

const PROD_REF = "aaaaaaaaaaaaaaaaaaaa";
const STAGING_REF = "bbbbbbbbbbbbbbbbbbbb";

describe("extractSupabaseProjectRefFromApiUrl", () => {
  it("1. extrai referência de URL Supabase Cloud válida (staging fictício)", () => {
    const result = extractSupabaseProjectRefFromApiUrl(
      `https://${STAGING_REF}.supabase.co`,
    );
    expect(result).toEqual({ ok: true, projectRef: STAGING_REF });
  });

  it("2. reconhece host de produção fictício", () => {
    const result = extractSupabaseProjectRefFromApiUrl(`https://${PROD_REF}.supabase.co`);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.projectRef).toBe(PROD_REF);
  });

  it("4. bloqueia quando a referência não pode ser extraída (URL vazia)", () => {
    const result = extractSupabaseProjectRefFromApiUrl("");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("missing_api_url");
  });

  it("5. bloqueia hostname não reconhecido", () => {
    const result = extractSupabaseProjectRefFromApiUrl("https://api.example.com");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("unrecognized_host");
  });
});

describe("evaluateDestructiveBackendTarget — smoke / E2E", () => {
  it("3. bloqueia quando staging e produção têm a mesma referência", () => {
    const result = evaluateDestructiveBackendTarget({
      operation: "smoke_laudo",
      apiUrl: `https://${PROD_REF}.supabase.co`,
      productionRef: PROD_REF,
      torresEnv: "staging",
      destructiveConfirm: "1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("production_backend");
  });

  it("6. bloqueia quando TORRES_ENV não é staging", () => {
    const result = evaluateDestructiveBackendTarget({
      operation: "smoke_laudo",
      apiUrl: `https://${STAGING_REF}.supabase.co`,
      productionRef: PROD_REF,
      torresEnv: "production",
      destructiveConfirm: "1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("staging_env_not_declared");
  });

  it("7. bloqueia configuração sem confirmação destrutiva", () => {
    const result = evaluateDestructiveBackendTarget({
      operation: "smoke_laudo",
      apiUrl: `https://${STAGING_REF}.supabase.co`,
      productionRef: PROD_REF,
      torresEnv: "staging",
      destructiveConfirm: "",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("destructive_confirm_missing");
  });

  it("permite smoke quando referência difere e flags corretas", () => {
    const result = evaluateDestructiveBackendTarget({
      operation: "smoke_laudo",
      apiUrl: `https://${STAGING_REF}.supabase.co`,
      productionRef: PROD_REF,
      torresEnv: "staging",
      destructiveConfirm: "1",
    });
    expect(result).toEqual({ ok: true, projectRef: STAGING_REF });
  });
});

describe("classifySupabaseCliInvocation — contornos de argv", () => {
  it("trata db push com flags como escrita", () => {
    expect(isSupabaseDbWriteInvocation(["db", "push", "--linked"])).toBe(true);
    expect(classifySupabaseCliInvocation(["migration", "list"]).kind).toBe("read");
  });

  it("trata functions deploy como escrita remota", () => {
    expect(isSupabaseRemoteWriteInvocation(["functions", "deploy", "create-report"])).toBe(true);
  });

  it("trata migration repair e secrets set como escrita remota", () => {
    expect(isSupabaseRemoteWriteInvocation(["migration", "repair"])).toBe(true);
    expect(isSupabaseRemoteWriteInvocation(["secrets", "set", "FOO=bar"])).toBe(true);
    expect(isSupabaseRemoteWriteInvocation(["config", "push"])).toBe(true);
    expect(isSupabaseRemoteWriteInvocation(["db", "pull"])).toBe(true);
  });

  it("trata functions delete como escrita remota", () => {
    expect(isSupabaseRemoteWriteInvocation(["functions", "delete", "create-report"])).toBe(true);
  });
});

describe("resolveSupabaseCliWriteTarget", () => {
  it("bloqueia quando link e DB_PROJECT_ID divergem", () => {
    const result = resolveSupabaseCliWriteTarget({
      linkedProjectRef: STAGING_REF,
      dbProjectId: PROD_REF,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("db_target_mismatch");
  });

  it("prioriza link quando DB_PROJECT_ID está ausente", () => {
    const result = resolveSupabaseCliWriteTarget({
      linkedProjectRef: STAGING_REF,
      dbProjectId: "",
    });
    expect(result).toEqual({ ok: true, projectRef: STAGING_REF });
  });
});

describe("evaluateSupabaseRemoteWriteDestination", () => {
  it("bloqueia link produção + escrita sem TORRES_ALLOW_PROD_DB_WRITE", () => {
    const result = evaluateSupabaseRemoteWriteDestination({
      productionRef: PROD_REF,
      linkedProjectRef: PROD_REF,
      cliTargetRefConfirm: PROD_REF,
      prodDbWriteConfirm: "",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("production_db_write_blocked");
  });

  it("bloqueia link produção com TORRES_CLI_TARGET_REF apontando para staging", () => {
    const result = evaluateSupabaseRemoteWriteDestination({
      productionRef: PROD_REF,
      linkedProjectRef: PROD_REF,
      cliTargetRefConfirm: STAGING_REF,
      prodDbWriteConfirm: "1",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("cli_target_ref_mismatch");
  });

  it("bloqueia link staging com DB_PROJECT_ID de produção", () => {
    const result = evaluateSupabaseRemoteWriteDestination({
      productionRef: PROD_REF,
      linkedProjectRef: STAGING_REF,
      dbProjectId: PROD_REF,
      cliTargetRefConfirm: STAGING_REF,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("db_target_mismatch");
  });

  it("bloqueia destino desconhecido", () => {
    const result = evaluateSupabaseRemoteWriteDestination({
      productionRef: PROD_REF,
      linkedProjectRef: null,
      dbProjectId: "",
      cliTargetRefConfirm: STAGING_REF,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("db_target_unknown");
  });

  it("bloqueia confirmação ausente", () => {
    const result = evaluateSupabaseRemoteWriteDestination({
      productionRef: PROD_REF,
      linkedProjectRef: STAGING_REF,
      cliTargetRefConfirm: "",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("cli_target_ref_missing");
  });

  it("permite staging coerente com confirmação explícita", () => {
    const result = evaluateSupabaseRemoteWriteDestination({
      productionRef: PROD_REF,
      linkedProjectRef: STAGING_REF,
      cliTargetRefConfirm: STAGING_REF,
    });
    expect(result).toEqual({ ok: true, projectRef: STAGING_REF });
  });

  it("bloqueia link staging com DB_PROJECT_ID divergente", () => {
    const other = "cccccccccccccccccccc";
    const result = evaluateSupabaseRemoteWriteDestination({
      productionRef: PROD_REF,
      linkedProjectRef: STAGING_REF,
      dbProjectId: other,
      cliTargetRefConfirm: STAGING_REF,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("db_target_mismatch");
  });

  it("mensagens de confirmação não expõem refs completas", () => {
    const result = evaluateSupabaseRemoteWriteDestination({
      productionRef: PROD_REF,
      linkedProjectRef: STAGING_REF,
      cliTargetRefConfirm: PROD_REF,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(errorMessageIsSafe(result.message)).toBe(true);
      expect(result.message).not.toContain(STAGING_REF);
      expect(result.message).not.toContain(PROD_REF);
    }
  });
});

describe("evaluateDestructiveBackendTarget — db_write", () => {
  it("bloqueia db_write em produção sem TORRES_ALLOW_PROD_DB_WRITE", () => {
    const result = evaluateDestructiveBackendTarget({
      operation: "db_write",
      productionRef: PROD_REF,
      linkedProjectRef: PROD_REF,
      cliTargetRefConfirm: PROD_REF,
      prodDbWriteConfirm: "",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("production_db_write_blocked");
  });

  it("não aceita TORRES_ALLOW_DESTRUCTIVE_TESTS=TRUE como confirmação (só 1 ou true)", () => {
    const result = evaluateDestructiveBackendTarget({
      operation: "smoke_laudo",
      apiUrl: `https://${STAGING_REF}.supabase.co`,
      productionRef: PROD_REF,
      torresEnv: "staging",
      destructiveConfirm: "TRUE",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe("destructive_confirm_missing");
  });

  it("permite db_write em produção com confirmação explícita", () => {
    const result = evaluateDestructiveBackendTarget({
      operation: "db_write",
      productionRef: PROD_REF,
      linkedProjectRef: PROD_REF,
      cliTargetRefConfirm: PROD_REF,
      prodDbWriteConfirm: "1",
    });
    expect(result).toEqual({ ok: true, projectRef: PROD_REF });
  });
});

describe("assertDestructiveBackendTarget", () => {
  it("9. falha antes de qualquer efeito colateral (lança com código)", () => {
    expect(() =>
      assertDestructiveBackendTarget({
        operation: "smoke_laudo",
        apiUrl: `https://${PROD_REF}.supabase.co`,
        productionRef: PROD_REF,
        torresEnv: "staging",
        destructiveConfirm: "1",
      }),
    ).toThrowError(/produção versionado/);
  });
});

describe("mensagens de erro", () => {
  it("8. não vaza URLs completas nem tokens em mensagens padrão", () => {
    const samples = [
      evaluateDestructiveBackendTarget({
        operation: "smoke_laudo",
        apiUrl: `https://${PROD_REF}.supabase.co`,
        productionRef: PROD_REF,
        torresEnv: "staging",
        destructiveConfirm: "1",
      }),
      extractSupabaseProjectRefFromApiUrl("not-a-url"),
    ];
    for (const sample of samples) {
      if (!sample.ok) {
        expect(errorMessageIsSafe(sample.message)).toBe(true);
        expect(sample.message).not.toContain(PROD_REF);
      }
    }
  });
});

describe("produção versionada no repositório", () => {
  it("project_id do config.toml é legível sem credenciais", () => {
    const repoRoot = path.resolve(process.cwd());
    const ref = readProductionProjectRefFromConfigToml(repoRoot);
    const toml = readFileSync(path.join(repoRoot, "supabase", "config.toml"), "utf8");
    const match = toml.match(/^project_id\s*=\s*"([^"]+)"/m);
    expect(ref).toBe(match?.[1]?.trim());
    expect(ref.length).toBeGreaterThan(8);
  });
});
