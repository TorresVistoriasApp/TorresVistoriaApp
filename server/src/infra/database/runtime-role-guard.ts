import type { Database } from "./postgres.ts";

/**
 * Verificação do papel de EXECUÇÃO da API (P1.5.1), feita UMA vez na inicialização, antes de aceitar
 * requisições (ver startup.ts). Falha fechada: se não for possível COMPROVAR que o papel é seguro, a API
 * não sobe.
 *
 * Por quê: a RLS (`ENABLE` + `FORCE`) é a segunda barreira de isolamento entre empresas, mas não vale
 * para superusuário nem `BYPASSRLS`, e o dono de uma tabela pode desligá-la (`ALTER TABLE ... NO FORCE`).
 * A API precisa de um papel que só tenha os privilégios de dados concedidos ao grupo `torres_runtime`
 * (migration grant-runtime-role-privileges), sem nada administrativo.
 *
 * O que se exige do papel EFETIVO da conexão:
 * - `session_user = current_user`: sem troca de papel (`SET ROLE`, `options=-c role=...`, PGOPTIONS).
 *   Com troca, a sessão continua sendo do papel de login (`session_user`), que pode voltar a si mesmo a
 *   qualquer momento com `SET ROLE NONE` (ou `SET ROLE <papel de login>`) e recuperar tudo o que esse papel
 *   tem. (`RESET ROLE` volta ao padrão da sessão, que pode ser o próprio papel das opções de conexão);
 * - sem `SUPERUSER`, `BYPASSRLS`, `CREATEROLE`, `CREATEDB` nem `REPLICATION`;
 * - não ser membro (direto ou indireto, por `pg_has_role(..., 'MEMBER')`, que cobre herança e `SET ROLE`)
 *   de papel com esses atributos nem de papel predefinido `pg_*` (pg_read_all_data, pg_database_owner...);
 * - não ser dono, nem membro do dono, do banco, dos esquemas da aplicação (e `public`), das tabelas e
 *   das funções desses esquemas;
 * - não ter `CREATE` no banco nem nesses esquemas, nem `TRUNCATE`, `TRIGGER` ou `REFERENCES` nas tabelas;
 * - esquemas da aplicação presentes e toda tabela de `vistoria` com `ENABLE` + `FORCE ROW LEVEL SECURITY`.
 *
 * A consulta só lê o catálogo e devolve booleanos e contagens: nenhum nome de papel, tabela ou valor sai
 * daqui, e os logs registram só as categorias (`reasons`).
 */

/** Esquemas da aplicação (dados de negócio e identidade). */
export const APP_SCHEMAS: readonly string[] = Object.freeze(["iam", "tenancy", "vistoria"]);
/** Esquemas em que TODA tabela precisa de `ENABLE` + `FORCE ROW LEVEL SECURITY`. */
export const RLS_SCHEMAS: readonly string[] = Object.freeze(["vistoria"]);

export const RUNTIME_ROLE_REASONS = [
  /** Não foi possível concluir a verificação (banco indisponível, erro, resultado inesperado). */
  "verification_failed",
  /** `session_user` diferente de `current_user` (troca de papel na sessão). */
  "role_switched",
  "superuser",
  "bypass_rls",
  /** CREATEROLE, CREATEDB ou REPLICATION. */
  "admin_attributes",
  /** Membro de papel administrativo ou predefinido (`pg_*`). */
  "admin_membership",
  /** Dono (ou membro do dono) do banco, de esquema, tabela ou função da aplicação. */
  "object_owner",
  /** CREATE no banco/esquemas ou TRUNCATE/TRIGGER/REFERENCES nas tabelas. */
  "admin_privileges",
  /** Esquemas da aplicação ausentes ou sem tabelas protegidas (migrations não aplicadas). */
  "schema_not_ready",
  /** Tabela protegida sem ENABLE + FORCE ROW LEVEL SECURITY. */
  "rls_not_enforced",
] as const;
export type RuntimeRoleReason = (typeof RUNTIME_ROLE_REASONS)[number];

export type RuntimeRoleVerdict = { ok: true } | { ok: false; reasons: RuntimeRoleReason[] };

