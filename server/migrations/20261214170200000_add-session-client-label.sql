-- Up Migration
--
-- P1.5.2.5.2 (migration C) — rótulo genérico do dispositivo da sessão, para a listagem das sessões da
-- própria conta. Ver docs/backend-mfa.md, "Gerenciamento de sessões".
--
-- client_label: texto CURTO e genérico derivado no servidor (ex.: "Chrome · Windows", "Safari · iOS").
-- - Nunca o User-Agent completo; nunca IP. Só informativo: NÃO é fator de autenticação nem de decisão.
-- - Opcional (NULL = sem identificação); sessões antigas continuam válidas com NULL.
-- - 1 a 64 caracteres, sem caracteres de controle.
-- - Gravado só na criação da sessão (INSERT, já concedido na tabela ao papel de execução); sem UPDATE para o
--   papel de execução. A rotação e a troca de empresa (sessão nova) devem copiar o rótulo da anterior,
--   como já copiam user_agent_hash e ip_hash (implementação na P1.5.2.5.4).

ALTER TABLE iam.sessions
  ADD COLUMN client_label text,
  ADD CONSTRAINT sessions_client_label_check
    CHECK (client_label IS NULL OR (char_length(client_label) BETWEEN 1 AND 64 AND client_label !~ '[[:cntrl:]]'));

COMMENT ON COLUMN iam.sessions.client_label IS
  'Rótulo genérico do dispositivo (ex.: "Chrome · Windows"), derivado no servidor. Nunca o User-Agent completo nem IP; só informativo.';

-- Down Migration
--
-- Recusa se alguma sessão já tem rótulo (desfazer apagaria a informação; decisão manual). Sem isso: remove
-- a restrição e a coluna.

LOCK TABLE iam.sessions IN ACCESS EXCLUSIVE MODE;

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM iam.sessions WHERE client_label IS NOT NULL) THEN
    RAISE EXCEPTION 'Rollback de add-session-client-label interrompido: existem sessões com client_label. Decisão manual necessária; nada foi alterado.';
  END IF;
END
$$;

ALTER TABLE iam.sessions
  DROP CONSTRAINT sessions_client_label_check,
  DROP COLUMN client_label;
