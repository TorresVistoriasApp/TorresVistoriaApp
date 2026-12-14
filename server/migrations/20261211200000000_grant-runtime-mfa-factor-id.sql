-- Up Migration
--
-- P1.5.2.3 — o papel de execução passa a informar o `id` ao criar um fator TOTP. Ver docs/backend-mfa.md.
--
-- Motivo: o segredo TOTP é cifrado com AAD = conta + FATOR + versão da chave (P1.5.2.1). A API precisa do
-- id do fator ANTES de cifrar o segredo e não pode regravá-lo depois do INSERT (não tem UPDATE nas colunas
-- do segredo; o gatilho só aceita recifragem administrativa). A API gera o UUID (v4, crypto.randomUUID).
--
-- Só a coluna `id` entra no INSERT por coluna já concedido em create-iam-mfa. Nada mais muda: o gatilho
-- continua exigindo fator nascido pendente, sem confirmação, uso ou desativação, e a API continua sem
-- UPDATE em id, conta, segredo e prazos. Decisão aprovada na P1.5.2.3.
--
-- Pré-requisito: o grupo torres_runtime existe (P1.5.1). Sem ele a migration falha sem alterar nada.

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'torres_runtime') THEN
    RAISE EXCEPTION 'P1.5.2.3: o papel torres_runtime não existe (provisionamento da P1.5.1). Nada foi alterado.'
      USING ERRCODE = 'undefined_object';
  END IF;
END
$$;

GRANT INSERT (id) ON iam.mfa_totp_factors TO torres_runtime;

-- Down Migration
--
-- Revoga só o que o Up concedeu (INSERT da coluna `id`). Dados e demais privilégios ficam como estão. Com o
-- Down aplicado, a API desta etapa não consegue mais iniciar cadastros (falha fechada, SQLSTATE 42501).

REVOKE INSERT (id) ON iam.mfa_totp_factors FROM torres_runtime;
