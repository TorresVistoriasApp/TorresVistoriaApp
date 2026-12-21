import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  emptyInspectionForm,
  INSPECTION_DATE_RANGE,
  INSPECTION_MAX_MILEAGE,
  INSPECTION_TEXT_LIMITS,
  INSPECTION_YEAR_RANGE,
  prepareInspectionCreation,
  prepareInspectionEdit,
  rebaseInspectionEdit,
  toInspectionForm,
  type InspectionFormValues,
} from "@/app/torres/torres-inspection-form";
import { INSPECTION_CONTENT_FIELDS, type TorresInspection, type TorresInspectionContentField } from "@/infra/torres-api";
import { parseCreateInspection } from "../../../../server/src/modules/vistoria/inspections/inspection-input";

/** P1.6.4.2 — regras do formulário de vistoria, comparadas com o validador REAL do backend. */

type Field = TorresInspectionContentField;
const TYPE = "abcdef12-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const OTHER_TYPE = "7c2a1d3f-4b5e-4f6a-9b0c-1d2e3f4a5b6c";
const ORIGINAL: TorresInspection = {
  id: "6b1f0c2e-3a4d-4e5f-8a9b-0c1d2e3f4a5b",
  number: 7,
  status: "DRAFT",
  responsibleAccountId: OTHER_TYPE,
  createdByAccountId: OTHER_TYPE,
  rowVersion: 3,
  createdAt: "2026-12-08T12:00:00.000Z",
  updatedAt: "2026-12-08T12:00:00.000Z",
  inspectionTypeId: TYPE,
  inspectionDate: "2026-12-01",
  inspectionTime: "09:30:00",
  location: "Pátio 2",
  clientName: "Ana Sigilosa",
  clientDocument: "12345678909",
  clientPhone: "11987654321",
  clientEmail: "ana@sigilo.test",
  plate: "ABC1D23",
  chassis: "9BWZZZ377VT004251",
  renavam: "12345678901",
  brand: "Fiat",
  model: "Argo",
  version: "Drive",
  color: "Prata",
  fuel: "Flex",
  manufactureYear: 2024,
  modelYear: 2025,
  mileage: 45210,
  situation: "LEILAO",
};
const EMPTY: TorresInspection = { ...ORIGINAL, ...(Object.fromEntries(INSPECTION_CONTENT_FIELDS.map((name) => [name, null])) as object) };
const NUMERIC: ReadonlySet<Field> = new Set(["manufactureYear", "modelYear", "mileage"]);