/** Uma instrução, somente leitura, só catálogo. $1 esquemas da aplicação · $2 esquemas com RLS obrigatória. */
export const RUNTIME_ROLE_CHECK_SQL = `WITH me AS (
  SELECT r.oid, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication
    FROM pg_catalog.pg_roles r
   WHERE r.rolname = current_user
), reachable AS (
  SELECT r.rolname, r.rolsuper, r.rolbypassrls, r.rolcreaterole, r.rolcreatedb, r.rolreplication
    FROM pg_catalog.pg_roles r, me
   WHERE r.oid <> me.oid AND pg_catalog.pg_has_role(current_user, r.oid, 'MEMBER')
), app_tables AS (
  SELECT c.oid, c.relowner, c.relrowsecurity, c.relforcerowsecurity, n.nspname
    FROM pg_catalog.pg_class c
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = ANY ($1::text[]) AND c.relkind IN ('r', 'p')
)
SELECT
  (session_user = current_user) AS same_identity,
  (SELECT count(*) FROM me)::int AS identity_rows,
  COALESCE((SELECT rolsuper FROM me), true) AS superuser,
  COALESCE((SELECT rolbypassrls FROM me), true) AS bypass_rls,
  COALESCE((SELECT rolcreaterole OR rolcreatedb OR rolreplication FROM me), true) AS admin_attributes,
  EXISTS (
    SELECT 1 FROM reachable
     WHERE rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb OR rolreplication OR starts_with(rolname, 'pg_')
  ) AS admin_membership,
  (
    EXISTS (SELECT 1 FROM pg_catalog.pg_database d
             WHERE d.datname = pg_catalog.current_database() AND pg_catalog.pg_has_role(current_user, d.datdba, 'MEMBER'))
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n
                WHERE (n.nspname = ANY ($1::text[]) OR n.nspname = 'public')
                  AND pg_catalog.pg_has_role(current_user, n.nspowner, 'MEMBER'))
    OR EXISTS (SELECT 1 FROM app_tables t WHERE pg_catalog.pg_has_role(current_user, t.relowner, 'MEMBER'))
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_proc p
                 JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
                WHERE n.nspname = ANY ($1::text[]) AND pg_catalog.pg_has_role(current_user, p.proowner, 'MEMBER'))
  ) AS object_owner,
  (
    pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE')
    OR EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n
                WHERE (n.nspname = ANY ($1::text[]) OR n.nspname = 'public')
                  AND pg_catalog.has_schema_privilege(n.oid, 'CREATE'))
    OR EXISTS (SELECT 1 FROM app_tables t
                WHERE pg_catalog.has_table_privilege(t.oid, 'TRUNCATE')
                   OR pg_catalog.has_table_privilege(t.oid, 'TRIGGER')
                   OR pg_catalog.has_table_privilege(t.oid, 'REFERENCES'))
  ) AS admin_privileges,
  (SELECT count(*) FROM pg_catalog.pg_namespace n WHERE n.nspname = ANY ($1::text[]))::int AS app_schemas,
  (SELECT count(*) FROM app_tables t WHERE t.nspname = ANY ($2::text[]))::int AS rls_tables,
  EXISTS (
    SELECT 1 FROM app_tables t
     WHERE t.nspname = ANY ($2::text[]) AND NOT (t.relrowsecurity AND t.relforcerowsecurity)
  ) AS rls_not_enforced`;

const BOOLEAN_COLUMNS = [
  "same_identity",
  "superuser",
  "bypass_rls",
  "admin_attributes",
  "admin_membership",
  "object_owner",
  "admin_privileges",
  "rls_not_enforced",
] as const;
const INTEGER_COLUMNS = ["identity_rows", "app_schemas", "rls_tables"] as const;

/** Veredito de verificação inconclusiva (objeto novo a cada chamada: nada compartilhado entre chamadores). */
const failed = (): RuntimeRoleVerdict => ({ ok: false, reasons: ["verification_failed"] });

/**
 * Avalia a linha da verificação. Qualquer formato inesperado (coluna ausente, tipo diferente, NULL) é
 * `verification_failed`: a ausência de prova nunca vira aprovação.
 */
export function evaluateRuntimeRole(row: unknown): RuntimeRoleVerdict {
  if (row === null || typeof row !== "object" || Array.isArray(row)) return failed();
  const values = row as Record<string, unknown>;
  if (BOOLEAN_COLUMNS.some((column) => typeof values[column] !== "boolean")) return failed();
  if (INTEGER_COLUMNS.some((column) => !Number.isInteger(values[column]))) return failed();
  if (values.identity_rows !== 1) return failed();

  const reasons: RuntimeRoleReason[] = [];
  if (values.same_identity !== true) reasons.push("role_switched");
  if (values.superuser) reasons.push("superuser");
  if (values.bypass_rls) reasons.push("bypass_rls");
  if (values.admin_attributes) reasons.push("admin_attributes");
  if (values.admin_membership) reasons.push("admin_membership");
  if (values.object_owner) reasons.push("object_owner");
  if (values.admin_privileges) reasons.push("admin_privileges");
  if (values.app_schemas !== APP_SCHEMAS.length || (values.rls_tables as number) < 1) reasons.push("schema_not_ready");
  if (values.rls_not_enforced) reasons.push("rls_not_enforced");
  return reasons.length === 0 ? { ok: true } : { ok: false, reasons };
}

/**
 * Executa a verificação pela conexão da API. Nunca lança: erro de banco, timeout ou resultado diferente de
 * exatamente uma linha viram `verification_failed` (o chamador decide recusar a subida).
 */
export async function verifyRuntimeDatabaseRole(db: Pick<Database, "query">): Promise<RuntimeRoleVerdict> {
  try {
    const result = await db.query(RUNTIME_ROLE_CHECK_SQL, [[...APP_SCHEMAS], [...RLS_SCHEMAS]]);
    if (result.rows.length !== 1) return failed();
    return evaluateRuntimeRole(result.rows[0]);
  } catch {
    return failed();
  }
}

/** A API recusou iniciar. A mensagem traz só as categorias (sem papel, URL ou valores). */
export class RuntimeRoleRejectedError extends Error {
  readonly code = "DATABASE_ROLE_REJECTED";
  readonly reasons: readonly RuntimeRoleReason[];

  constructor(reasons: readonly RuntimeRoleReason[]) {
    super(
      `A API recusou iniciar: o papel de banco da conexão da API não atende aos requisitos de segurança (${reasons.join(", ")}). ` +
        "Use o papel de execução restrito (ver docs/backend-database-roles.md).",
    );
    this.name = "RuntimeRoleRejectedError";
    this.reasons = [...reasons];
  }
}
