import { describe, expect, expectTypeOf, it } from "vitest";
import {
  vistoriaDraftSchema,
  vistoriaSchema,
  vistoriaUpdateSchema,
  type VistoriaFormValues,
  type VistoriaInput,
} from "@/modules/torres-vistoria/schemas/vistoria";
import {
  inspectionTypeSchema,
  inspectionTypeUpdateSchema,
  type InspectionTypeFormValues,
  type InspectionTypeInput,
} from "@/modules/torres-vistoria/schemas/inspection-type";
import {
  financialEntrySchema,
  financialEntryUpdateSchema,
  type FinancialEntryFormValues,
  type FinancialEntryInput,
} from "@/modules/torres-vistoria/schemas/financial";
import { checklistBatchSchema, checklistItemSchema } from "@/modules/torres-vistoria/schemas/checklist";
import { PHOTO_CATEGORIES, photoUploadSchema } from "@/modules/torres-vistoria/schemas/photo";
import {
  companySchema,
  type CompanyFormValues,
  type CompanyInput,
} from "@/core/tenant/schemas/company";
import { InspectionSituation, InspectionStatus } from "@/modules/torres-vistoria/domain/enums";

/**
 * Regressões da migração do frontend para Zod 4 (E8.1C): o comportamento
 * observável deve ser o mesmo que o projeto tinha com Zod 3.
 */

const basePayload = {
  inspection_date: "2026-06-23",
  inspection_time: "14:30",
  location: "São Paulo",
  inspection_type_id: "11111111-1111-4111-8111-111111111111",
  client_name: "João Silva",
  plate: "ABC1D23",
  chassis: "9BWZZZ377VT004251",
  brand: "Volkswagen",
  model: "Gol",
  color: "Prata",
  fuel: "Flex",
  manufacture_year: 2020,
  model_year: 2021,
  situation: InspectionSituation.PARTICULAR,
  status: InspectionStatus.DRAFT,
  opinion: "APROVADO",
  technical_notes: "Veículo em bom estado geral, sem apontamentos relevantes.",
};

function issuesFor(result: { success: boolean; error?: { issues: { path: PropertyKey[]; message: string }[] } }, field: string) {
  return (result.error?.issues ?? []).filter((issue) => issue.path[0] === field).map((issue) => issue.message);
}

describe("parecer técnico ausente (antigo required_error)", () => {
  it.each([
    ["vazio", ""],
    ["nulo", null],
    ["ausente", undefined],
  ])("parecer %s exibe a mensagem em português", (_label, opinion) => {
    const result = vistoriaSchema.safeParse({ ...basePayload, opinion });
    expect(result.success).toBe(false);
    expect(issuesFor(result, "opinion")).toEqual(["Selecione o parecer técnico"]);
  });

  it("valor inválido continua rejeitado, sem a mensagem de ausência", () => {
    const result = vistoriaSchema.safeParse({ ...basePayload, opinion: "TALVEZ" });
    expect(result.success).toBe(false);
    const messages = issuesFor(result, "opinion");
    expect(messages).toHaveLength(1);
    expect(messages[0]).not.toBe("Selecione o parecer técnico");
  });
});

describe("identificadores: .guid() mantém a aceitação do Zod 3", () => {
  /** Regex de UUID do Zod 3 (aceitava qualquer 8-4-4-4-12 hexadecimal). */
  const ZOD3_UUID = /^[0-9a-fA-F]{8}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{4}\b-[0-9a-fA-F]{12}$/i;

  const samples = [
    "11111111-1111-4111-8111-111111111111", // RFC v4
    "95968fbc-36d7-4e21-a4ad-dabc9390c390", // RFC v4 real
    "11111111-1111-1111-1111-111111111111", // versão/variante fora do RFC
    "00000000-0000-0000-0000-000000000000", // nil
    "AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE", // maiúsculas, fora do RFC
    "abc",
    "",
    "11111111-1111-1111-1111-11111111111", // curto
    "11111111111111111111111111111111", // sem hífens
    "gggggggg-1111-1111-1111-111111111111", // não hexadecimal
  ];

  it.each(samples)("vistoria.inspection_type_id: %j", (id) => {
    const accepted = vistoriaSchema.safeParse({ ...basePayload, inspection_type_id: id }).success;
    expect(accepted).toBe(ZOD3_UUID.test(id));
  });

  it("mensagem de tipo de vistoria inválido preservada", () => {
    const result = vistoriaSchema.safeParse({ ...basePayload, inspection_type_id: "abc" });
    expect(issuesFor(result, "inspection_type_id")).toEqual(["Selecione o tipo de vistoria"]);
  });

  it("demais schemas aceitam o mesmo conjunto que o Zod 3", () => {
    for (const id of samples) {
      const expected = ZOD3_UUID.test(id);
      expect(checklistItemSchema.safeParse({ category: "a", item_name: "b", photo_ids: [id] }).success, id).toBe(expected);
      expect(checklistBatchSchema.safeParse({ inspectionId: id, categories: [] }).success, id).toBe(expected);
      expect(photoUploadSchema.safeParse({ inspection_id: id, category: PHOTO_CATEGORIES[0] }).success, id).toBe(expected);
      expect(
        financialEntrySchema.safeParse({
          entry_type: "RECEITA",
          description: "Vistoria",
          amount: 10,
          entry_date: "2026-01-01",
          inspection_id: id,
        }).success,
        id,
      ).toBe(expected);
      // O rascunho aceita também "" de propósito (union com literal vazio).
      expect(vistoriaDraftSchema.safeParse({ inspection_type_id: id }).success, id).toBe(expected || id === "");
    }
  });
});

