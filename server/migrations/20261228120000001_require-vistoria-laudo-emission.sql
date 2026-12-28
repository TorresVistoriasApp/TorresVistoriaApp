-- Up Migration
--
-- Bloco 4A — todo laudo novo exige a emissão registrada. Ver docs/laudo-oficial.md ("Laudo sem emissão").
--
-- A versão anterior da API grava o laudo sem registrar a emissão. Depois de create-vistoria-laudo-emissions, um laudo
-- dela ficaria fora da conciliação, sem ninguém notar. A partir daqui o banco recusa: na versão anterior, só a
-- conclusão da vistoria falha (nada é gravado); o resto continua funcionando.
--
-- Laudos gravados entre as duas migrations recebem a emissão `confirmed`, como na migration anterior. Nada é inventado:
-- o laudo é a prova da emissão, e todos os campos vêm dele. O arquivo NÃO é dado como íntegro (file_status nulo): a
-- conciliação o confere na execução seguinte. Laudo que não possa ser ligado à própria emissão interrompe a migration.

-- SECURITY INVOKER: a leitura da emissão passa pela RLS da empresa do contexto.
CREATE FUNCTION vistoria.inspection_laudos_require_emission() RETURNS trigger
  LANGUAGE plpgsql
  SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM vistoria.inspection_laudo_emissions e
     WHERE e.tenant_id = NEW.tenant_id AND e.id = NEW.id AND e.inspection_id = NEW.inspection_id
       AND e.object_key = NEW.object_key AND e.state = 'pending'
  ) THEN
    RAISE EXCEPTION 'Laudo exige a emissão registrada e pendente.' USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$;

-- Primeiro o gatilho: a trava dele espera as emissões em andamento e impede novas até o fim desta migration. O
-- preenchimento abaixo, consultado depois, enxerga todas.
CREATE TRIGGER inspection_laudos_require_emission
  BEFORE INSERT ON vistoria.inspection_laudos
  FOR EACH ROW EXECUTE FUNCTION vistoria.inspection_laudos_require_emission();

-- NO FORCE só para estas leituras (o dono não veria as linhas sem o contexto da empresa). O gatilho da emissão é
-- religado em seguida: ele só aceita emissão nova como pendente.
ALTER TABLE vistoria.inspection_laudos NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_laudo_emissions NO FORCE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_laudo_emissions DISABLE TRIGGER inspection_laudo_emissions_before_write;

INSERT INTO vistoria.inspection_laudo_emissions (id, tenant_id, inspection_id, object_key, requested_by_account_id, state, created_at, settled_at)
SELECT l.id, l.tenant_id, l.inspection_id, l.object_key, l.issued_by_account_id, 'confirmed', l.issued_at, l.issued_at
  FROM vistoria.inspection_laudos l
 WHERE NOT EXISTS (SELECT 1 FROM vistoria.inspection_laudo_emissions e WHERE e.id = l.id);

DO $$
DECLARE
  unmatched bigint;
BEGIN
  SELECT count(*) INTO unmatched
    FROM vistoria.inspection_laudos l
   WHERE NOT EXISTS (
     SELECT 1 FROM vistoria.inspection_laudo_emissions e
      WHERE e.id = l.id AND e.tenant_id = l.tenant_id AND e.inspection_id = l.inspection_id
        AND e.object_key = l.object_key AND e.state IN ('pending', 'confirmed')
   );
  IF unmatched > 0 THEN
    RAISE EXCEPTION 'require-vistoria-laudo-emission interrompida: % laudo(s) com emissão divergente. Decisão manual necessária; nenhuma estrutura nem dado foi alterado.', unmatched;
  END IF;
END
$$;

ALTER TABLE vistoria.inspection_laudo_emissions ENABLE TRIGGER inspection_laudo_emissions_before_write;
ALTER TABLE vistoria.inspection_laudo_emissions FORCE ROW LEVEL SECURITY;
ALTER TABLE vistoria.inspection_laudos FORCE ROW LEVEL SECURITY;

-- Down Migration
--
-- As emissões preenchidas ficam: são corretas e a migration anterior as aceita.

DROP TRIGGER inspection_laudos_require_emission ON vistoria.inspection_laudos;
DROP FUNCTION vistoria.inspection_laudos_require_emission();
