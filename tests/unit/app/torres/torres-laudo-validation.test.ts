import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it, vi } from "vitest";
import {
  describeLaudoValidationError,
  formatInspectionDate,
  formatIssuedAt,
  INTEGRITY_STATUS,
  laudoValidationFields,
  laudoValidationQueryOptions,
  laudoValidationScreen,
  TORRES_LAUDO_VALIDATION_QUERY_KEY,
  type FoundLaudo,
  type LaudoValidationScreen,
} from "@/app/torres/torres-laudo-validation";
import { TorresLaudoValidationView } from "@/app/torres/torres-laudo-validation-page";
import { TorresApiError, type TorresApiErrorKind } from "@/infra/torres-api";

/** P1.7.4 — validação pública do laudo no modo Torres: lógica e tela (react-dom/server; o projeto não tem jsdom). */

const CODE = "TV-K7M2-9XQH-4NWP";
const LAUDO: FoundLaudo = {
  valid: true,
  laudoNumber: "TV-2026-000148",
  issuedAt: "2026-12-20T13:45:00.000Z",
  companyName: "Vistorias Alfa",
  inspectionDate: "2026-12-19",
  integrity: "OK",
};
const apiError = (kind: TorresApiErrorKind, extra: Partial<ConstructorParameters<typeof TorresApiError>[0]> = {}) =>
  new TorresApiError({ kind, status: null, code: kind.toUpperCase(), path: "/vistoria/public/laudos", ...extra });

function render(screen: LaudoValidationScreen, retrying = false) {
  return renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(TorresLaudoValidationView, { code: CODE, screen, retrying, onRetry: () => undefined })),
  );
}
const stateOf = (markup: string) => (markup.includes('data-testid="laudo-validation"') ? /data-state="(\w+)"/.exec(markup)?.[1] : undefined);

describe("consulta", () => {
  it("uma consulta por código, sem nova tentativa automática, cancelável", async () => {
    const validateLaudo = vi.fn(async () => LAUDO);
    const options = laudoValidationQueryOptions({ validateLaudo }, CODE);
    expect(options.queryKey).toEqual([...TORRES_LAUDO_VALIDATION_QUERY_KEY, CODE]);
    expect(options).toMatchObject({ retry: false, staleTime: 0, refetchOnWindowFocus: false });
    const signal = new AbortController().signal;
    expect(await options.queryFn({ signal })).toEqual(LAUDO);
    expect(validateLaudo).toHaveBeenCalledWith(CODE, { signal });
    // Nenhuma chave identifica empresa, conta ou sessão.
    expect(JSON.stringify(options.queryKey)).not.toMatch(/tenant|account|session/i);
  });
});

describe("estado → tela", () => {
  it("carregando, não encontrado e os três estados de integridade", () => {
    expect(laudoValidationScreen({ isPending: true })).toEqual({ kind: "loading" });
    expect(laudoValidationScreen({ isPending: false, data: { valid: false } })).toEqual({ kind: "not_found" });
    expect(laudoValidationScreen({ isPending: false, data: LAUDO })).toEqual({ kind: "valid", laudo: LAUDO });
    expect(laudoValidationScreen({ isPending: false, data: { ...LAUDO, integrity: "FALHA" } })).toMatchObject({ kind: "tampered" });
    expect(laudoValidationScreen({ isPending: false, data: { ...LAUDO, integrity: "INDISPONIVEL" } })).toMatchObject({ kind: "unverifiable" });
  });

  it("erro nunca vira 'não encontrado' nem mostra laudo antigo", () => {
    for (const kind of ["network", "unavailable", "server", "rate_limited", "invalid_response", "validation"] as const) {
      const screen = laudoValidationScreen({ isPending: false, data: LAUDO, error: apiError(kind) });
      expect(screen.kind, kind).toBe("error");
    }
  });

  it("mensagens de erro, sem detalhes técnicos; limite com o tempo de espera do servidor", () => {
    expect(describeLaudoValidationError(apiError("rate_limited", { retryAfterSeconds: 42 }))).toBe("Muitas consultas em pouco tempo. Aguarde 42 s e tente novamente.");
    expect(describeLaudoValidationError(apiError("rate_limited"))).toBe("Muitas consultas em pouco tempo. Aguarde um pouco e tente novamente.");
    expect(describeLaudoValidationError(apiError("network"))).toBe("Sem conexão com o servidor. Verifique a internet e tente novamente.");
    for (const error of [apiError("unavailable"), apiError("server"), apiError("invalid_response"), new Error("x"), "texto"]) {
      expect(describeLaudoValidationError(error)).toBe("Não foi possível validar o laudo agora. Tente novamente em instantes.");
    }
  });
});

