import { z } from "zod";
import { HttpError } from "../../../shared/errors/http-error.ts";

/**
 * P1.7.1 — entrada e montagem das respostas do Dashboard (funções puras, sem banco).
 *
 * Nenhuma entrada identifica empresa, conta ou responsável: o escopo vem só da sessão
 * (`tenantScopeOf` → `withTenantTransaction` → `responsibleScopeOf`). A única entrada
 * aceita é o ano da evolução mensal.
 */

/** Faixa aceita para o ano da evolução mensal (inclusiva). */
export const DASHBOARD_YEAR_LIMITS = Object.freeze({ min: 2000, max: 2100 });

/** Quantas marcas aparecem nominalmente; as demais somam em `others`. */
export const DASHBOARD_BRAND_TOP_LIMIT = 10;

/** Escopo do Dashboard: empresa inteira (SUPER_ADMIN) ou só as vistorias do responsável (demais papéis). */
export const DASHBOARD_SCOPES = ["TENANT", "OWN"] as const;
export type DashboardScope = (typeof DASHBOARD_SCOPES)[number];

/** Ano como texto de 4 dígitos (sem sinal, espaço, decimal ou expoente), convertido e limitado à faixa. */
const yearSchema = z
  .string()
  .regex(/^[0-9]{4}$/, { message: "deve ter 4 dígitos" })
  .transform(Number)
  .pipe(
    z
      .number()
      .int()
      .min(DASHBOARD_YEAR_LIMITS.min, { message: `deve estar entre ${DASHBOARD_YEAR_LIMITS.min} e ${DASHBOARD_YEAR_LIMITS.max}` })
      .max(DASHBOARD_YEAR_LIMITS.max, { message: `deve estar entre ${DASHBOARD_YEAR_LIMITS.min} e ${DASHBOARD_YEAR_LIMITS.max}` }),
  );

const monthlyQuerySchema = z.object({ year: yearSchema }).strict();

function validationError(issues: z.core.$ZodIssue[]): HttpError {
  return new HttpError(
    400,
    "VALIDATION_ERROR",
    "Requisição inválida.",
    issues.map((issue) => ({
      location: "querystring",
      path: `/${issue.path.map(String).join("/")}`,
      rule: issue.code,
      message: issue.message,
    })),
  );
}

/** `?year=AAAA` obrigatório, de 2000 a 2100; qualquer outro nome é recusado (400). */
export function parseMonthlyQuery(query: unknown): { year: number } {
  const parsed = monthlyQuerySchema.safeParse(query ?? {});
  if (!parsed.success) throw validationError(parsed.error.issues);
  return { year: parsed.data.year };
}

/** Ano dentro da faixa (defesa em profundidade: a rota já valida). */
export function assertDashboardYear(year: number): void {
  if (!Number.isInteger(year) || year < DASHBOARD_YEAR_LIMITS.min || year > DASHBOARD_YEAR_LIMITS.max) {
    throw new RangeError("Ano fora da faixa do Dashboard.");
  }
}

// ---------------------------------------------------------------------------
// Totais por status
// ---------------------------------------------------------------------------

export interface InspectionStatusTotals {
  total: number;
  draft: number;
  completed: number;
  archived: number;
}

/** Totais coerentes: inteiros não negativos e `total` igual à soma dos três status (o CHECK do banco só admite esses). */
export function assertStatusTotals(totals: InspectionStatusTotals): InspectionStatusTotals {
  const values = [totals.total, totals.draft, totals.completed, totals.archived];
  if (!values.every((value) => Number.isInteger(value) && value >= 0) || totals.total !== totals.draft + totals.completed + totals.archived) {
    throw new Error("Totais do Dashboard incoerentes.");
  }
  return { total: totals.total, draft: totals.draft, completed: totals.completed, archived: totals.archived };
}

// ---------------------------------------------------------------------------
// Evolução mensal
// ---------------------------------------------------------------------------

export interface MonthlyCountRow {
  /** Mês de 1 a 12. */
  month: number;
  count: number;
}

