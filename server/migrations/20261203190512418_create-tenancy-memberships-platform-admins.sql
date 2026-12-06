-- Up Migration
--
-- P1.3.4B — empresas (tenancy.tenants), vínculos conta↔empresa
-- (iam.memberships) e administradores da plataforma (iam.platform_admins).
--
-- Só persistência: nenhum registro é inserido (nem empresa, nem vínculo, nem
-- administrador inicial). Não há troca de empresa, carregamento de principal,
-- autorização de rotas nem RLS nesta etapa.
--
-- Convenções (as mesmas de create-iam-schema):
-- - UUIDs; `tenancy.tenants.id` NÃO tem default: na migração recebe o
--   `public.companies.id` do Supabase (UUID preservado); empresas novas recebem
--   o UUID gerado pelo backend.
-- - Datas sempre `timestamptz`; nomes de constraint explícitos.
-- - Chaves estrangeiras com ON DELETE RESTRICT: excluir uma conta, uma empresa
--   ou um vínculo referenciado FALHA, em vez de apagar ou anular registros em
--   silêncio. Encerrar acesso é feito por status (`revoked`), não por DELETE.
-- - Status sem default nas três tabelas: quem cria uma empresa ou concede
--   acesso precisa declarar o status explicitamente (falha fechada).
--
-- Interação com iam.sessions (existente):
-- - Antes de criar a FK composta, iam.sessions é travada e verificada: se
--   alguma sessão já tiver active_tenant_id (nenhum código grava esse campo
--   até aqui), a migration é interrompida com mensagem clara e nada é criado.

-- ---------------------------------------------------------------------------
-- tenancy.tenants — identidade mínima da empresa (sem dados cadastrais)
-- ---------------------------------------------------------------------------
CREATE SCHEMA tenancy;

COMMENT ON SCHEMA tenancy IS
  'Empresas (tenants) do backend independente (P1.3.4). Só identidade e status; dados cadastrais ficam fora deste esquema.';

-- Função própria do esquema tenancy (não depende de objetos de outros esquemas).
CREATE FUNCTION tenancy.set_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

CREATE TABLE tenancy.tenants (
  id         uuid        PRIMARY KEY,
  -- Sem default (P1.3.4B.1): criar uma empresa exige declarar o status. Uma
  -- inserção incompleta falha em vez de receber 'trial', que dá acesso.
  status     text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT tenants_status_check CHECK (status IN ('trial', 'active', 'suspended', 'canceled'))
);

COMMENT ON TABLE tenancy.tenants IS
  'Empresa (tenant). id preserva public.companies.id na migração. Quais status dão acesso é decidido pela aplicação, não por esta tabela.';

CREATE TRIGGER tenants_set_updated_at
  BEFORE UPDATE ON tenancy.tenants
  FOR EACH ROW EXECUTE FUNCTION tenancy.set_updated_at();

-- ---------------------------------------------------------------------------
-- iam.memberships — vínculo conta ↔ empresa (N por conta)
-- ---------------------------------------------------------------------------
CREATE TABLE iam.memberships (
  id         uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id uuid        NOT NULL,
  tenant_id  uuid        NOT NULL,
  role       text        NOT NULL,
  status     text        NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT memberships_account_id_fkey
    FOREIGN KEY (account_id) REFERENCES iam.accounts (id) ON DELETE RESTRICT,
  CONSTRAINT memberships_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES tenancy.tenants (id) ON DELETE RESTRICT,
  -- Também é o alvo da FK composta de iam.sessions e cobre a busca por conta.
  CONSTRAINT memberships_account_tenant_key UNIQUE (account_id, tenant_id),
  -- SUPER_ADMIN = administrador DA EMPRESA (nunca da plataforma: ver iam.platform_admins).
  CONSTRAINT memberships_role_check CHECK (role IN ('SUPER_ADMIN', 'INSPECTOR')),
  CONSTRAINT memberships_status_check CHECK (status IN ('active', 'suspended', 'revoked'))
);

COMMENT ON TABLE iam.memberships IS
  'Vínculo de uma conta com uma empresa. Uma conta pode ter vários (um por empresa). Acesso exige status ativo E empresa em status permitido, verificados pela aplicação.';
COMMENT ON COLUMN iam.memberships.role IS
  'Papel na empresa. SUPER_ADMIN é o administrador da empresa, não da plataforma.';

-- Listar os membros de uma empresa (e a verificação RESTRICT ao excluir uma empresa).
CREATE INDEX memberships_tenant_idx ON iam.memberships (tenant_id);

CREATE TRIGGER memberships_set_updated_at
  BEFORE UPDATE ON iam.memberships
  FOR EACH ROW EXECUTE FUNCTION iam.set_updated_at();

