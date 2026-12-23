import type { Database } from "../../infra/database/postgres.ts";

/**
 * Validação pública do laudo (P1.7.4): a ÚNICA leitura de dados de empresa sem sessão nem empresa.
 *
 * Não há `TenantTransaction` porque não há empresa: a busca é feita pela função `vistoria.verify_laudo_code`
 * (migration create-vistoria-laudo-verification), SECURITY DEFINER de `torres_laudo_verifier`, por igualdade exata
 * do código. A API (torres_runtime) só tem EXECUTE nela; a RLS das tabelas continua valendo para todo o resto.
 * Uma única instrução, sem transação (autocommit pelo pool, com a guarda de SQL de sempre).
 */

/** $1 código de verificação, já no formato do CHECK. `inspection_date` como texto (AAAA-MM-DD), sem fuso. */
export const VERIFY_LAUDO_CODE_SQL =
  "SELECT laudo_number, issued_at, company_name, inspection_date::text AS inspection_date, object_key, size_bytes, sha256 FROM vistoria.verify_laudo_code($1)";

/** Registro devolvido pela função. `objectKey`, `sizeBytes` e `sha256` servem só à conferência do PDF: nunca saem da API. */
export interface VerifiedLaudoRecord {
  laudoNumber: string;
  issuedAt: string;
  companyName: string | null;
  inspectionDate: string | null;
  objectKey: string;
  sizeBytes: number;
  sha256: string;
}

type Row = {
  laudo_number: string;
  issued_at: Date | string;
  company_name: string | null;
  inspection_date: string | null;
  object_key: string;
  size_bytes: number;
  sha256: string;
};

export async function findLaudoByVerificationCode(db: Pick<Database, "query">, code: string): Promise<VerifiedLaudoRecord | null> {
  const result = await db.query<Row>(VERIFY_LAUDO_CODE_SQL, [code]);
  const row = result.rows[0];
  if (!row) return null;
  return {
    laudoNumber: row.laudo_number,
    issuedAt: new Date(row.issued_at).toISOString(),
    companyName: row.company_name,
    inspectionDate: row.inspection_date,
    objectKey: row.object_key,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
  };
}