/** Valor normalizado de um campo, ou a mensagem de erro. */
function parse(field: Field, text: unknown): { value: unknown } | { error: string } {
  const result = prepareInspectionEdit(EMPTY, { [field]: text } as never);
  if (result.ok) return { value: result.changes[field] };
  return result.reason === "invalid" ? { error: result.errors[field]! } : { value: null };
}
/** O mesmo valor enviado direto ao validador do backend. */
function backend(field: Field, value: unknown): { value: unknown } | { error: true } {
  try {
    return { value: parseCreateInspection({ [field]: value })[field] };
  } catch {
    return { error: true };
  }
}
const edit = (changes: Partial<InspectionFormValues>, original = ORIGINAL) => prepareInspectionEdit(original, { ...toInspectionForm(original), ...changes });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const text = (max: number) => ["a", " Ana ", "á".repeat(max), "a".repeat(max + 1), "😀".repeat(max), "😀".repeat(max + 1), "a\u0007b", "a\u0085b", "", "   ", "N/A"];
/** Por campo: textos nos limites, dentro e fora deles. */
const SAMPLES: Record<Field, string[]> = {
  inspectionTypeId: [TYPE, TYPE.toUpperCase(), "abc", "00000000-0000-0000-0000-000000000000", `${TYPE}0`],
  inspectionDate: ["1990-01-01", "1989-12-31", "2100-12-31", "2101-01-01", "2028-02-29", "2026-02-29", "2026-02-30", "2026-13-01", "2026-00-10", "01/12/2026", "2026-1-1"],
  inspectionTime: ["00:00", "23:59", "24:00", "09:60", "09:30:59", "09:30:60", "9:30", "0930"],
  location: text(300),
  clientName: text(200),
  clientDocument: ["12345678909", "12345678000195", "12ABC34501DE35", "1".repeat(18), "1".repeat(19)],
  clientPhone: ["1133334444", "11987654321", "1", "1".repeat(20), "1".repeat(21)],
  clientEmail: ["ana@x.test", " Ana@X.TEST ", "ana", "ana@x", "a b@x.test", "@x.test", `${"a".repeat(247)}@x.test`, `${"a".repeat(248)}@x.test`],
  plate: ["ABC1D23", "abc-1d23", "a b.c/1-2", "A".repeat(10), "A".repeat(11), "ABÇ1234", "AB%", "X"],
  chassis: ["9BWZZZ377VT004251", "9bw zzz-377.vt004251", "A".repeat(17), "A".repeat(18), "ABC_1", "IOQ1"],
  renavam: ["12345678901", "0012.345.678-9", "1", "1".repeat(11), "1".repeat(12), "12A"],
  brand: text(100),
  model: text(100),
  version: text(100),
  color: text(50),
  fuel: text(50),
  manufactureYear: ["1900", "1899", "2100", "2101", "2024"],
  modelYear: ["1900", "1899", "2100", "2101", "2025"],
  mileage: ["0", "1", "9999999", "10000000", "99999999999999999999"],
  situation: ["PARTICULAR", "LOJA", "LEILAO", "RECUPERADO", "SINISTRADO", "ALIENADO", "NOVO", "loja", "toString"],
};

describe("os 20 campos, com as regras do backend", () => {
  it("há exemplos para todos os campos do contrato", () => {
    expect(Object.keys(SAMPLES).sort()).toEqual([...INSPECTION_CONTENT_FIELDS].sort());
    expect(INSPECTION_CONTENT_FIELDS).toHaveLength(20);
  });

  it.each(INSPECTION_CONTENT_FIELDS)("%s: aceita, recusa e normaliza como o backend", (field) => {
    const outcomes = new Set<string>();
    for (const sample of SAMPLES[field]) {
      const mine = parse(field, sample);
      const theirs = backend(field, NUMERIC.has(field) ? Number(sample) : sample);
      outcomes.add("error" in mine ? "recusado" : "aceito");
      expect("error" in mine, `${field}: ${sample.slice(0, 30)}`).toBe("error" in theirs);
      if ("error" in mine) expect(mine.error).toMatch(/\p{L}{3,}.*\.$/u);
      // O backend mantém a caixa do UUID, e o PostgreSQL devolve em minúsculas.
      else if ("value" in theirs) expect(mine.value).toEqual(field === "inspectionTypeId" ? String(theirs.value).toLowerCase() : theirs.value);
    }
    expect(outcomes).toEqual(new Set(["aceito", "recusado"]));
  });

  it.each(INSPECTION_CONTENT_FIELDS)("%s: vazio ou só espaços → null; tipo incorreto → erro", (field) => {
    for (const blank of ["", "   "]) {
      const result = edit({ [field]: blank });
      expect(result).toEqual({ ok: true, rowVersion: 3, changes: { [field]: null } });
    }
    for (const wrong of [null, 0, 2024, true, [], {}, ["ABC"]]) expect(parse(field, wrong), JSON.stringify(wrong)).toEqual({ error: "Valor inválido." });
  });

  it("os limites publicados para a tela são os aplicados", () => {
    for (const [field, max] of Object.entries(INSPECTION_TEXT_LIMITS) as Array<[Field, number]>) {
      const sample = (size: number) => (field === "clientEmail" ? `${"a".repeat(size - 7)}@x.test` : "1".repeat(size));
      expect("value" in parse(field, sample(max)), field).toBe(true);
      expect("error" in parse(field, sample(max + 1)), field).toBe(true);
    }
    expect(INSPECTION_DATE_RANGE).toEqual({ min: "1990-01-01", max: "2100-12-31" });
    expect(parse("modelYear", String(INSPECTION_YEAR_RANGE.max + 1))).toHaveProperty("error");
    expect(parse("mileage", String(INSPECTION_MAX_MILEAGE + 1))).toHaveProperty("error");
  });
});

