import { describe, expect, it } from "vitest";
import { resolveTorresApiBaseUrl, TORRES_API_PREFIX, TorresApiConfigError } from "@/config/torres-api";

/** P1.4.2 — VITE_TORRES_API_BASE_URL (origem da API própria; diferente de VITE_API_URL/Supabase). */
describe("resolveTorresApiBaseUrl", () => {
  it("ausente ou vazia → mesma origem (\"\")", () => {
    expect(resolveTorresApiBaseUrl(undefined, { prod: true })).toBe("");
    expect(resolveTorresApiBaseUrl("   ", { prod: true })).toBe("");
  });

  it("origem válida → normalizada, sem barra final", () => {
    expect(resolveTorresApiBaseUrl("https://api.exemplo.test/", { prod: true })).toBe("https://api.exemplo.test");
    expect(resolveTorresApiBaseUrl(" http://localhost:3333 ", { prod: false })).toBe("http://localhost:3333");
  });

  it("prefixo /api/v1 é do cliente, nunca da variável", () => {
    expect(TORRES_API_PREFIX).toBe("/api/v1");
  });

  it.each([
    ["caminho", "https://api.exemplo.test/api/v1"],
    ["query", "https://api.exemplo.test/?x=1"],
    ["fragmento", "https://api.exemplo.test/#a"],
    ["credenciais", "https://usuario:senha@api.exemplo.test"],
    ["esquema", "ftp://api.exemplo.test"],
    ["não é URL", "api.exemplo.test"],
  ])("%s → recusada sem repetir o valor", (_label, value) => {
    let error: unknown;
    try {
      resolveTorresApiBaseUrl(value, { prod: false });
    } catch (caught) {
      error = caught;
    }
    expect(error).toBeInstanceOf(TorresApiConfigError);
    expect(String((error as Error).message)).not.toContain(value);
    expect(String((error as Error).message)).not.toContain("senha");
  });

  it("produção exige https", () => {
    expect(() => resolveTorresApiBaseUrl("http://api.exemplo.test", { prod: true })).toThrow(/https em produção/);
    expect(resolveTorresApiBaseUrl("http://api.exemplo.test", { prod: false })).toBe("http://api.exemplo.test");
  });
});
