-- Up Migration
--
-- P1.5.2.3 — menor privilégio: o papel de execução perde os UPDATEs por coluna que a API não usa mais.
-- Ver docs/backend-mfa.md e docs/backend-database-roles.md.
--
-- - iam.mfa_totp_factors: confirmed_at, last_used_at e disabled_at são carimbados pelo PRÓPRIO gatilho
--   (`NEW.<coluna> := clock_timestamp()`); a API só muda `status` e `last_used_step`. Desativar um fator
--   ativo é da recuperação administrativa (P1.5.2.7); encerrar um pendente muda só `status`.
-- - iam.mfa_recovery_codes: revoked_at deixou de ser gravado pela API (sem desativação pela própria conta);
--   ela só marca o uso (`used_at`).
--
-- Seguro para os gatilhos: o PostgreSQL confere privilégio de coluna sobre as colunas da INSTRUÇÃO (o SET),
-- não sobre valores que um gatilho BEFORE atribui. Continuam concedidos: UPDATE (status, last_used_step) nos
-- fatores e UPDATE (used_at) nos códigos. Os gatilhos continuam recusando alterações indevidas dessas
-- colunas para qualquer papel que ainda as tenha (o dono).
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

REVOKE UPDATE (confirmed_at, last_used_at, disabled_at) ON iam.mfa_totp_factors FROM torres_runtime;
REVOKE UPDATE (revoked_at) ON iam.mfa_recovery_codes FROM torres_runtime;

-- Down Migration
--
-- Devolve exatamente o que o Up revogou (mesmas colunas). Nada mais muda.

GRANT UPDATE (confirmed_at, last_used_at, disabled_at) ON iam.mfa_totp_factors TO torres_runtime;
GRANT UPDATE (revoked_at) ON iam.mfa_recovery_codes TO torres_runtime;
