import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AUTH_PROVIDER_ENV,
  AUTH_PROVIDERS,
  AuthModeConfigError,
  DEFAULT_AUTH_PROVIDER,
  getAuthProvider,
  resolveAuthProvider,
} from "@/config/auth-mode";

/** P1.4.3.4a — seleção estrita e isolada do provedor de autenticação. */

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("resolveAuthProvider", () => {
  it("variável ausente → supabase (em desenvolvimento e em produção)", () => {
    expect(resolveAuthProvider(undefined, { prod: false })).toBe("supabase");
    expect(resolveAuthProvider(undefined, { prod: true })).toBe("supabase");
  });

  it("supabase → supabase", () => {
    expect(resolveAuthProvider("supabase", { prod: false })).toBe("supabase");
    expect(resolveAuthProvider("supabase", { prod: true })).toBe("supabase");
  });

  it("torres fora de produção → torres", () => {
    expect(resolveAuthProvider("torres", { prod: false })).toBe("torres");
  });

  it("torres em produção → erro explícito, sem repetir nada além do nome e do valor recusado", () => {
    let error: unknown;
    try {
      resolveAuthProvider("torres", { prod: true });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(AuthModeConfigError);
    expect((error as Error).message).toMatch(/^VITE_AUTH_PROVIDER=torres não é permitido em build de produção/);
  });

  it.each([
    ["Torres"],
    ["TORRES"],
    [" torres"],
    ["torres "],
    ["\ttorres"],
    ["torres\n"],
    ["torre"],
    ["torres-api"],
    ["true"],
    ["1"],
    [""],
    ["SUPABASE"],
  ])("valor %j → supabase (nunca torres), inclusive em produção sem erro", (value) => {
    expect(resolveAuthProvider(value, { prod: false })).toBe("supabase");
    expect(resolveAuthProvider(value, { prod: true })).toBe("supabase");
  });

  it("determinística: mesmas entradas, mesma saída", () => {
    for (let i = 0; i < 3; i += 1) {
      expect(resolveAuthProvider("torres", { prod: false })).toBe("torres");
      expect(resolveAuthProvider("x", { prod: false })).toBe("supabase");
    }
  });

  it("independente do navegador: funciona sem window/document/localStorage", () => {
    vi.stubGlobal("window", undefined);
    vi.stubGlobal("document", undefined);
    vi.stubGlobal("localStorage", undefined);
    expect(resolveAuthProvider("torres", { prod: false })).toBe("torres");
    expect(resolveAuthProvider(undefined, { prod: true })).toBe("supabase");
  });

  it("constantes públicas: só dois modos; padrão supabase; nome da variável", () => {
    expect(AUTH_PROVIDERS).toEqual(["supabase", "torres"]);
    expect(DEFAULT_AUTH_PROVIDER).toBe("supabase");
    expect(AUTH_PROVIDER_ENV).toBe("VITE_AUTH_PROVIDER");
  });
});

describe("getAuthProvider (variáveis do build atual)", () => {
  it("sem a variável → supabase (comportamento atual preservado)", () => {
    vi.stubEnv("VITE_AUTH_PROVIDER", undefined);
    expect(getAuthProvider()).toBe("supabase");
  });

  it("torres fora de produção → torres; torres com PROD → erro", () => {
    vi.stubEnv("VITE_AUTH_PROVIDER", "torres");
    vi.stubEnv("PROD", false);
    expect(getAuthProvider()).toBe("torres");
    vi.stubEnv("PROD", true);
    expect(() => getAuthProvider()).toThrow(AuthModeConfigError);
  });
});
