import { assertTenantTransaction, type TenantTransaction } from "../../auth/tenant-transaction.ts";
import type { InspectionOpinion, SaveAssessmentInput } from "./assessment-input.ts";

/**
 * Avaliação técnica e laudo da vistoria (P1.6.10), no padrão dos repositórios de empresa: `TenantTransaction`,
 * filtro explícito pela empresa do escopo (`$1 = tx.scope.tenantId`), INSERT com `tenant_id` primeiro, SQL fixo.
 * Rascunho, escopo do responsável e versões são conferidos ANTES pelo serviço (vistoria bloqueada); o banco confere
 * de novo (gatilhos, FKs compostas, CHECKs). A chave do objeto do laudo nunca sai da API.
 */

const ASSESSMENT_COLUMNS = "opinion, technical_notes, row_version, updated_at";
const LAUDO_COLUMNS = "id, laudo_number, verification_code, content_digest, object_key, size_bytes, sha256, issued_by_account_id, issued_at";

/** $1 empresa · $2 vistoria. */
export const GET_ASSESSMENT_SQL = `SELECT ${ASSESSMENT_COLUMNS} FROM vistoria.inspection_assessments WHERE tenant_id = $1 AND inspection_id = $2`;

/** Primeira gravação. $1 empresa · $2 vistoria · $3 parecer · $4 observações · $5 conta. */
export const INSERT_ASSESSMENT_SQL = `INSERT INTO vistoria.inspection_assessments
  (tenant_id, inspection_id, opinion, technical_notes, created_by_account_id, updated_by_account_id)
  VALUES ($1, $2, $3, $4, $5, $5)
  RETURNING ${ASSESSMENT_COLUMNS}`;

/** Nova versão. $1 empresa · $2 vistoria · $3 parecer · $4 observações · $5 conta · $6 versão esperada. */
export const UPDATE_ASSESSMENT_SQL = `UPDATE vistoria.inspection_assessments SET opinion = $3, technical_notes = $4, updated_by_account_id = $5
  WHERE tenant_id = $1 AND inspection_id = $2 AND row_version = $6
  RETURNING ${ASSESSMENT_COLUMNS}`;

/** Laudo da vistoria (no máximo um). $1 empresa · $2 vistoria. */
export const GET_LAUDO_SQL = `SELECT ${LAUDO_COLUMNS} FROM vistoria.inspection_laudos WHERE tenant_id = $1 AND inspection_id = $2`;

/** Relógio da transação (o mesmo `now()` que o banco grava em `issued_at`). $1 empresa · $2 vistoria. */
export const TRANSACTION_NOW_SQL = "SELECT now() AS now FROM vistoria.inspections WHERE tenant_id = $1 AND id = $2";

/**
 * Emissão. $1 empresa · $2 laudo · $3 vistoria · $4 número · $5 código · $6 digest · $7 chave · $8 bytes · $9 sha256 ·
 * $10 conta. `issued_at` pelo banco.
 */
export const INSERT_LAUDO_SQL = `INSERT INTO vistoria.inspection_laudos
  (tenant_id, id, inspection_id, laudo_number, verification_code, content_digest, object_key, size_bytes, sha256, issued_by_account_id)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
  RETURNING ${LAUDO_COLUMNS}`;

/** Emissão, gravada antes do PDF. $1 empresa · $2 laudo · $3 vistoria · $4 chave · $5 conta. */
export const INSERT_LAUDO_EMISSION_SQL = `INSERT INTO vistoria.inspection_laudo_emissions
  (tenant_id, id, inspection_id, object_key, requested_by_account_id)
  VALUES ($1, $2, $3, $4, $5)`;

/** Bloqueia a emissão pendente até o fim da transação que emite o laudo. $1 empresa · $2 laudo. */
export const LOCK_LAUDO_EMISSION_SQL =
  "SELECT id FROM vistoria.inspection_laudo_emissions WHERE tenant_id = $1 AND id = $2 AND state = 'pending' FOR UPDATE";

/**
 * Estado apurado. Sem linha: quem emite ainda a mantém bloqueada (resultado desconhecido). `pending` com o bloqueio
 * obtido: a transação da emissão terminou sem confirmar. $1 empresa · $2 laudo.
 */
