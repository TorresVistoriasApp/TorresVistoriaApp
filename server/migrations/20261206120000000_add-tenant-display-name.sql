-- Up Migration
--
-- P1.4.2.1 — nome de exibição da empresa (decisão C7) e correção do comentário
-- de iam.sessions.family_id (decisão C8). Ver docs/backend-auth-decisions.md.
--
-- Aditiva: uma coluna opcional, uma verificação e comentários. Não apaga nem
-- recria tabelas; não altera ids, vínculos, sessões, status nem dados.
--
-- tenancy.tenants.display_name:
-- - `text` NULÁVEL e sem DEFAULT. Empresas já existentes ficam com NULL: nenhum
--   nome fictício é inventado. O nome chega pela aplicação (provisionamento) ou
--   pela importação do Supabase (`public.companies.trade_name`).
-- - Quando preenchido: sem espaços nas pontas, sem caracteres de controle
--   (quebra de linha, tabulação...) e de 1 a 200 caracteres. O limite de 200 é
--   o mesmo já validado pelo frontend legado para o nome fantasia.
-- - ADD COLUMN nulável sem DEFAULT só altera o catálogo (sem reescrever a
--   tabela); a verificação valida as linhas existentes, todas NULL.
-- - É identidade de exibição, não dado cadastral: o comentário do esquema
--   `tenancy` é atualizado para refletir isso. CNPJ, razão social, endereço e
--   contatos continuam fora deste esquema.
--
-- iam.sessions.family_id (C8): o comentário original dizia que reutilizar um
-- token rotacionado revoga a família inteira. Desde a P1.3.3B.2 isso não é
-- verdade (a requisição só é recusada). A migration histórica não é editada:
-- o comentário é corrigido aqui.

ALTER TABLE tenancy.tenants
  ADD COLUMN display_name text,
  ADD CONSTRAINT tenants_display_name_check CHECK (
    display_name IS NULL
    OR (
      display_name = btrim(display_name)
      AND char_length(display_name) BETWEEN 1 AND 200
      AND display_name !~ '[[:cntrl:]]'
    )
  );

COMMENT ON COLUMN tenancy.tenants.display_name IS
  'Nome de exibição da empresa (seleção de empresa, telas). NULL = ainda não informado (empresas anteriores à coluna). Sem espaços nas pontas, sem caracteres de controle, 1 a 200 caracteres.';

COMMENT ON SCHEMA tenancy IS
  'Empresas (tenants) do backend independente (P1.3.4). Identidade, status e nome de exibição; dados cadastrais (CNPJ, razão social, endereço, contatos) ficam fora deste esquema.';

COMMENT ON COLUMN iam.sessions.family_id IS
  'Família de rotação: a sessão sucessora (rotação ou troca de empresa) herda o family_id; um novo login cria família nova. Apresentar um token já substituído NÃO revoga a família: a requisição só é recusada (P1.3.3B.2). Revogar a família é ação manual/administrativa (motivo token_reuse).';

-- Down Migration
--
-- Desfaz somente o que foi acrescentado acima.
--
-- 1. Trava tenancy.tenants ANTES de verificar: nenhum nome pode ser gravado
--    entre a verificação e a remoção da coluna (LOCK TABLE exige transação; o
--    runner executa cada migration numa transação).
-- 2. Havendo empresa com display_name preenchido, o rollback é interrompido
--    ANTES de alterar qualquer estrutura: remover a coluna apagaria esses nomes,
--    e apagar dados é uma decisão manual que esta migration não toma.
-- 3. Sem nomes: restaura os comentários originais (exatamente como as
--    migrations anteriores os deixaram) e remove a verificação e a coluna.

LOCK TABLE tenancy.tenants IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM tenancy.tenants WHERE display_name IS NOT NULL) THEN
    RAISE EXCEPTION 'Rollback de add-tenant-display-name interrompido: existem empresas com display_name preenchido em tenancy.tenants. Decisão manual necessária sobre esses registros; nenhuma estrutura nem dado foi alterado.';
  END IF;
END
$$;

COMMENT ON COLUMN iam.sessions.family_id IS
  'Família de rotação: sessões sucessoras herdam o family_id. Reutilizar um token rotacionado revoga a família inteira.';

COMMENT ON SCHEMA tenancy IS
  'Empresas (tenants) do backend independente (P1.3.4). Só identidade e status; dados cadastrais ficam fora deste esquema.';

ALTER TABLE tenancy.tenants
  DROP CONSTRAINT tenants_display_name_check,
  DROP COLUMN display_name;
