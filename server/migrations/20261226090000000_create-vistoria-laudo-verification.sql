-- Up Migration
--
-- P1.7.4 — validação pública do laudo. Ver docs/backend-business-data.md ("Validação pública do laudo") e
-- docs/backend-database-roles.md (torres_laudo_verifier).
--
-- A rota pública GET /api/v1/vistoria/public/laudos/:code não tem sessão nem empresa, e a RLS (ENABLE + FORCE, por
-- app.tenant_id) não deixa a API ver laudo nenhum sem o contexto da empresa. Em vez de afrouxar a RLS ou os
-- privilégios de torres_runtime, a busca pelo código é UMA função SECURITY DEFINER, vistoria.verify_laudo_code(text)
-- (única exceção à regra "nada de SECURITY DEFINER", cobrada por tests/server/runtime-grants-architecture.test.ts):
-- - dona: torres_laudo_verifier, grupo NOLOGIN provisionado FORA das migrations (como torres_runtime e
--   torres_maintenance), sem atributos administrativos e sem ser membro de nenhum papel;
-- - o grupo lê só as colunas que a função devolve (SELECT por coluna) e só por políticas de leitura exclusivas dele
--   (TO torres_laudo_verifier). Nas vistorias, só as que têm laudo. torres_runtime não ganha política nem coluna;
-- - busca por igualdade exata do código (índice único inspection_laudos_verification_code_key): nenhuma lista,
--   prefixo ou padrão. O formato do código não é repetido aqui: o CHECK inspection_laudos_verification_code_check
--   garante o que está gravado, e a API confere o mesmo padrão antes de chamar a função;
-- - vistoria excluída fica de fora (hoje a concluída nem pode ser excluída; a regra é defensiva);
-- - search_path fixo (pg_catalog, pg_temp) e nomes sempre qualificados;
-- - EXECUTE revogado de PUBLIC e concedido só a torres_runtime.
--
-- Quem não é superusuário só transfere a função a outro dono se puder assumir esse papel (SET) e se o novo dono
-- tiver CREATE no esquema. O grupo recebe CREATE em vistoria SÓ para a transferência e o perde logo em seguida,
-- nesta mesma transação.
--
-- Pré-requisitos (docs/backend-database-roles.md): torres_laudo_verifier existe, NOLOGIN, sem atributos
-- administrativos e sem ser membro de outro papel; o papel que executa as migrations pode assumi-lo (SET).
-- Senão a migration falha sem alterar nada.

DO $$
DECLARE
  verifier_role pg_catalog.pg_roles%ROWTYPE;
BEGIN
  SELECT * INTO verifier_role FROM pg_catalog.pg_roles WHERE rolname = 'torres_laudo_verifier';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'P1.7.4: o papel torres_laudo_verifier não existe. Provisione-o antes das migrations (docs/backend-database-roles.md). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
  IF verifier_role.rolcanlogin OR verifier_role.rolsuper OR verifier_role.rolbypassrls OR verifier_role.rolcreatedb
     OR verifier_role.rolcreaterole OR verifier_role.rolreplication THEN
    RAISE EXCEPTION 'P1.7.4: torres_laudo_verifier precisa ser NOLOGIN e sem atributos administrativos. Nada foi alterado.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m WHERE m.member = verifier_role.oid) THEN
    RAISE EXCEPTION 'P1.7.4: torres_laudo_verifier não pode ser membro de outro papel. Nada foi alterado.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF EXISTS (
    SELECT 1 FROM pg_catalog.pg_roles r
     WHERE r.rolname = 'torres_runtime' AND pg_catalog.pg_has_role(r.oid, verifier_role.oid, 'MEMBER')
  ) THEN
    RAISE EXCEPTION 'P1.7.4: torres_runtime não pode ser membro de torres_laudo_verifier. Nada foi alterado.'
      USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF NOT pg_catalog.pg_has_role(current_user, verifier_role.oid, 'SET') THEN
    RAISE EXCEPTION 'P1.7.4: o papel das migrations precisa poder assumir torres_laudo_verifier (GRANT ... WITH SET TRUE). Nada foi alterado.'
      USING ERRCODE = 'insufficient_privilege';
  END IF;
END
$$;