export const READ_LAUDO_EMISSION_SQL =
  "SELECT state FROM vistoria.inspection_laudo_emissions WHERE tenant_id = $1 AND id = $2 FOR UPDATE SKIP LOCKED";

/** Resultado apurado (o gatilho confere com o laudo). $1 empresa · $2 laudo · $3 estado. */
export const SETTLE_LAUDO_EMISSION_SQL =
  "UPDATE vistoria.inspection_laudo_emissions SET state = $3 WHERE tenant_id = $1 AND id = $2 AND state = 'pending' RETURNING id";

/**
 * Existe laudo com este id ou com este arquivo? Consultado com a emissão bloqueada, antes de remover o PDF.
 * $1 empresa · $2 laudo · $3 chave.
 */
export const LAUDO_RECORDED_SQL =
  "SELECT EXISTS (SELECT 1 FROM vistoria.inspection_laudos WHERE tenant_id = $1 AND (id = $2 OR object_key = $3)) AS found";

export const LAUDO_REPOSITORY_SQL: readonly string[] = Object.freeze([
  GET_ASSESSMENT_SQL,
  INSERT_ASSESSMENT_SQL,
  UPDATE_ASSESSMENT_SQL,
  GET_LAUDO_SQL,
  TRANSACTION_NOW_SQL,
  INSERT_LAUDO_SQL,
  INSERT_LAUDO_EMISSION_SQL,
  LOCK_LAUDO_EMISSION_SQL,
  READ_LAUDO_EMISSION_SQL,
  SETTLE_LAUDO_EMISSION_SQL,
  LAUDO_RECORDED_SQL,
]);

export interface StoredAssessment {
  opinion: InspectionOpinion | null;
  technicalNotes: string | null;
  /** 0 = ainda não gravada. */
  rowVersion: number;
  updatedAt: string | null;
}

/** Laudo como a API mostra (sem a chave do objeto). */
export interface LaudoView {
  id: string;
  laudoNumber: string;
  verificationCode: string;
  contentDigest: string;
  sizeBytes: number;
  sha256: string;
  issuedByAccountId: string;
  issuedAt: string;
}

export interface StoredLaudo {
  laudo: LaudoView;
  objectKey: string;
}

const iso = (value: Date | string) => new Date(value).toISOString();
export const EMPTY_ASSESSMENT: StoredAssessment = Object.freeze({ opinion: null, technicalNotes: null, rowVersion: 0, updatedAt: null });

type AssessmentRow = { opinion: InspectionOpinion | null; technical_notes: string | null; row_version: number; updated_at: Date | string };
type LaudoRow = {
  id: string;
  laudo_number: string;
  verification_code: string;
  content_digest: string;
  object_key: string;
  size_bytes: number;
  sha256: string;
  issued_by_account_id: string;
  issued_at: Date | string;
};

const toAssessment = (row: AssessmentRow): StoredAssessment => ({
  opinion: row.opinion,
  technicalNotes: row.technical_notes,
  rowVersion: Number(row.row_version),
  updatedAt: iso(row.updated_at),
});

const toLaudo = (row: LaudoRow): StoredLaudo => ({
  laudo: {
    id: row.id,
    laudoNumber: row.laudo_number,
    verificationCode: row.verification_code,
    contentDigest: row.content_digest,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    issuedByAccountId: row.issued_by_account_id,
    issuedAt: iso(row.issued_at),
  },
  objectKey: row.object_key,
});

/** Avaliação gravada, ou a vazia (versão 0). */
export async function findAssessment(tx: TenantTransaction, inspectionId: string): Promise<StoredAssessment> {
  assertTenantTransaction(tx);
  const result = await tx.query<AssessmentRow>(GET_ASSESSMENT_SQL, [tx.scope.tenantId, inspectionId]);
  return result.rows[0] ? toAssessment(result.rows[0]) : EMPTY_ASSESSMENT;
}

export async function insertAssessment(tx: TenantTransaction, inspectionId: string, input: SaveAssessmentInput): Promise<StoredAssessment> {
  assertTenantTransaction(tx);
  const result = await tx.query<AssessmentRow>(INSERT_ASSESSMENT_SQL, [tx.scope.tenantId, inspectionId, input.opinion, input.technicalNotes, tx.scope.accountId]);
  return toAssessment(result.rows[0]!);
}