describe("normalização", () => {
  it.each([
    ["123.456.789-09", "12345678909"],
    ["12345678909", "12345678909"],
    [" 12.345.678/0001-95 ", "12345678000195"],
    ["12.abc.345/01de-35", "12ABC34501DE35"],
    [".-/", null],
  ])("CPF/CNPJ %j → %j", (typed, value) => expect(parse("clientDocument", typed)).toEqual({ value }));

  it.each([
    ["(11) 98765-4321", "11987654321"],
    ["11987654321", "11987654321"],
    ["+55 (11) 3333.4444", "551133334444"],
    ["()", null],
  ])("telefone %j → %j", (typed, value) => expect(parse("clientPhone", typed)).toEqual({ value }));

  it("telefone com letras é recusado, nunca juntado ao número", () => {
    expect(parse("clientPhone", "3333-4444 ramal 12")).toHaveProperty("error");
  });

  it.each([
    ["0", 0],
    ["45.210", 45210],
    ["1.234.567", 1234567],
    [" 45210 ", 45210],
    ["007", 7],
  ])("quilometragem %j → %j", (typed, value) => expect(parse("mileage", typed)).toEqual({ value }));

  it.each(["1.5", "1,5", "-1", "1e3", "45.21", "0x10", "12 km"])("quilometragem %j é recusada, nunca adivinhada", (typed) => {
    expect(parse("mileage", typed)).toHaveProperty("error");
  });

  it.each(["2024.0", "24", "dois mil"])("ano %j é recusado", (typed) => expect(parse("modelYear", typed)).toHaveProperty("error"));
});

describe("criação", () => {
  it("formulário vazio não cria; basta um campo", () => {
    expect(Object.keys(emptyInspectionForm())).toEqual([...INSPECTION_CONTENT_FIELDS]);
    for (const values of [emptyInspectionForm(), {}, { ...emptyInspectionForm(), clientName: "  " }]) expect(prepareInspectionCreation(values)).toEqual({ ok: false, reason: "empty" });
    expect(prepareInspectionCreation({ ...emptyInspectionForm(), mileage: "0" })).toEqual({ ok: true, input: { mileage: 0 } });
  });

  it("os 20 campos preenchidos: aceitos pelo backend sem nenhuma mudança", () => {
    const result = prepareInspectionCreation({ ...toInspectionForm(ORIGINAL), clientDocument: "123.456.789-09", clientPhone: "(11) 98765-4321", plate: "abc-1d23", mileage: "0" });
    if (!result.ok) throw new Error("deveria preparar");
    expect(Object.keys(result.input)).toHaveLength(20);
    expect(result.input).toMatchObject({ clientDocument: "12345678909", clientPhone: "11987654321", plate: "ABC1D23", mileage: 0, inspectionTime: "09:30" });
    expect(parseCreateInspection(result.input)).toEqual(result.input);
  });

  it("todos os erros de uma vez, por campo e sem o valor digitado", () => {
    const result = prepareInspectionCreation({ ...emptyInspectionForm(), clientName: "Ana", plate: "SIGILO%", clientEmail: "sigilo" });
    expect(result).toEqual({ ok: false, reason: "invalid", errors: { plate: expect.any(String), clientEmail: expect.any(String) } });
    expect(JSON.stringify(result)).not.toMatch(/sigilo/i);
  });
});