describe("rascunho (auto-save) e is_armored", () => {
  it("rascunho sem is_armored continua sem a propriedade", () => {
    for (const draft of [{}, { location: "Rua X" }, { plate: "ABC1D23", brand: "Fiat" }]) {
      const result = vistoriaDraftSchema.safeParse(draft);
      expect(result.success).toBe(true);
      expect(result.data).not.toHaveProperty("is_armored");
    }
  });

  it.each([true, false])("rascunho com is_armored=%s preserva o valor", (value) => {
    const result = vistoriaDraftSchema.safeParse({ location: "Rua X", is_armored: value });
    expect(result.success).toBe(true);
    expect(result.data?.is_armored).toBe(value);
  });

  it("rascunho mantém o status padrão DRAFT (comportamento anterior)", () => {
    expect(vistoriaDraftSchema.parse({}).status).toBe(InspectionStatus.DRAFT);
  });

  it("schema completo mantém is_armored=false por padrão", () => {
    expect(vistoriaSchema.parse(basePayload).is_armored).toBe(false);
  });
});

describe("schemas de atualização não injetam valores padrão", () => {
  it("vistoriaUpdateSchema: atualização vazia continua vazia", () => {
    expect(vistoriaUpdateSchema.parse({})).toEqual({});
    expect(vistoriaUpdateSchema.parse({ location: "Rua X" })).toEqual({ location: "Rua X" });
  });

  it("inspectionTypeUpdateSchema: não reativa nem zera a ordem", () => {
    expect(inspectionTypeUpdateSchema.parse({})).toEqual({});
    expect(inspectionTypeUpdateSchema.parse({ name: "Cautelar" })).toEqual({ name: "Cautelar" });
    expect(inspectionTypeUpdateSchema.parse({ is_active: false, sort_order: "3" })).toEqual({
      is_active: false,
      sort_order: 3,
    });
  });

  it("financialEntryUpdateSchema: atualização vazia continua vazia", () => {
    expect(financialEntryUpdateSchema.parse({})).toEqual({});
  });

  it("schemas de criação mantêm os padrões", () => {
    expect(inspectionTypeSchema.parse({ name: "Cautelar", amount: "10" })).toEqual({
      name: "Cautelar",
      amount: 10,
      is_active: true,
      sort_order: 0,
    });
  });
});

describe("tipos de entrada e saída (coerção e transformação)", () => {
  it("coerção numérica: entrada aceita texto, saída é número", () => {
    const financial = financialEntrySchema.parse({
      entry_type: "RECEITA",
      description: "Vistoria",
      amount: "10.5",
      entry_date: "2026-01-01",
    });
    expect(financial.amount).toBe(10.5);
    expect(vistoriaSchema.parse({ ...basePayload, manufacture_year: "2020" }).manufacture_year).toBe(2020);
    expect(vistoriaSchema.parse({ ...basePayload, market_fipe_value: "R$ 78.000" }).market_fipe_value).toBe(78000);
    expect(vistoriaSchema.parse({ ...basePayload, market_fipe_value: "" }).market_fipe_value).toBeNull();
  });

  it("transformação: placa e documento normalizados na saída", () => {
    const vistoria = vistoriaSchema.parse({ ...basePayload, plate: "abc-1d23", client_document: "123.456.789-01" });
    expect(vistoria.plate).toBe("ABC1D23");
    expect(vistoria.client_document).toBe("12345678901");
    const company = companySchema.parse({
      trade_name: "Torres",
      primary_color: "#000000",
      secondary_color: "#ffffff",
      document: "12.345.678/0001-90",
    });
    expect(company.document).toBe("12345678000190");
  });

  it("tipos: entrada do formulário × saída validada", () => {
    // Verificação de tipos (expectTypeOf) — documenta o contrato usado em useForm<In, unknown, Out>.
    expectTypeOf<VistoriaInput["manufacture_year"]>().toEqualTypeOf<number>();
    expectTypeOf<VistoriaFormValues["manufacture_year"]>().toEqualTypeOf<unknown>();
    expectTypeOf<VistoriaInput["plate"]>().toEqualTypeOf<string>();
    expectTypeOf<VistoriaFormValues["plate"]>().toEqualTypeOf<string>();
    expectTypeOf<FinancialEntryInput["amount"]>().toEqualTypeOf<number>();
    expectTypeOf<FinancialEntryFormValues["amount"]>().toEqualTypeOf<unknown>();
    expectTypeOf<InspectionTypeInput["is_active"]>().toEqualTypeOf<boolean>();
    expectTypeOf<InspectionTypeFormValues["is_active"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<CompanyInput["document"]>().toEqualTypeOf<string>();
    expectTypeOf<CompanyFormValues["document"]>().toEqualTypeOf<string | null | undefined>();
  });
});