/** `null` se a versão esperada não é mais a atual. */
export async function updateAssessment(tx: TenantTransaction, inspectionId: string, input: SaveAssessmentInput): Promise<StoredAssessment | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<AssessmentRow>(UPDATE_ASSESSMENT_SQL, [
    tx.scope.tenantId,
    inspectionId,
    input.opinion,
    input.technicalNotes,
    tx.scope.accountId,
    input.rowVersion,
  ]);
  return result.rows[0] ? toAssessment(result.rows[0]) : null;
}

export async function findLaudo(tx: TenantTransaction, inspectionId: string): Promise<StoredLaudo | null> {
  assertTenantTransaction(tx);
  const result = await tx.query<LaudoRow>(GET_LAUDO_SQL, [tx.scope.tenantId, inspectionId]);
  return result.rows[0] ? toLaudo(result.rows[0]) : null;
}

/** `now()` da transação (igual ao `issued_at` que o banco grava na emissão). */
export async function transactionNow(tx: TenantTransaction, inspectionId: string): Promise<Date> {
  assertTenantTransaction(tx);
  const result = await tx.query<{ now: Date | string }>(TRANSACTION_NOW_SQL, [tx.scope.tenantId, inspectionId]);
  const row = result.rows[0];
  if (!row) throw new Error("Vistoria fora do escopo da transação.");
  return new Date(row.now);
}

export interface NewLaudo {
  id: string;
  inspectionId: string;
  laudoNumber: string;
  verificationCode: string;
  contentDigest: string;
  objectKey: string;
  sizeBytes: number;
  sha256: string;
}

export async function insertLaudo(tx: TenantTransaction, laudo: NewLaudo): Promise<StoredLaudo> {
  assertTenantTransaction(tx);
  const result = await tx.query<LaudoRow>(INSERT_LAUDO_SQL, [
    tx.scope.tenantId,
    laudo.id,
    laudo.inspectionId,
    laudo.laudoNumber,
    laudo.verificationCode,
    laudo.contentDigest,
    laudo.objectKey,
    laudo.sizeBytes,
    laudo.sha256,
    tx.scope.accountId,
  ]);
  return toLaudo(result.rows[0]!);
}

export type LaudoEmissionState = "pending" | "confirmed" | "discarded" | "orphaned";

export async function insertLaudoEmission(tx: TenantTransaction, emission: { id: string; inspectionId: string; objectKey: string }): Promise<void> {
  assertTenantTransaction(tx);
  await tx.query(INSERT_LAUDO_EMISSION_SQL, [tx.scope.tenantId, emission.id, emission.inspectionId, emission.objectKey, tx.scope.accountId]);
}

/** `false` se a emissão já foi apurada: esta transação não pode mais emitir com este id. */
export async function lockLaudoEmission(tx: TenantTransaction, laudoId: string): Promise<boolean> {
  assertTenantTransaction(tx);
  return (await tx.query(LOCK_LAUDO_EMISSION_SQL, [tx.scope.tenantId, laudoId])).rows.length === 1;
}

/** Só `false` explícito do banco prova que não há laudo com este id nem com este arquivo. */
export async function isLaudoRecorded(tx: TenantTransaction, laudoId: string, objectKey: string): Promise<boolean> {
  assertTenantTransaction(tx);
  return (await tx.query<{ found: boolean }>(LAUDO_RECORDED_SQL, [tx.scope.tenantId, laudoId, objectKey])).rows[0]?.found !== false;
}

/** `null` se a transação da emissão ainda pode estar em andamento no servidor. */
export async function readLaudoEmission(tx: TenantTransaction, laudoId: string): Promise<LaudoEmissionState | null> {
  assertTenantTransaction(tx);
  return (await tx.query<{ state: LaudoEmissionState }>(READ_LAUDO_EMISSION_SQL, [tx.scope.tenantId, laudoId])).rows[0]?.state ?? null;
}

export async function settleLaudoEmission(tx: TenantTransaction, laudoId: string, state: "confirmed" | "discarded"): Promise<boolean> {
  assertTenantTransaction(tx);
  return (await tx.query(SETTLE_LAUDO_EMISSION_SQL, [tx.scope.tenantId, laudoId, state])).rows.length === 1;
}
