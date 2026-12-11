-- Up Migration
--
-- P1.5.1 — privilégios MÍNIMOS do papel de EXECUÇÃO da API. Ver docs/backend-database-roles.md.
--
-- Modelo:
-- - torres_runtime: papel de GRUPO, NOLOGIN, sem nenhum atributo administrativo e sem ser dono de nada.
--   Recebe aqui só o que as consultas atuais da API usam (levantado em server/src).
-- - Papéis de LOGIN da API (ex.: torres_app): membros de torres_runtime, criados e mantidos FORA das
--   migrations (provisionamento manual; papéis valem para o servidor inteiro, não para um banco).
-- - O papel que executa as migrations continua dono de esquemas, tabelas e funções. Como dono ele não é
--   a conexão da API: a API recusa subir com ele (server/src/infra/database/runtime-role-guard.ts).
--
-- Pré-requisito: torres_runtime precisa existir ANTES desta migration. Se não existir (ou tiver qualquer
-- atributo administrativo, ou for membro de outro papel), a migration falha sem alterar nada.
--
-- Fora daqui, de propósito:
-- - DELETE e TRUNCATE (nenhuma exclusão física pela API; TRUNCATE ignoraria a RLS);
-- - REFERENCES, TRIGGER, CREATE em esquemas, propriedade de objetos, GRANT OPTION;
-- - iam.one_time_tokens (sem uso no código) e public.pgmigrations (só o papel de migrations);
-- - ALTER DEFAULT PRIVILEGES: cada migration futura que criar tabela concede, explicitamente e com
--   revisão, só o que a API precisar (o teste tests/server/runtime-grants-architecture.test.ts cobra isso).
-- EXECUTE de funções: as funções da aplicação mantêm o padrão do PostgreSQL (PUBLIC); nenhuma é
-- SECURITY DEFINER, então executá-las não concede privilégio além do papel que chama.

DO $$
DECLARE
  runtime_role pg_catalog.pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO runtime_role FROM pg_catalog.pg_roles WHERE rolname = 'torres_runtime';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'P1.5.1: o papel torres_runtime não existe. Provisione-o antes das migrations (docs/backend-database-roles.md). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
  IF runtime_role.rolcanlogin OR runtime_role.rolsuper OR runtime_role.rolbypassrls OR runtime_role.rolcreatedb
     OR runtime_role.rolcreaterole OR runtime_role.rolreplication THEN
    RAISE EXCEPTION 'P1.5.1: torres_runtime precisa ser NOLOGIN e sem atributos administrativos. Nada foi alterado.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = runtime_role.oid) THEN
    RAISE EXCEPTION 'P1.5.1: torres_runtime não pode ser membro de outro papel. Nada foi alterado.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
END
$$;

GRANT USAGE ON SCHEMA iam, tenancy, vistoria TO torres_runtime;

-- Identidade e sessões (login, sessão atual, troca de empresa, logout, rotação).
GRANT SELECT ON iam.accounts TO torres_runtime;
GRANT UPDATE (password_hash, password_algo) ON iam.accounts TO torres_runtime;  -- regravação do hash (rehash)
GRANT SELECT, INSERT ON iam.sessions TO torres_runtime;
GRANT UPDATE (last_seen_at, idle_expires_at, revoked_at, revoked_reason) ON iam.sessions TO torres_runtime;
GRANT SELECT ON iam.memberships TO torres_runtime;
GRANT SELECT ON iam.platform_admins TO torres_runtime;
GRANT INSERT ON iam.auth_events TO torres_runtime;  -- trilha só de acréscimo
-- Login, logout e troca de empresa gravam o evento com `RETURNING id`, o que exige SELECT na coluna
-- devolvida. Só `id`: a API recupera o identificador gerado e não lê conta, evento, IP nem sessão.
GRANT SELECT (id) ON iam.auth_events TO torres_runtime;
GRANT SELECT, INSERT ON iam.auth_attempts TO torres_runtime;
GRANT UPDATE (attempt_count, last_attempt_at) ON iam.auth_attempts TO torres_runtime;  -- ON CONFLICT DO UPDATE
GRANT SELECT ON tenancy.tenants TO torres_runtime;

-- Vistorias (RLS ENABLE + FORCE continua valendo: estes privilégios não a contornam).
GRANT SELECT ON vistoria.inspection_types TO torres_runtime;
GRANT SELECT, INSERT ON vistoria.inspection_counters TO torres_runtime;
GRANT UPDATE (last_number, updated_at) ON vistoria.inspection_counters TO torres_runtime;  -- ON CONFLICT DO UPDATE
-- UPDATE em nível de tabela: o gatilho inspections_before_update já recusa mudar identidade, empresa,
-- número, criador e responsável, e controla status, versão e exclusão lógica.
GRANT SELECT, INSERT, UPDATE ON vistoria.inspections TO torres_runtime;
GRANT INSERT ON vistoria.inspection_events TO torres_runtime;  -- trilha só de acréscimo; a API não a lê

-- Down Migration
--
-- Remove SOMENTE o que o Up concedeu. Não remove o papel torres_runtime (provisionado fora das migrations).

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'torres_runtime') THEN
    RAISE EXCEPTION 'Rollback de grant-runtime-role-privileges interrompido: o papel torres_runtime não existe. Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
END
$$;

REVOKE ALL ON vistoria.inspection_events FROM torres_runtime;
REVOKE ALL ON vistoria.inspections FROM torres_runtime;
REVOKE ALL ON vistoria.inspection_counters FROM torres_runtime;
REVOKE ALL ON vistoria.inspection_types FROM torres_runtime;
REVOKE ALL ON tenancy.tenants FROM torres_runtime;
REVOKE ALL ON iam.auth_attempts FROM torres_runtime;
REVOKE ALL ON iam.auth_events FROM torres_runtime;
REVOKE ALL ON iam.platform_admins FROM torres_runtime;
REVOKE ALL ON iam.memberships FROM torres_runtime;
REVOKE ALL ON iam.sessions FROM torres_runtime;
REVOKE ALL ON iam.accounts FROM torres_runtime;
REVOKE USAGE ON SCHEMA iam, tenancy, vistoria FROM torres_runtime;
