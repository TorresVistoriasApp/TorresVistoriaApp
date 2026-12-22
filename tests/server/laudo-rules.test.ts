import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { inspectStatement } from "../../server/src/infra/database/sql-guard.ts";
import { buildCategories, summaryOf } from "../../server/src/modules/vistoria/checklist/checklist-service.ts";
import type { InspectionView } from "../../server/src/modules/vistoria/inspections/inspection-repository.ts";
import { parseCompleteInspection, parseSaveAssessment } from "../../server/src/modules/vistoria/laudos/assessment-input.ts";
import { LAUDO_REPOSITORY_SQL } from "../../server/src/modules/vistoria/laudos/laudo-repository.ts";
import {
  buildVerificationCode,
  completionRequirements,
  formatLaudoNumber,
  LAUDO_OBJECT_KEY_PATTERN,
  laudoContentDigest,
  laudoObjectKey,
} from "../../server/src/modules/vistoria/laudos/laudo-requirements.ts";

/** P1.6.10 — regras da conclusão e identificação do laudo (funções puras), entrada da avaliação e a migration pelo texto. */

const ROOT = path.resolve(import.meta.dirname, "../..");
const MIGRATION = readFileSync(path.join(ROOT, "server/migrations/20261225090000000_create-vistoria-inspection-laudos.sql"), "utf8");
const UP = MIGRATION.slice(0, MIGRATION.indexOf("-- Down Migration"));
const DOWN = MIGRATION.slice(MIGRATION.indexOf("-- Down Migration"));

const FULL = {
  inspectionTypeId: "11111111-1111-4111-8111-111111111111",
  inspectionDate: "2026-12-20",
  clientName: "Cliente",
  plate: "ABC1D23",
  chassis: "9BWZZZ377VT004251",
  brand: "VW",
  model: "Gol",
  situation: "PARTICULAR",
};
const COMPLETE_CHECKLIST = summaryOf(
  buildCategories([]).map((category) => ({ ...category, items: category.items.map((item) => ({ ...item, status: "CONFORME" as const })) })),
);
const ASSESSED = { opinion: "APROVADO" as const, technicalNotes: "Sem avarias estruturais." };

describe("requisitos para concluir", () => {
  it("tudo preenchido → nenhuma pendência", () => {
    expect(completionRequirements({ inspection: FULL, assessment: ASSESSED, checklist: COMPLETE_CHECKLIST, photoCount: 1 })).toEqual([]);
  });

  it("cada pendência com código e mensagem; campos listados na ordem do formulário", () => {
    const pending = summaryOf(buildCategories([]));
    const missing = completionRequirements({
      inspection: { ...FULL, plate: null, chassis: "  ", situation: null },
      assessment: { opinion: null, technicalNotes: "  curta  " },
      checklist: { ...pending, missingNotes: 2 },
      photoCount: 0,
    });
    expect(missing.map((item) => item.code)).toEqual(["FIELDS_MISSING", "CHECKLIST_PENDING", "CHECKLIST_NOTES_MISSING", "PHOTOS_MISSING", "OPINION_MISSING", "TECHNICAL_NOTES_MISSING"]);
    expect(missing[0]).toEqual({ code: "FIELDS_MISSING", message: "Preencha: Placa, Chassi, Situação do veículo.", fields: ["plate", "chassis", "situation"] });
    expect(missing[1]!.message).toBe("45 itens do checklist pendentes.");
    expect(missing[2]!.message).toBe("2 itens não conformes sem observação.");
  });

  it("observações: 10 caracteres contados depois de aparar (emoji conta como um)", () => {
    const run = (technicalNotes: string) => completionRequirements({ inspection: FULL, assessment: { opinion: "REPROVADO", technicalNotes }, checklist: COMPLETE_CHECKLIST, photoCount: 1 });
    expect(run("123456789").map((item) => item.code)).toEqual(["TECHNICAL_NOTES_MISSING"]);
    expect(run("  1234567890  ")).toEqual([]);
    expect(run("12345678🚗").map((item) => item.code)).toEqual(["TECHNICAL_NOTES_MISSING"]);
  });
});

