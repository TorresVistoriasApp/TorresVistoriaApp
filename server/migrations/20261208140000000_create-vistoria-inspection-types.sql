-- Up Migration
--
-- P1.4.4.2 — primeiro esquema de NEGÓCIO (`vistoria`) e catálogo de tipos de
-- vistoria por empresa. Ver docs/backend-business-data.md.
--
-- Escopo: o tipo de vistoria pertence a UMA empresa. É como no modelo legado
-- (`public.inspection_types.company_id NOT NULL`), em que o catálogo GLOBAL da
-- plataforma é outro conceito (`public.platform_services`, "distintos e
-- complementares"). Não há tipos globais nesta tabela.
--
-- Colunas: só as usadas pelo produto (nome, preço, ativo, ordem). `price` é o
-- valor cobrado pela empresa (o legado o usa na seleção do tipo e no
-- financeiro). Sem `deleted_at`: inativar é `is_active = false`.
--
-- Isolamento em duas barreiras:
-- 1. Aplicação: toda consulta filtra `tenant_id` pelo TenantScope da sessão.
-- 2. PostgreSQL (RLS, ENABLE + FORCE): só linhas da empresa definida em
--    `app.tenant_id`, que a aplicação define com
--    `set_config('app.tenant_id', $1, true)` DENTRO da transação (vale só até
--    o COMMIT/ROLLBACK; não vaza para a próxima requisição da mesma conexão).
--    Sem contexto, nenhuma linha é visível nem gravável.
--    LIMITE: superusuários e papéis com BYPASSRLS ignoram RLS, mesmo com FORCE.
--    A proteção do banco só vale com um papel de aplicação sem esses atributos
--    (pendência P1.3.7.x, "papel de banco da API").

CREATE SCHEMA vistoria;

COMMENT ON SCHEMA vistoria IS
  'Dados de negócio do Torres Vistoria (P1.4.4). Toda tabela de empresa tem tenant_id, filtro explícito na aplicação e RLS por app.tenant_id.';

-- Atualiza updated_at. Função própria do esquema (não reutiliza objetos de outros esquemas).
CREATE FUNCTION vistoria.set_updated_at() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;

-- Empresa do contexto da transação (`app.tenant_id`), ou NULL sem contexto.
-- `missing_ok`: sem o parâmetro, NULL. Depois que uma transação local termina,
-- o PostgreSQL devolve '' na mesma conexão: NULLIF trata isso como "sem contexto".
CREATE FUNCTION vistoria.current_tenant_id() RETURNS uuid
  LANGUAGE sql
  STABLE
  SET search_path = pg_catalog, pg_temp
AS $$
  SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid
$$;

COMMENT ON FUNCTION vistoria.current_tenant_id() IS
  'Empresa do contexto da transação (set_config(''app.tenant_id'', ..., true)). NULL sem contexto: as políticas RLS não liberam nenhuma linha.';

CREATE TABLE vistoria.inspection_types (
  id         uuid          PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id  uuid          NOT NULL,
  name       text          NOT NULL,
  price      numeric(12,2) NOT NULL,
  is_active  boolean       NOT NULL DEFAULT true,
  sort_order integer       NOT NULL DEFAULT 0,
  created_at timestamptz   NOT NULL DEFAULT now(),
  updated_at timestamptz   NOT NULL DEFAULT now(),
  CONSTRAINT inspection_types_tenant_id_fkey
    FOREIGN KEY (tenant_id) REFERENCES tenancy.tenants (id) ON DELETE RESTRICT,
  -- Mesmo limite do formulário legado (120); sem espaços nas pontas nem caracteres de controle.
  CONSTRAINT inspection_types_name_check CHECK (
    name = btrim(name)
    AND char_length(name) BETWEEN 1 AND 120
    AND name !~ '[[:cntrl:]]'
  ),
  CONSTRAINT inspection_types_price_check CHECK (price >= 0),
  CONSTRAINT inspection_types_sort_order_check CHECK (sort_order BETWEEN 0 AND 100000)
);

COMMENT ON TABLE vistoria.inspection_types IS
  'Tipos de vistoria de UMA empresa (nome, preço, ordem). Sem tipos globais: o catálogo global da plataforma é outro conceito. RLS por app.tenant_id (ENABLE + FORCE).';
COMMENT ON COLUMN vistoria.inspection_types.price IS
  'Valor cobrado pela empresa por este tipo de vistoria (BRL, 2 casas).';

-- Nome único por empresa, sem diferenciar maiúsculas.
CREATE UNIQUE INDEX inspection_types_tenant_name_key ON vistoria.inspection_types (tenant_id, lower(name));
-- Listagem do catálogo: tipos ativos da empresa, na ordem de exibição.
CREATE INDEX inspection_types_tenant_active_order_idx
  ON vistoria.inspection_types (tenant_id, sort_order, name)
  WHERE is_active;

CREATE TRIGGER inspection_types_set_updated_at
  BEFORE UPDATE ON vistoria.inspection_types
  FOR EACH ROW EXECUTE FUNCTION vistoria.set_updated_at();

ALTER TABLE vistoria.inspection_types ENABLE ROW LEVEL SECURITY;
-- FORCE: o dono da tabela (o papel das migrations e da API hoje) também obedece.
ALTER TABLE vistoria.inspection_types FORCE ROW LEVEL SECURITY;

-- Leitura e escrita só na empresa do contexto; WITH CHECK impede gravar para outra.
-- `(SELECT ...)`: a função é avaliada uma vez por consulta, não por linha.
CREATE POLICY inspection_types_tenant_isolation ON vistoria.inspection_types
  FOR ALL
  USING (tenant_id = (SELECT vistoria.current_tenant_id()))
  WITH CHECK (tenant_id = (SELECT vistoria.current_tenant_id()));

-- Down Migration
--
-- Recusa se houver tipos cadastrados (não apaga dados de empresa em silêncio).
-- NO FORCE primeiro: sem isso, o dono não veria as linhas (sem contexto de
-- empresa) e a verificação passaria com a tabela cheia.

ALTER TABLE vistoria.inspection_types NO FORCE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM vistoria.inspection_types) THEN
    RAISE EXCEPTION 'Rollback de create-vistoria-inspection-types interrompido: existem tipos de vistoria em vistoria.inspection_types. Decisão manual necessária sobre esses registros; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

DROP POLICY inspection_types_tenant_isolation ON vistoria.inspection_types;
DROP TABLE vistoria.inspection_types;
DROP FUNCTION vistoria.current_tenant_id();
DROP FUNCTION vistoria.set_updated_at();
DROP SCHEMA vistoria;