describe("edição", () => {
  it("ida e volta: a vistoria do servidor no formulário não tem mudança", () => {
    for (const original of [ORIGINAL, EMPTY, { ...ORIGINAL, mileage: 0, inspectionTime: "09:30:15" }]) {
      expect(prepareInspectionEdit(original, toInspectionForm(original))).toEqual({ ok: false, reason: "unchanged" });
    }
    expect(toInspectionForm(EMPTY)).toEqual(emptyInspectionForm());
    expect(toInspectionForm({ ...ORIGINAL, mileage: 0 })).toMatchObject({ mileage: "0", inspectionTime: "09:30", clientDocument: "12345678909" });
    expect(toInspectionForm({ ...ORIGINAL, inspectionTime: "09:30:15" }).inspectionTime).toBe("09:30:15");
  });

  it("só o que mudou, com a versão à parte; esvaziar limpa; zero é valor", () => {
    expect(edit({ clientName: " Bia ", clientPhone: "", mileage: "0" })).toEqual({ ok: true, rowVersion: 3, changes: { clientName: "Bia", clientPhone: null, mileage: 0 } });
    expect(edit({ mileage: "" }, { ...ORIGINAL, mileage: 0 })).toEqual({ ok: true, rowVersion: 3, changes: { mileage: null } });
  });

  it("campo ausente do formulário não é enviado (diferente de vazio)", () => {
    expect(prepareInspectionEdit(ORIGINAL, { color: "Azul", plate: undefined })).toEqual({ ok: true, rowVersion: 3, changes: { color: "Azul" } });
    expect(prepareInspectionEdit(ORIGINAL, {})).toEqual({ ok: false, reason: "unchanged" });
  });

  it("mesmo valor escrito de outro jeito não é mudança", () => {
    const rewritten = {
      inspectionTypeId: TYPE.toUpperCase(), inspectionTime: "09:30:00", location: " Pátio 2 ", clientDocument: "123.456.789-09", clientPhone: "(11) 98765-4321",
      clientEmail: "ANA@sigilo.test", plate: "abc-1d23", chassis: "9bw zzz377vt004251", renavam: "123.456.789-01", mileage: "45.210",
    };
    expect(edit(rewritten)).toEqual({ ok: false, reason: "unchanged" });
    // Gravado com pontuação por outro caminho: não é regravado só por abrir e salvar.
    expect(edit({ clientDocument: "12345678909" }, { ...ORIGINAL, clientDocument: "123.456.789-09" })).toEqual({ ok: false, reason: "unchanged" });
  });

  it("valor antigo fora das regras da tela não impede salvar outro campo; mexido, precisa ser válido", () => {
    const original = { ...ORIGINAL, clientPhone: "3333-4444 ramal 12" };
    expect(edit({ color: "Azul" }, original)).toEqual({ ok: true, rowVersion: 3, changes: { color: "Azul" } });
    expect(edit({ clientPhone: "3333-4444 ramal 13" }, original)).toMatchObject({ ok: false, reason: "invalid", errors: { clientPhone: expect.any(String) } });
  });

  it("um campo inválido impede o envio, mesmo com outros válidos", () => {
    expect(edit({ color: "Azul", modelYear: "1800" })).toMatchObject({ ok: false, reason: "invalid", errors: { modelYear: expect.stringContaining("1900") } });
  });

  it("empresa, status, número, versão e identificadores nunca entram nos dados", () => {
    const forged = { tenantId: "x", id: "x", number: "9", status: "COMPLETED", rowVersion: "99", responsibleAccountId: "x", createdByAccountId: "x", createdAt: "x", opinion: "x" };
    expect(prepareInspectionEdit(ORIGINAL, { ...forged, color: "Azul" } as never)).toEqual({ ok: true, rowVersion: 3, changes: { color: "Azul" } });
    expect(prepareInspectionCreation({ ...forged, color: "Azul" } as never)).toEqual({ ok: true, input: { color: "Azul" } });
    expect(prepareInspectionCreation(forged as never)).toEqual({ ok: false, reason: "empty" });
  });
});