export interface MonthlyPoint {
  /** `AAAA-MM`. */
  month: string;
  inspections: number;
}

/**
 * Série de EXATAMENTE 12 meses do ano, em ordem; mês sem vistorias = 0. O banco agrupa só os meses
 * que têm vistorias; aqui não se soma nada, só se completa a série (mês fora de 1–12 ou repetido = erro).
 */
export function buildMonthlySeries(year: number, rows: readonly MonthlyCountRow[]): MonthlyPoint[] {
  assertDashboardYear(year);
  const counts = new Map<number, number>();
  for (const row of rows) {
    if (!Number.isInteger(row.month) || row.month < 1 || row.month > 12 || counts.has(row.month)) {
      throw new Error("Mês inválido na evolução mensal.");
    }
    if (!Number.isInteger(row.count) || row.count < 0) throw new Error("Contagem inválida na evolução mensal.");
    counts.set(row.month, row.count);
  }
  return Array.from({ length: 12 }, (_, index) => ({
    month: `${year}-${String(index + 1).padStart(2, "0")}`,
    inspections: counts.get(index + 1) ?? 0,
  }));
}

// ---------------------------------------------------------------------------
// Marcas
// ---------------------------------------------------------------------------

/**
 * Linha da consulta de marcas (já agregada no PostgreSQL):
 * - `brand`: uma por marca do top, com `position` 1..N (ordem: mais vistorias, depois a chave normalizada);
 * - `others`: soma das marcas fora do top (0 se não houver);
 * - `unknown`: vistorias com marca nula ou vazia;
 * - `total`: todas as vistorias do escopo.
 */
export interface BrandRow {
  kind: "brand" | "others" | "unknown" | "total";
  label: string | null;
  count: number;
  position: number | null;
}

export interface BrandDistribution {
  items: { brand: string; count: number }[];
  others: number;
  unknown: number;
  total: number;
}

/**
 * Normalização da marca para AGRUPAR (espelho do SQL de `BRANDS_SQL`): espaços nas pontas removidos,
 * sequências de espaço viram um só e a comparação ignora maiúsculas/minúsculas. Vazia → `null` (desconhecida).
 * Usada nos testes para documentar a regra; a agregação real é feita no PostgreSQL.
 */
export function brandGroupKey(value: string | null): string | null {
  if (value === null) return null;
  const label = value.replace(/\s+/g, " ").trim();
  return label === "" ? null : label.toLowerCase();
}

/** Monta a resposta das marcas a partir das linhas agregadas, conferindo que as partes somam o total. */
export function buildBrandDistribution(rows: readonly BrandRow[], topLimit = DASHBOARD_BRAND_TOP_LIMIT): BrandDistribution {
  const brands = rows.filter((row) => row.kind === "brand");
  const single = (kind: BrandRow["kind"]) => {
    const found = rows.filter((row) => row.kind === kind);
    if (found.length !== 1) throw new Error(`Linha "${kind}" ausente ou repetida na consulta de marcas.`);
    return found[0]!.count;
  };
  if (rows.some((row) => !["brand", "others", "unknown", "total"].includes(row.kind))) throw new Error("Linha desconhecida na consulta de marcas.");
  if (brands.length > topLimit) throw new Error("Mais marcas que o limite do top.");
  const sorted = [...brands].sort((a, b) => (a.position ?? 0) - (b.position ?? 0));
  sorted.forEach((row, index) => {
    if (row.position !== index + 1 || row.label === null || row.label === "" || !Number.isInteger(row.count) || row.count < 1) {
      throw new Error("Marca inválida na consulta de marcas.");
    }
  });
  const others = single("others");
  const unknown = single("unknown");
  const total = single("total");
  const listed = sorted.reduce((sum, row) => sum + row.count, 0);
  if (listed + others + unknown !== total) throw new Error("Marcas do Dashboard incoerentes.");
  if (others > 0 && sorted.length < topLimit) throw new Error("Marcas fora do top sem o top completo.");
  return { items: sorted.map((row) => ({ brand: row.label!, count: row.count })), others, unknown, total };
}
