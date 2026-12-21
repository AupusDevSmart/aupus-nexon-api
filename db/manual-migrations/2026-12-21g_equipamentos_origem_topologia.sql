-- NEXON-245: equipamentos.origem passa a valer. Equipamento da Topologia (TON, Power Meter,
-- relé, encoder, A966...) só aparece na Topologia; o do unifilar só nas listagens e no
-- unifilar; 'ambos' (inversor, pivô, carregador, bomba, medidor da concessionária) nos dois.
--
-- A coluna existe desde 2026-09-08_origem-equipamentos.sql, mas nada a mantinha: tudo o que
-- a Topologia criou depois nasceu 'unifilar'. Agora o banco deriva do TIPO
-- (tipos_equipamentos.disp_unifilar / disp_iot) ao inserir e ao trocar o tipo; o cadastro
-- pode sobrescrever mandando `origem`. Sem tipo, fica o que veio (padrão 'unifilar').
-- Idempotente.

ALTER TABLE equipamentos ADD COLUMN IF NOT EXISTS origem varchar(12) NOT NULL DEFAULT 'unifilar';

CREATE OR REPLACE FUNCTION equipamentos_origem_do_tipo(p_tipo char(26))
RETURNS varchar AS $$
  SELECT CASE
           WHEN COALESCE(t.disp_iot, false) AND COALESCE(t.disp_unifilar, false) THEN 'ambos'
           WHEN COALESCE(t.disp_iot, false) THEN 'iot'
           ELSE 'unifilar'
         END
    FROM tipos_equipamentos t
   WHERE TRIM(t.id) = TRIM(p_tipo)
$$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION trg_equipamentos_origem() RETURNS trigger AS $$
BEGIN
  IF NEW.tipo_equipamento_id IS NULL THEN
    RETURN NEW;
  END IF;
  -- INSERT: deriva quando ninguém escolheu (veio o padrão 'unifilar').
  -- UPDATE: deriva só quando o tipo mudou e a origem não foi mudada junto.
  IF (TG_OP = 'INSERT' AND NEW.origem = 'unifilar')
     OR (TG_OP = 'UPDATE'
         AND NEW.tipo_equipamento_id IS DISTINCT FROM OLD.tipo_equipamento_id
         AND NEW.origem IS NOT DISTINCT FROM OLD.origem) THEN
    NEW.origem := COALESCE(equipamentos_origem_do_tipo(NEW.tipo_equipamento_id), NEW.origem);
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_equipamentos_origem ON equipamentos;
CREATE TRIGGER trg_equipamentos_origem
  BEFORE INSERT OR UPDATE OF tipo_equipamento_id, origem ON equipamentos
  FOR EACH ROW EXECUTE FUNCTION trg_equipamentos_origem();

\echo '--- antes ---'
SELECT origem, count(*) FILTER (WHERE deleted_at IS NULL) AS ativos FROM equipamentos GROUP BY 1 ORDER BY 1;

-- Reclassifica todos os que têm tipo (inclusive apagados, para quem restaurar).
UPDATE equipamentos e
   SET origem = equipamentos_origem_do_tipo(e.tipo_equipamento_id)
 WHERE e.tipo_equipamento_id IS NOT NULL
   AND equipamentos_origem_do_tipo(e.tipo_equipamento_id) IS NOT NULL
   AND e.origem IS DISTINCT FROM equipamentos_origem_do_tipo(e.tipo_equipamento_id);

\echo '--- depois ---'
SELECT origem, count(*) FILTER (WHERE deleted_at IS NULL) AS ativos FROM equipamentos GROUP BY 1 ORDER BY 1;
\echo '--- por tipo x origem (ativos) ---'
SELECT COALESCE(t.codigo, '(sem tipo: ' || COALESCE(e.tipo_equipamento, '-') || ')') tipo, e.origem, count(*)
  FROM equipamentos e LEFT JOIN tipos_equipamentos t ON TRIM(t.id) = TRIM(e.tipo_equipamento_id)
 WHERE e.deleted_at IS NULL GROUP BY 1, 2 ORDER BY 1, 2;
