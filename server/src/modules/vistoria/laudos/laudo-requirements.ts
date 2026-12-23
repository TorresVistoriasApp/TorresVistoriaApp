import { createHash, randomBytes } from "node:crypto";
import type { ChecklistSummary } from "../checklist/checklist-input.ts";
import type { ChecklistCategoryView } from "../checklist/checklist-service.ts";
import type { InspectionView } from "../inspections/inspection-repository.ts";
import { TECHNICAL_NOTES_LIMITS, type InspectionOpinion } from "./assessment-input.ts";

/**
 * Regras da conclusão e identificação do laudo (P1.6.10). Funções PURAS (sem banco nem rede).
 *
 * Requisitos para concluir (os do laudo do legado, src/modules/torres-vistoria/components/laudo/laudo-readiness.tsx):
 * - dados: os campos obrigatórios da vistoria concluída (os mesmos do CHECK inspections_completed_fields_check);
 * - checklist completo: nenhum item pendente e todo "não conforme" com observação;
 * - fotos: ao menos uma armazenada (a obrigatoriedade por categoria está desligada no legado);
 * - parecer técnico informado;
 * - observações técnicas com pelo menos 10 caracteres.
 */

export const COMPLETION_REQUIRED_FIELDS: ReadonlyArray<readonly [keyof InspectionView, string]> = Object.freeze([
  ["inspectionTypeId", "Tipo de vistoria"],
  ["inspectionDate", "Data da vistoria"],
  ["clientName", "Nome do cliente"],
  ["plate", "Placa"],
  ["chassis", "Chassi"],
  ["brand", "Marca"],
  ["model", "Modelo"],
  ["situation", "Situação do veículo"],
]);

export type CompletionRequirementCode =
  | "FIELDS_MISSING"
  | "CHECKLIST_PENDING"
  | "CHECKLIST_NOTES_MISSING"
  | "PHOTOS_MISSING"
  | "OPINION_MISSING"
  | "TECHNICAL_NOTES_MISSING";

export interface CompletionRequirement {
  code: CompletionRequirementCode;
  message: string;
  /** Só em FIELDS_MISSING: os campos (nomes da API). */
  fields?: string[];
}

export interface CompletionInput {
  inspection: Pick<InspectionView, "inspectionTypeId" | "inspectionDate" | "clientName" | "plate" | "chassis" | "brand" | "model" | "situation">;
  assessment: { opinion: InspectionOpinion | null; technicalNotes: string | null };
  checklist: ChecklistSummary;
  photoCount: number;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export function completionRequirements(input: CompletionInput): CompletionRequirement[] {
  const missing: CompletionRequirement[] = [];
  const fields = COMPLETION_REQUIRED_FIELDS.filter(([field]) => {
    const value = input.inspection[field as keyof CompletionInput["inspection"]];
    return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
  });
  if (fields.length > 0) {
    missing.push({ code: "FIELDS_MISSING", message: `Preencha: ${fields.map(([, label]) => label).join(", ")}.`, fields: fields.map(([field]) => field) });
  }
  if (input.checklist.pending > 0) {
    missing.push({ code: "CHECKLIST_PENDING", message: `${plural(input.checklist.pending, "item do checklist pendente", "itens do checklist pendentes")}.` });
  }
  if (input.checklist.missingNotes > 0) {
    missing.push({
      code: "CHECKLIST_NOTES_MISSING",
      message: `${plural(input.checklist.missingNotes, "item não conforme sem observação", "itens não conformes sem observação")}.`,
    });
  }
  if (input.photoCount < 1) missing.push({ code: "PHOTOS_MISSING", message: "Envie ao menos uma foto." });
  if (!input.assessment.opinion) missing.push({ code: "OPINION_MISSING", message: "Selecione o parecer técnico." });
  if ([...(input.assessment.technicalNotes ?? "").trim()].length < TECHNICAL_NOTES_LIMITS.completionMin) {
    missing.push({ code: "TECHNICAL_NOTES_MISSING", message: `Descreva as observações técnicas (mínimo ${TECHNICAL_NOTES_LIMITS.completionMin} caracteres).` });
  }
  return missing;
}

// ---------------------------------------------------------------------------
// Identificação do laudo (mesmos formatos do legado: src/modules/torres-vistoria/domain/laudo/verification-code.ts)
// ---------------------------------------------------------------------------

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/**
 * Formato do código de verificação: o MESMO do CHECK `inspection_laudos_verification_code_check` (conferido por
 * tests/server/laudo-verification.test.ts) e do alfabeto acima. A validação pública só consulta o banco com um
 * código neste formato.
 */
export const VERIFICATION_CODE_PATTERN = /^TV-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}-[A-HJ-NP-Z2-9]{4}$/;

