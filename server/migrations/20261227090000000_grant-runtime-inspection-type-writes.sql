-- Up Migration
--
-- P1.7.5 — cadastro e edição do catálogo de tipos de vistoria pela API, só para SUPER_ADMIN (a política fica na
-- rota). Ver docs/backend-business-data.md ("Catálogo: cadastro e edição").
--
-- O papel de execução passa a:
-- - INSERIR tipos informando SÓ empresa, nome e preço. `id`, `is_active` (true), `sort_order` (0), `created_at` e
--   `updated_at` ficam com o padrão da tabela;
-- - ALTERAR SÓ nome e preço. Empresa, ativo/inativo, ordem e datas não são alteráveis pela API (`updated_at` muda
--   pelo gatilho inspection_types_set_updated_at, que não depende do privilégio de UPDATE da coluna).
-- Sem DELETE: não há exclusão física. A RLS (ENABLE + FORCE, por app.tenant_id, com WITH CHECK) continua sendo a
-- segunda barreira: a API só grava na empresa do contexto da transação. O vínculo das vistorias
-- (FK (tenant_id, inspection_type_id), ON DELETE RESTRICT) não muda.
--
-- Pré-requisito: o grupo torres_runtime existe (P1.5.1). Sem ele a migration falha sem alterar nada.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'torres_runtime') THEN
    RAISE EXCEPTION 'P1.7.5: o papel torres_runtime não existe (provisionamento da P1.5.1). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
END
$$;

GRANT INSERT (tenant_id, name, price) ON vistoria.inspection_types TO torres_runtime;
GRANT UPDATE (name, price) ON vistoria.inspection_types TO torres_runtime;

-- Down Migration
--
-- Revoga só o que o Up concedeu. Tipos cadastrados ou editados pela API ficam como estão (dados de empresa não são
-- apagados). Com o Down aplicado, cadastro e edição falham fechados (SQLSTATE 42501); a consulta continua.

REVOKE UPDATE (name, price) ON vistoria.inspection_types FROM torres_runtime;
REVOKE INSERT (tenant_id, name, price) ON vistoria.inspection_types FROM torres_runtime;