-- Leitura do dono da função: só as colunas devolvidas e as usadas na junção.
GRANT USAGE ON SCHEMA tenancy, vistoria TO torres_laudo_verifier;
GRANT SELECT (tenant_id, inspection_id, laudo_number, verification_code, object_key, size_bytes, sha256, issued_at) ON vistoria.inspection_laudos TO torres_laudo_verifier;
GRANT SELECT (tenant_id, id, inspection_date, deleted_at) ON vistoria.inspections TO torres_laudo_verifier;
GRANT SELECT (id, display_name) ON tenancy.tenants TO torres_laudo_verifier;

-- Políticas exclusivas do dono da função (permissivas, só leitura). As políticas por empresa seguem iguais.
CREATE POLICY inspection_laudos_verifier_select ON vistoria.inspection_laudos
  FOR SELECT
  TO torres_laudo_verifier
  USING (true);
CREATE POLICY inspections_verifier_select ON vistoria.inspections
  FOR SELECT
  TO torres_laudo_verifier
  USING (EXISTS (
    SELECT 1 FROM vistoria.inspection_laudos l
     WHERE l.tenant_id = inspections.tenant_id AND l.inspection_id = inspections.id
  ));

CREATE FUNCTION vistoria.verify_laudo_code(p_code text)
  RETURNS TABLE (
    laudo_number    text,
    issued_at       timestamptz,
    company_name    text,
    inspection_date date,
    object_key      text,
    size_bytes      integer,
    sha256          text
  )
  LANGUAGE sql
  STABLE
  STRICT
  SECURITY DEFINER
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT l.laudo_number, l.issued_at, t.display_name, i.inspection_date, l.object_key, l.size_bytes, l.sha256
    FROM vistoria.inspection_laudos l
    JOIN vistoria.inspections i ON i.tenant_id = l.tenant_id AND i.id = l.inspection_id
    JOIN tenancy.tenants t ON t.id = l.tenant_id
   WHERE l.verification_code = p_code
     AND i.deleted_at IS NULL
$$;

COMMENT ON FUNCTION vistoria.verify_laudo_code(text) IS
  'Validação pública do laudo (P1.7.4): busca por igualdade exata do código de verificação, sem contexto de empresa. Executa com os privilégios do dono, torres_laudo_verifier; EXECUTE só para torres_runtime. A chave do objeto e o SHA-256 servem à conferência do PDF pela API e nunca saem dela.';

-- Privilégios da função ANTES da transferência (depois dela, só o novo dono pode concedê-los).
REVOKE ALL ON FUNCTION vistoria.verify_laudo_code(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION vistoria.verify_laudo_code(text) TO torres_runtime;

-- Transferência: CREATE no esquema só durante esta instrução.
GRANT CREATE ON SCHEMA vistoria TO torres_laudo_verifier;
ALTER FUNCTION vistoria.verify_laudo_code(text) OWNER TO torres_laudo_verifier;
REVOKE CREATE ON SCHEMA vistoria FROM torres_laudo_verifier;

-- Down Migration
--
-- A função só lê: nada a preservar. Ela é removida pelo próprio dono (quem executa as migrations só o assume para
-- isso, dentro desta transação); depois saem as políticas e os privilégios do grupo. O grupo torres_laudo_verifier
-- NÃO é removido aqui: papéis são do servidor inteiro e saem só pelo procedimento manual
-- (docs/backend-database-roles.md).

SET LOCAL ROLE torres_laudo_verifier;
DROP FUNCTION vistoria.verify_laudo_code(text);
RESET ROLE;

DROP POLICY inspections_verifier_select ON vistoria.inspections;
DROP POLICY inspection_laudos_verifier_select ON vistoria.inspection_laudos;

REVOKE SELECT (id, display_name) ON tenancy.tenants FROM torres_laudo_verifier;
REVOKE SELECT (tenant_id, id, inspection_date, deleted_at) ON vistoria.inspections FROM torres_laudo_verifier;
REVOKE SELECT (tenant_id, inspection_id, laudo_number, verification_code, object_key, size_bytes, sha256, issued_at) ON vistoria.inspection_laudos FROM torres_laudo_verifier;
REVOKE USAGE ON SCHEMA tenancy, vistoria FROM torres_laudo_verifier;