describe("formatação e campos", () => {
  it("emissão no horário de Brasília; data da vistoria sem fuso", () => {
    expect(formatIssuedAt("2026-12-20T13:45:00.000Z")).toBe("20/12/2026, 10:45 (horário de Brasília)");
    expect(formatIssuedAt("2027-01-01T02:30:00.000Z")).toBe("31/12/2026, 23:30 (horário de Brasília)");
    expect(formatInspectionDate("2026-12-19")).toBe("19/12/2026");
    expect(formatInspectionDate(null)).toBe("Não informada");
  });

  it("só os campos de identificação devolvidos pelo servidor", () => {
    expect(laudoValidationFields(LAUDO)).toEqual([
      { label: "Empresa", value: "Vistorias Alfa" },
      { label: "Número do laudo", value: "TV-2026-000148" },
      { label: "Emitido em", value: "20/12/2026, 10:45 (horário de Brasília)" },
      { label: "Data da vistoria", value: "19/12/2026" },
      { label: "Integridade", value: "OK" },
      { label: "Situação", value: "Documento íntegro" },
    ]);
    expect(laudoValidationFields({ ...LAUDO, companyName: null })[0]).toEqual({ label: "Empresa", value: "Não informada" });
    expect(INTEGRITY_STATUS).toEqual({ OK: "Documento íntegro", FALHA: "Documento adulterado ou substituído", INDISPONIVEL: "Arquivo indisponível para verificação" });
  });
});

describe("tela (react-dom/server)", () => {
  it("1. carregando", () => {
    const markup = render({ kind: "loading" });
    expect(stateOf(markup)).toBe("loading");
    expect(markup).toContain("Verificando laudo...");
  });

  it("2. válido e íntegro: faixa de sucesso, campos, explicação e acesso ao sistema; sem nova tentativa", () => {
    const markup = render({ kind: "valid", laudo: LAUDO });
    expect(stateOf(markup)).toBe("valid");
    expect(markup).toMatch(/<h1[^>]*text-success[^>]*>LAUDO VÁLIDO<\/h1>/);
    for (const text of ["Vistorias Alfa", "TV-2026-000148", "20/12/2026, 10:45 (horário de Brasília)", "19/12/2026", "Documento íntegro", "hash SHA-256"]) {
      expect(markup).toContain(text);
    }
    expect(markup).toContain('href="/login"');
    expect(markup).not.toContain("Tentar novamente");
    expect(markup).not.toContain("Conferir novamente");
  });

  it("3. válido com falha de integridade: alerta destrutivo e orientação, sem nova tentativa", () => {
    const markup = render({ kind: "tampered", laudo: { ...LAUDO, integrity: "FALHA" } });
    expect(stateOf(markup)).toBe("tampered");
    expect(markup).toMatch(/<h1[^>]*text-destructive[^>]*>FALHA DE INTEGRIDADE<\/h1>/);
    expect(markup).toContain("Documento adulterado ou substituído");
    expect(markup).toContain("procure a empresa emissora");
    expect(markup).not.toContain("LAUDO VÁLIDO");
    expect(markup).not.toContain("Conferir novamente");
  });

  it("4. arquivo indisponível: laudo registrado, aviso e 'Conferir novamente'", () => {
    const markup = render({ kind: "unverifiable", laudo: { ...LAUDO, integrity: "INDISPONIVEL" } });
    expect(stateOf(markup)).toBe("unverifiable");
    expect(markup).toMatch(/<h1[^>]*text-warning[^>]*>LAUDO REGISTRADO<\/h1>/);
    expect(markup).toContain("Arquivo indisponível para verificação");
    expect(markup).toContain("Conferir novamente");
    expect(markup).not.toContain("LAUDO VÁLIDO");
  });

  it("5. não encontrado: mesma tela para código inválido e inexistente, com o código informado", () => {
    const markup = render({ kind: "not_found" });
    expect(stateOf(markup)).toBe("not_found");
    expect(markup).toContain("LAUDO NÃO ENCONTRADO");
    expect(markup).toContain(`Código informado: <span class="break-all font-mono">${CODE}</span>`);
    expect(markup).not.toContain("Tentar novamente");
  });

  it("6. erro de comunicação: mensagem e 'Tentar novamente' (desabilitado enquanto verifica)", () => {
    const markup = render({ kind: "error", message: "Sem conexão com o servidor. Verifique a internet e tente novamente." });
    expect(stateOf(markup)).toBe("error");
    expect(markup).toContain('role="alert"');
    expect(markup).toContain("Sem conexão com o servidor.");
    expect(markup).toContain("Tentar novamente");
    expect(markup).not.toContain("LAUDO NÃO ENCONTRADO");
    const busy = render({ kind: "error", message: "x" }, true);
    expect(busy).toContain("Verificando…");
    expect(busy).toMatch(/<button[^>]*disabled=""/);
  });

  it("o código vem escapado na tela (nada de HTML do endereço)", () => {
    const markup = renderToStaticMarkup(
      createElement(MemoryRouter, null, createElement(TorresLaudoValidationView, { code: "<img src=x onerror=alert(1)>", screen: { kind: "not_found" }, retrying: false, onRetry: () => undefined })),
    );
    expect(markup).not.toContain("<img");
    expect(markup).toContain("&lt;img");
  });
});

describe("arquitetura da página", () => {
  it("só a API Torres e componentes compartilhados: nada do legado nem do Supabase", () => {
    for (const file of ["src/app/torres/torres-laudo-validation-page.tsx", "src/app/torres/torres-laudo-validation.ts", "src/infra/torres-api/laudo-verification-api.ts"]) {
      const text = readFileSync(path.resolve(__dirname, "../../../..", file), "utf8");
      const imports = [...text.matchAll(/from\s+"([^"]+)"/g)].map((match) => match[1]!);
      for (const source of imports) {
        expect(source, `${file}: ${source}`).not.toMatch(/supabase|@\/modules\/|turnstile/i);
      }
      expect(text, file).not.toMatch(/localStorage|sessionStorage|indexedDB/);
    }
  });
});