describe("conflito: edições locais sobre a versão atual do servidor", () => {
  const mine = (changes: Partial<InspectionFormValues>) => ({ ...toInspectionForm(ORIGINAL), ...changes });
  const current = (changes: Partial<TorresInspection>): TorresInspection => ({ ...ORIGINAL, rowVersion: 5, ...changes });

  it("campos diferentes: junta os dois lados, sem conflito, e o novo envio leva só o meu com a versão nova", () => {
    const now = current({ location: "Pátio 9", mileage: null });
    const rebased = rebaseInspectionEdit(ORIGINAL, mine({ color: "Azul", clientPhone: "" }), now);
    expect(rebased).toMatchObject({ conflicts: [], editable: true });
    expect(rebased.values).toMatchObject({ color: "Azul", clientPhone: "", location: "Pátio 9", mileage: "" });
    expect(prepareInspectionEdit(now, rebased.values)).toEqual({ ok: true, rowVersion: 5, changes: { color: "Azul", clientPhone: null } });
  });

  it("mesmo campo, valores diferentes: conflito com o valor atual, e o meu texto preservado", () => {
    const rebased = rebaseInspectionEdit(ORIGINAL, mine({ color: "Azul", mileage: "0" }), current({ color: "Verde", mileage: null }));
    expect(rebased.conflicts).toEqual([{ field: "color", current: "Verde" }, { field: "mileage", current: "" }]);
    expect(rebased.values).toMatchObject({ color: "Azul", mileage: "0" });
  });

  it("os dois lados mudaram para o mesmo valor: sem conflito e nada a enviar", () => {
    const now = current({ clientPhone: "1133334444", color: "Azul" });
    const rebased = rebaseInspectionEdit(ORIGINAL, mine({ clientPhone: "(11) 3333-4444", color: "Azul" }), now);
    expect(rebased.conflicts).toEqual([]);
    expect(prepareInspectionEdit(now, rebased.values)).toEqual({ ok: false, reason: "unchanged" });
  });

  it("texto ainda inválido não se perde; campo ausente fica com o valor do servidor", () => {
    const rebased = rebaseInspectionEdit(ORIGINAL, { plate: "AB%" }, current({ color: "Verde" }));
    expect(rebased.values).toMatchObject({ plate: "AB%", color: "Verde" });
    expect(rebased.conflicts).toEqual([]);
  });

  it("não é mais rascunho: avisa; vistorias diferentes: recusa; nada é alterado nas entradas", () => {
    const values = Object.freeze(mine({ color: "Azul" }));
    expect(rebaseInspectionEdit(Object.freeze({ ...ORIGINAL }), values, Object.freeze(current({ status: "ARCHIVED" }))).editable).toBe(false);
    expect(() => rebaseInspectionEdit(ORIGINAL, values, current({ id: OTHER_TYPE }))).toThrow(TypeError);
  });
});

describe("dados pessoais", () => {
  it("nenhum acesso ao console nem ao armazenamento do navegador", () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((level) => vi.spyOn(console, level).mockImplementation(() => undefined));
    const touched = vi.fn();
    const trap = new Proxy({}, { get: touched, set: touched as never });
    for (const name of ["localStorage", "sessionStorage", "indexedDB"]) vi.stubGlobal(name, trap);
    edit({ clientDocument: "1", clientPhone: "x" });
    prepareInspectionCreation(toInspectionForm(ORIGINAL));
    rebaseInspectionEdit(ORIGINAL, toInspectionForm(ORIGINAL), { ...ORIGINAL, clientName: "Outra" });
    expect(touched).not.toHaveBeenCalled();
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("o módulo não importa React nem Supabase", () => {
    const source = readFileSync(path.resolve(__dirname, "../../../../src/app/torres/torres-inspection-form.ts"), "utf8");
    expect([...source.matchAll(/from "([^"]+)"/g)].map((match) => match[1])).toEqual(["zod", "@/app/torres/torres-inspection-detail", "@/infra/torres-api"]);
  });
});