describe("identificação do laudo", () => {
  it("código de verificação no formato do legado, sem 0/O/1/I, aleatório", () => {
    const codes = new Set(Array.from({ length: 200 }, () => buildVerificationCode()));
    expect(codes.size).toBe(200);
    for (const code of codes) expect(code).toMatch(/^TV-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/);
    expect(buildVerificationCode(() => Buffer.alloc(12, 0))).toBe("TV-AAAA-AAAA-AAAA");
    expect(buildVerificationCode(() => Buffer.alloc(12, 31))).toBe("TV-9999-9999-9999");
  });

  it("número: ano da emissão no horário de Brasília e o número da vistoria com 6 dígitos", () => {
    expect(formatLaudoNumber(42, new Date("2026-07-01T12:00:00Z"))).toBe("TV-2026-000042");
    // 1º de janeiro às 01:00 UTC ainda é 31 de dezembro em Brasília.
    expect(formatLaudoNumber(7, new Date("2027-01-01T01:00:00Z"))).toBe("TV-2026-000007");
    expect(formatLaudoNumber(1234567, new Date("2026-07-01T12:00:00Z"))).toBe("TV-2026-1234567");
  });

  it("chave do PDF com empresa, vistoria e laudo; nada mais passa no padrão", () => {
    const [tenant, inspection, laudo] = ["a", "b", "c"].map((ch) => `${ch.repeat(8)}-${ch.repeat(4)}-4${ch.repeat(3)}-8${ch.repeat(3)}-${ch.repeat(12)}`) as [string, string, string];
    expect(laudoObjectKey(tenant, inspection, laudo)).toBe(`tenants/${tenant}/inspections/${inspection}/laudos/${laudo}.pdf`);
    expect(LAUDO_OBJECT_KEY_PATTERN.test(laudoObjectKey(tenant, inspection, laudo))).toBe(true);
    for (const key of [`tenants/${tenant}/inspections/${inspection}/photos/${laudo}`, `tenants/${tenant}/inspections/${inspection}/laudos/${laudo}.pdf/x`, `../${laudo}.pdf`]) {
      expect(LAUDO_OBJECT_KEY_PATTERN.test(key), key).toBe(false);
    }
  });

  it("digest: determinístico e sensível a qualquer dado do laudo", () => {
    const inspection = { ...FULL, number: 1, inspectionTime: null, location: null, clientDocument: null, clientPhone: null, clientEmail: null, renavam: null, version: null, color: null, fuel: null, manufactureYear: null, modelYear: null, mileage: null } as unknown as InspectionView;
    const base = {
      laudoNumber: "TV-2026-000001",
      verificationCode: "TV-AAAA-BBBB-CCCC",
      inspectionTypeName: "Cautelar",
      inspection,
      assessment: ASSESSED,
      checklist: buildCategories([]),
      photos: [{ id: "p1", category: "DOC_VEICULO", sha256: "a".repeat(64) }],
    };
    const digest = laudoContentDigest(base);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(laudoContentDigest({ ...base })).toBe(digest);
    for (const changed of [
      { ...base, verificationCode: "TV-AAAA-BBBB-CCCD" },
      { ...base, inspection: { ...inspection, plate: "XYZ9Z99" } },
      { ...base, assessment: { ...ASSESSED, opinion: "REPROVADO" as const } },
      { ...base, photos: [{ ...base.photos[0]!, sha256: "b".repeat(64) }] },
      { ...base, checklist: buildCategories([{ category: "ESTRUTURA", itemName: "Longarina dianteira", status: "NA", notes: null, rowVersion: 1, updatedAt: "2026-01-01T00:00:00Z" } as never]) },
    ]) {
      expect(laudoContentDigest(changed)).not.toBe(digest);
    }
  });
});

