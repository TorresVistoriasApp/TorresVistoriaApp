import type { Database } from "./postgres.ts";

/**
 * Estruturas do banco sem as quais ESTA versão da API não pode aceitar requisições (Bloco 4A). Conferidas uma vez, na
 * inicialização (startup.ts). Falha fechada: sem prova, a API não sobe.
 *
 * Hoje: o registro das emissões de laudo e o gatilho que recusa laudo sem emissão. Sem eles, a conclusão da vistoria
 * falharia na hora do uso, ou um laudo ficaria fora da conciliação.
 *
 * Confere os objetos, e não o histórico de migrations: a API não tem (nem deve ter) acesso a `public.pgmigrations`.
 * Só catálogo, só leitura. Erros e logs trazem apenas a categoria.
 */

export type RequiredSchemaVerdict = { ok: true } | { ok: false; reason: "verification_failed" | "migration_missing" };

export const REQUIRED_SCHEMA_SQL = `SELECT
  pg_catalog.to_regclass('vistoria.inspection_laudo_emissions') IS NOT NULL AS emissions,
  EXISTS (
    SELECT 1 FROM pg_catalog.pg_trigger t
     WHERE t.tgrelid = pg_catalog.to_regclass('vistoria.inspection_laudos')
       AND t.tgname = 'inspection_laudos_require_emission' AND t.tgenabled IN ('O', 'A')
  ) AS emission_required`;

/** Nunca lança: qualquer erro ou formato inesperado vira `verification_failed`. */
export async function verifyRequiredSchema(db: Pick<Database, "query">): Promise<RequiredSchemaVerdict> {
  try {
    const { rows } = await db.query<{ emissions: unknown; emission_required: unknown }>(REQUIRED_SCHEMA_SQL);
    const row = rows[0];
    if (rows.length !== 1 || typeof row?.emissions !== "boolean" || typeof row.emission_required !== "boolean") return { ok: false, reason: "verification_failed" };
    return row.emissions && row.emission_required ? { ok: true } : { ok: false, reason: "migration_missing" };
  } catch {
    return { ok: false, reason: "verification_failed" };
  }
}

export class RequiredSchemaRejectedError extends Error {
  readonly code = "DATABASE_SCHEMA_REJECTED";
  readonly reason: "verification_failed" | "migration_missing";

  constructor(reason: "verification_failed" | "migration_missing") {
    super(
      `A API recusou iniciar: o banco não tem as migrations que esta versão exige (${reason}). ` +
        "Aplique as migrations antes de subir a API (ver docs/backend-production-infra.md).",
    );
    this.name = "RequiredSchemaRejectedError";
    this.reason = reason;
  }
}
