import { readFileSync } from "node:fs";
import path from "node:path";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTorresAuthRuntime, TorresAuthProvider, type TorresAuthRuntime } from "@/app/torres";
import {
  CATALOG_PAGE_SIZE,
  describeCatalogSaveError,
  digitsFromPrice,
  formatPriceDigits,
  inspectionTypesQueryOptions,
  priceDigits,
  priceFromDigits,
  validateInspectionTypeForm,
} from "@/app/torres/torres-catalog";
import { TorresInspectionTypesCatalog } from "@/app/torres/torres-inspection-types";
import type { TorresAuthPort, TorresSessionResponse, TorresSessionView } from "@/core/auth/torres";
import { UserRole } from "@/core/rbac/roles";
import { INSPECTION_TYPE_NAME_TAKEN, TorresApiError, type TorresApiErrorKind } from "@/infra/torres-api";

/**
 * P1.7.5 — cadastro e edição do catálogo no modo Torres: regras do formulário (sem React) e a tela com e sem permissão
 * (react-dom/server, cache preenchido pelo teste). Clique, diálogo e gravação real no navegador:
 * tests/integration/torres-inspection-types.browser.test.ts. Autorização de verdade: no backend (403).
 */

const ROOT = path.resolve(__dirname, "../../../..");
const TENANT_A = "11111111-1111-4111-8111-111111111111";
const EXPIRES = { idleExpiresAt: "2026-12-08T20:00:00.000Z", absoluteExpiresAt: "2026-12-09T08:00:00.000Z" };
const member: TorresSessionView = {
  authenticated: true,
  principalType: "TENANT_MEMBER",
  activeTenantId: TENANT_A,
  role: UserRole.SUPER_ADMIN,
  tenantSelectionRequired: false,
  mfaVerified: false,
  ...EXPIRES,
};
const TYPES = [
  { id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b", name: "Vistoria Cautelar", price: "350.00", sortOrder: 0 },
  { id: "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c", name: "Vistoria Leilão", price: "1280.50", sortOrder: 1 },
];
const apiError = (kind: TorresApiErrorKind, code = `TESTE_${kind}`, details: TorresApiError["details"] = []) =>
  new TorresApiError({ kind, status: null, code, path: "/vistoria/inspection-types", details });

function fakePort(response: TorresSessionResponse) {
  return {
    getSession: vi.fn(async () => response),
    login: vi.fn(async () => member),
    verifyMfa: vi.fn(),
    switchTenant: vi.fn(async (tenantId: string) => ({ activeTenantId: tenantId, ...EXPIRES })),
    logout: vi.fn(async () => undefined),
  } satisfies TorresAuthPort;
}

const runtimes: TorresAuthRuntime[] = [];
afterEach(() => {
  while (runtimes.length) runtimes.pop()!.dispose();
  vi.unstubAllGlobals();
});

async function runtimeWithTypes() {
  const runtime = createTorresAuthRuntime({ api: fakePort(member) });
  runtimes.push(runtime);
  await runtime.controller.start();
  runtime.queryClient.setQueryData(inspectionTypesQueryOptions({ listInspectionTypes: vi.fn() }, 0).queryKey, {
    items: TYPES,
    page: { limit: CATALOG_PAGE_SIZE, offset: 0, total: 2 },
  });
  return runtime;
}
const render = (runtime: TorresAuthRuntime, canEdit?: boolean) =>
  renderToStaticMarkup(createElement(TorresAuthProvider, { runtime }, createElement(TorresInspectionTypesCatalog, canEdit === undefined ? {} : { canEdit })));

describe("preço do formulário: dígitos (centavos) ↔ texto da API, sem ponto flutuante", () => {
  it.each([
    ["", null],
    ["0", "0.00"],
    ["5", "0.05"],
    ["35000", "350.00"],
    ["128050", "1280.50"],
    ["999999999999", "9999999999.99"],
  ])("%j → %j", (digits, price) => {
    expect(priceFromDigits(digits)).toBe(price);
  });

  it("entrada digitada: só dígitos, sem zeros à esquerda (só zeros → 0), no máximo 12", () => {
    expect(priceDigits("R$ 350,00")).toBe("35000");
    expect(priceDigits("R$ 0,005")).toBe("5");
    expect(priceDigits("R$ 0,0")).toBe("0");
    expect(priceDigits("")).toBe("");
    expect(priceDigits("abc")).toBe("");
    expect(priceDigits("1234567890123456")).toBe("123456789012");
  });

  it("ida e volta com o preço da API e exibição em reais", () => {
    for (const price of ["0.00", "0.05", "350.00", "1280.50", "9999999999.99"]) expect(priceFromDigits(digitsFromPrice(price))).toBe(price);
    expect(formatPriceDigits("128050")).toBe("R$ 1.280,50");
    expect(formatPriceDigits("0")).toBe("R$ 0,00");
    expect(formatPriceDigits("")).toBe("");
  });
});

describe("validação do formulário (mesmas regras do backend)", () => {
  it("válido: nome aparado e preço em texto; zero é aceito quando digitado", () => {
    expect(validateInspectionTypeForm({ name: "  Cautelar ", priceDigits: "35000" })).toEqual({ ok: true, input: { name: "Cautelar", price: "350.00" } });
    expect(validateInspectionTypeForm({ name: "Cortesia", priceDigits: "0" })).toEqual({ ok: true, input: { name: "Cortesia", price: "0.00" } });
  });

  it("obrigatórios, tamanho e caracteres de controle", () => {
    expect(validateInspectionTypeForm({ name: " ", priceDigits: "" })).toEqual({
      ok: false,
      errors: { name: "Informe o nome do tipo.", price: "Informe o valor de referência." },
    });
    expect(validateInspectionTypeForm({ name: "x".repeat(121), priceDigits: "1" })).toMatchObject({ ok: false, errors: { name: expect.stringContaining("120") } });
    expect(validateInspectionTypeForm({ name: "a\tb", priceDigits: "1" })).toMatchObject({ ok: false, errors: { name: expect.any(String) } });
  });
});

describe("erro ao salvar: mensagens sem detalhe técnico", () => {
  it("nome repetido vai para o campo; validação do backend por campo", () => {
    expect(describeCatalogSaveError(apiError("http", INSPECTION_TYPE_NAME_TAKEN), "create")).toEqual({ name: "Já existe um tipo de vistoria com este nome nesta empresa." });
    expect(describeCatalogSaveError(apiError("validation", "VALIDATION_ERROR", [{ location: "body", path: "/price", rule: "pattern" }]), "edit")).toEqual({ price: "Valor inválido." });
    expect(describeCatalogSaveError(apiError("validation", "VALIDATION_ERROR"), "edit")).toEqual({ form: "Dados inválidos. Revise os campos e tente novamente." });
  });

  it("permissão, tipo indisponível, sessão e falhas sem resposta (podem ter gravado: conferir antes de repetir)", () => {
    expect(describeCatalogSaveError(apiError("forbidden"), "create").form).toMatch(/Somente o administrador/);
    expect(describeCatalogSaveError(apiError("not_found"), "edit").form).toMatch(/não está mais disponível/);
    expect(describeCatalogSaveError(apiError("session_changed"), "edit").form).toMatch(/Nada foi alterado/);
    for (const kind of ["network", "server", "unavailable", "invalid_response"] as const) {
      expect(describeCatalogSaveError(apiError(kind), "create").form, kind).toMatch(/Não foi possível confirmar o cadastro\. Feche e confira o catálogo/);
      expect(describeCatalogSaveError(apiError(kind), "create").form).not.toContain("TESTE_");
    }
    expect(describeCatalogSaveError(new Error("qualquer"), "create")).toEqual({ form: "Não foi possível salvar o tipo de vistoria. Tente novamente." });
  });
});

describe("tela do catálogo (react-dom/server)", () => {
  it("sem permissão (padrão e INSPECTOR): só a lista, sem Novo tipo nem Editar", async () => {
    for (const canEdit of [undefined, false]) {
      const markup = render(await runtimeWithTypes(), canEdit);
      expect(markup).toContain("Vistoria Cautelar");
      expect(markup).not.toContain("Novo tipo");
      expect(markup).not.toContain("Editar");
    }
  });

  it("SUPER_ADMIN: Novo tipo e um Editar por tipo; nenhum Excluir nem Desativar", async () => {
    const markup = render(await runtimeWithTypes(), true);
    expect(markup).toMatch(/<button[^>]*>Novo tipo<\/button>/);
    expect(markup).toContain('aria-label="Editar o tipo Vistoria Cautelar"');
    expect(markup).toContain('aria-label="Editar o tipo Vistoria Leilão"');
    expect(markup).not.toMatch(/Excluir|Desativar|Inativar/);
  });

  it("a página de Configurações decide a permissão pela sessão (SUPER_ADMIN), não por estado local", () => {
    const settings = readFileSync(path.join(ROOT, "src/app/torres/torres-settings-page.tsx"), "utf8");
    expect(settings).toContain("<TorresInspectionTypesCatalog canEdit={isSuperAdmin} />");
    expect(settings).toMatch(/const \{[^}]*\bisSuperAdmin\b[^}]*\} = useUser\(\);/);
  });
});