describe("entrada", () => {
  it("avaliação: aparada, \\r\\n → \\n, vazio → nulo; parecer e tamanho validados; nada além dos três campos", () => {
    expect(parseSaveAssessment({ opinion: "APROVADO", technicalNotes: "  linha 1\r\nlinha 2  ", rowVersion: 0 })).toEqual({ opinion: "APROVADO", technicalNotes: "linha 1\nlinha 2", rowVersion: 0 });
    expect(parseSaveAssessment({ opinion: null, technicalNotes: "   ", rowVersion: 3 })).toEqual({ opinion: null, technicalNotes: null, rowVersion: 3 });
    for (const body of [
      { opinion: "OTIMO", technicalNotes: null, rowVersion: 0 },
      { opinion: null, technicalNotes: "x".repeat(5001), rowVersion: 0 },
      { opinion: null, technicalNotes: "a\u0000b", rowVersion: 0 },
      { opinion: null, technicalNotes: null, rowVersion: 0, tenantId: "x" },
      { opinion: null, technicalNotes: null, rowVersion: 1.5 },
    ]) {
      expect(() => parseSaveAssessment(body), JSON.stringify(body)).toThrow();
    }
  });

  it("conclusão: só a versão da vistoria", () => {
    expect(parseCompleteInspection({ rowVersion: 3 })).toBe(3);
    for (const body of [{}, { rowVersion: 0 }, { rowVersion: 1, status: "COMPLETED" }, { rowVersion: "1" }]) expect(() => parseCompleteInspection(body)).toThrow();
  });

  it("SQL do repositório: parametrizado, filtrado pela empresa e aceito pela guarda de transação", () => {
    for (const sql of LAUDO_REPOSITORY_SQL) {
      expect(inspectStatement(sql, "transaction"), sql).toBeNull();
      expect(sql).toMatch(/tenant_id = \$1|\(\s*tenant_id,/);
    }
  });
});

describe("migration do laudo (pelo texto)", () => {
  it("RLS ENABLE + FORCE nas duas tabelas; sem política de DELETE; laudo sem UPDATE", () => {
    for (const table of ["inspection_assessments", "inspection_laudos"]) {
      expect(UP).toContain(`ALTER TABLE vistoria.${table} ENABLE ROW LEVEL SECURITY;`);
      expect(UP).toContain(`ALTER TABLE vistoria.${table} FORCE ROW LEVEL SECURITY;`);
    }
    expect(UP).not.toMatch(/FOR DELETE|FOR ALL/);
    expect(UP).not.toMatch(/CREATE POLICY inspection_laudos_tenant_update/);
    expect(UP).toContain("GRANT SELECT, INSERT, UPDATE ON vistoria.inspection_assessments TO torres_runtime;");
    expect(UP).toContain("GRANT SELECT, INSERT ON vistoria.inspection_laudos TO torres_runtime;");
    expect(UP).not.toMatch(/GRANT[^;]*(DELETE|TRUNCATE)[^;]*inspection_(laudos|assessments)/);
  });

  it("conclusão no gatilho: só DRAFT → COMPLETED, com laudo, avaliação completa e foto; Down restaura e recusa com dados", () => {
    expect(UP).toContain("ELSIF OLD.status = 'DRAFT' AND NEW.status = 'COMPLETED' THEN");
    for (const check of ["FROM vistoria.inspection_laudos l", "a.opinion IS NOT NULL AND char_length(a.technical_notes) >= 10", "p.stored_at IS NOT NULL AND p.deleted_at IS NULL"]) {
      expect(UP).toContain(check);
    }
    expect(UP).toContain("WHEN 'completed' THEN");
    expect(DOWN).toContain("RAISE EXCEPTION 'Rollback de create-vistoria-inspection-laudos interrompido");
    expect(DOWN).toContain("Inclui qualquer outra ida para COMPLETED: só a futura emissão do laudo a habilitará.");
    expect(DOWN).not.toMatch(/\bCASCADE\b/);
  });
});