/** Código de verificação opaco (ex.: TV-K7M2-9XQH-4NWP), independente do número da vistoria (sem enumeração). */
export function buildVerificationCode(random: (size: number) => Buffer = randomBytes): string {
  // 256 é múltiplo de 32: o módulo não introduz viés.
  const raw = [...random(12)].map((byte) => CODE_ALPHABET[byte % CODE_ALPHABET.length]).join("");
  return `TV-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}`;
}

/** Número público do laudo (ex.: TV-2026-000148): ano da emissão no horário de Brasília + número da vistoria. */
export function formatLaudoNumber(inspectionNumber: number, issuedAt: Date): string {
  const year = new Intl.DateTimeFormat("en-US", { timeZone: "America/Sao_Paulo", year: "numeric" }).format(issuedAt);
  return `TV-${year}-${String(inspectionNumber).padStart(6, "0")}`;
}

export const LAUDO_OBJECT_KEY_PATTERN = /^tenants\/[0-9a-f-]{36}\/inspections\/[0-9a-f-]{36}\/laudos\/[0-9a-f-]{36}\.pdf$/;

/** Chave do PDF do laudo no armazenamento privado: empresa, vistoria e laudo (CHECK no banco). */
export function laudoObjectKey(tenantId: string, inspectionId: string, laudoId: string): string {
  return `tenants/${tenantId}/inspections/${inspectionId}/laudos/${laudoId}.pdf`;
}

export interface LaudoDigestInput {
  laudoNumber: string;
  verificationCode: string;
  inspectionTypeName: string | null;
  inspection: InspectionView;
  assessment: { opinion: InspectionOpinion | null; technicalNotes: string | null };
  checklist: readonly ChecklistCategoryView[];
  photos: ReadonlyArray<{ id: string; category: string; sha256: string }>;
}

/**
 * Digest do CONTEÚDO do laudo: SHA-256 de um retrato canônico (ordem fixa) dos dados da vistoria, da avaliação, do
 * checklist e das fotos (id, categoria e SHA-256 de cada arquivo), com número e código. Amarra o PDF à vistoria;
 * aparece no próprio PDF (o hash do ARQUIVO não pode aparecer nele: referência circular).
 */
export function laudoContentDigest(input: LaudoDigestInput): string {
  const { inspection } = input;
  const snapshot = [
    "TORRES_LAUDO_V1",
    input.laudoNumber,
    input.verificationCode,
    [
      inspection.number,
      inspection.inspectionTypeId,
      input.inspectionTypeName,
      inspection.inspectionDate,
      inspection.inspectionTime,
      inspection.location,
      inspection.clientName,
      inspection.clientDocument,
      inspection.clientPhone,
      inspection.clientEmail,
      inspection.plate,
      inspection.chassis,
      inspection.renavam,
      inspection.brand,
      inspection.model,
      inspection.version,
      inspection.color,
      inspection.fuel,
      inspection.manufactureYear,
      inspection.modelYear,
      inspection.mileage,
      inspection.situation,
    ],
    [input.assessment.opinion, input.assessment.technicalNotes],
    input.checklist.flatMap((category) => category.items.map((item) => [category.key, item.name, item.status, item.notes])),
    input.photos.map((photo) => [photo.id, photo.category, photo.sha256]),
  ];
  return createHash("sha256").update(JSON.stringify(snapshot)).digest("hex");
}