-- ---------------------------------------------------------------------------
-- iam.platform_admins — administradores da plataforma (separados de accounts)
-- ---------------------------------------------------------------------------
-- granted_by é NULLABLE de propósito: o primeiro administrador não pode ser
-- concedido por outro que ainda não existe. NULL significa "provisionado fora
-- da aplicação" (bootstrap administrativo ou migração do Supabase), sem autor
-- verificável no banco. Limitações: o banco não verifica se granted_by é, ele
-- próprio, administrador ativo (regra entre linhas, da aplicação); e não há
-- rastro de quem revogou. Nenhum administrador é criado aqui.
CREATE TABLE iam.platform_admins (
  account_id uuid        PRIMARY KEY,
  status     text        NOT NULL,
  granted_at timestamptz NOT NULL DEFAULT now(),
  granted_by uuid,
  revoked_at timestamptz,

  CONSTRAINT platform_admins_account_id_fkey
    FOREIGN KEY (account_id) REFERENCES iam.accounts (id) ON DELETE RESTRICT,
  -- RESTRICT: a autoria da concessão não é apagada nem anulada em silêncio.
  CONSTRAINT platform_admins_granted_by_fkey
    FOREIGN KEY (granted_by) REFERENCES iam.accounts (id) ON DELETE RESTRICT,
  CONSTRAINT platform_admins_status_check CHECK (status IN ('active', 'revoked')),
  -- revoked ⇔ revoked_at preenchido.
  CONSTRAINT platform_admins_revocation_check CHECK ((status = 'revoked') = (revoked_at IS NOT NULL)),
  CONSTRAINT platform_admins_revoked_after_granted_check CHECK (revoked_at IS NULL OR revoked_at >= granted_at),
  -- Sem autoconcessão registrada.
  CONSTRAINT platform_admins_not_self_granted_check CHECK (granted_by IS NULL OR granted_by <> account_id)
);

COMMENT ON TABLE iam.platform_admins IS
  'Administradores da plataforma (operação do SaaS). Sem endpoint de promoção; provisionamento em etapa própria, auditada.';
COMMENT ON COLUMN iam.platform_admins.granted_by IS
  'Conta que concedeu. NULL = provisionado fora da aplicação (bootstrap/migração); o banco não verifica se o concedente era administrador ativo.';

-- ---------------------------------------------------------------------------
-- iam.sessions — empresa ativa precisa ser um vínculo DA MESMA conta
-- ---------------------------------------------------------------------------
-- MATCH SIMPLE (padrão): com active_tenant_id NULL a FK não se aplica, então
-- sessões sem empresa (todos os outros tipos de principal, e TENANT_MEMBER
-- antes da escolha) continuam válidas. O CHECK sessions_tenant_principal_check
-- não muda. A FK NÃO verifica status do vínculo nem da empresa: isso continua
-- sendo responsabilidade da aplicação a cada requisição.
LOCK TABLE iam.sessions IN SHARE ROW EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.sessions WHERE active_tenant_id IS NOT NULL) THEN
    RAISE EXCEPTION 'Migration create-tenancy-memberships-platform-admins interrompida: existem sessões com active_tenant_id preenchido sem vínculo correspondente. Decisão manual necessária sobre essas sessões; nenhuma estrutura foi criada.';
  END IF;
END
$$;

ALTER TABLE iam.sessions
  ADD CONSTRAINT sessions_active_membership_fkey
    FOREIGN KEY (account_id, active_tenant_id)
    REFERENCES iam.memberships (account_id, tenant_id)
    ON DELETE RESTRICT;

-- Verificação RESTRICT ao excluir um vínculo (só sessões com empresa).
CREATE INDEX sessions_account_tenant_idx
  ON iam.sessions (account_id, active_tenant_id) WHERE active_tenant_id IS NOT NULL;

COMMENT ON COLUMN iam.sessions.active_tenant_id IS
  'Empresa ativa. Quando preenchida, precisa ser um vínculo da mesma conta (FK sessions_active_membership_fkey); status do vínculo e da empresa são verificados pela aplicação.';

-- Down Migration
--
-- Remove SOMENTE o que o Up criou, sem CASCADE e sem apagar dados.
--
-- 1. Trava as quatro tabelas ANTES de verificar: nenhum registro pode surgir
--    entre a verificação e os DROPs.
-- 2. Se houver qualquer empresa, vínculo ou administrador, o rollback é
--    interrompido com mensagem clara ANTES de tocar em qualquer estrutura.
--    Apagar esses registros é uma decisão manual sobre os dados, que esta
--    migration não toma. (Sessões com empresa exigem vínculo pela FK, então
--    também bloqueiam por essa via.)
-- 3. Tudo vazio: remove FK, índice e comentário de iam.sessions (as sessões e
--    seus dados ficam intactos), depois tabelas, função e esquema.
-- O runner executa a migration numa única transação: um erro desfaz tudo.

LOCK TABLE iam.sessions, iam.platform_admins, iam.memberships, tenancy.tenants IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM tenancy.tenants)
     OR EXISTS (SELECT 1 FROM iam.memberships)
     OR EXISTS (SELECT 1 FROM iam.platform_admins) THEN
    RAISE EXCEPTION 'Rollback de create-tenancy-memberships-platform-admins interrompido: existem registros em tenancy.tenants, iam.memberships ou iam.platform_admins. Decisão manual necessária sobre esses registros; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

COMMENT ON COLUMN iam.sessions.active_tenant_id IS NULL;

DROP INDEX iam.sessions_account_tenant_idx;

ALTER TABLE iam.sessions DROP CONSTRAINT sessions_active_membership_fkey;

DROP TABLE iam.platform_admins;
DROP TABLE iam.memberships;
DROP TABLE tenancy.tenants;
DROP FUNCTION tenancy.set_updated_at();
DROP SCHEMA tenancy;
