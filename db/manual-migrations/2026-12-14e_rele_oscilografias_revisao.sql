-- Oscilografias do DJ (NEXON-219) sobre a oscilografia do relé (2026-12-14b_rele_oscilografia.sql).
-- A guarda e o download continuam os de `rele_oscilografias` (status pendente|baixando|completa|erro);
-- aqui entra o que as rotas /oscilografias precisam: DJ, origem, trip, progresso e quem abriu.
-- Revisão (nova/pendente/analisada) sai de status + vista_em + analisada_em; comentário = `analise`.
-- Pode rodar de novo. Doc: docs/OSCILOGRAFIAS.md

BEGIN;

ALTER TABLE rele_oscilografias
  ADD COLUMN IF NOT EXISTS equipamento_id  char(26)    REFERENCES equipamentos(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS log_mqtt_id     char(26),
  ADD COLUMN IF NOT EXISTS origem          varchar(30) NOT NULL DEFAULT 'varredura',
  ADD COLUMN IF NOT EXISTS disparo_em      timestamp,
  ADD COLUMN IF NOT EXISTS protecao_codigo varchar(10),
  ADD COLUMN IF NOT EXISTS protecao_fases  varchar(10),
  ADD COLUMN IF NOT EXISTS progresso       integer     NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS aberta_por      char(26)    REFERENCES usuarios(id) ON DELETE SET NULL;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rele_oscilografias_origem_chk') THEN
    ALTER TABLE rele_oscilografias ADD CONSTRAINT rele_oscilografias_origem_chk
      CHECK (origem IN ('bandeirola', 'abertura_sem_comando', 'manual', 'varredura'));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'rele_oscilografias_progresso_chk') THEN
    ALTER TABLE rele_oscilografias ADD CONSTRAINT rele_oscilografias_progresso_chk
      CHECK (progresso BETWEEN 0 AND 100);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS rele_oscilografias_equipamento_idx ON rele_oscilografias (equipamento_id, disparo_em DESC) WHERE equipamento_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS rele_oscilografias_log_mqtt_idx ON rele_oscilografias (log_mqtt_id) WHERE log_mqtt_id IS NOT NULL;

-- DJ das gravações que já existem: o `disjuntor_equipamento_id` do relé no diagrama.
UPDATE rele_oscilografias o
   SET equipamento_id = TRIM(c.props->>'disjuntor_equipamento_id')
  FROM iot_componentes c
  JOIN equipamentos dj ON dj.id = TRIM(c.props->>'disjuntor_equipamento_id') AND dj.deleted_at IS NULL
 WHERE o.equipamento_id IS NULL
   AND c.tipo = 'rele_protecao'
   AND TRIM(COALESCE(NULLIF(TRIM(c.equipamento_id), ''), c.props->>'equipamento_id')) = TRIM(o.rele_equipamento_id);

COMMENT ON COLUMN rele_oscilografias.equipamento_id IS 'NEXON-219: disjuntor (DJ) do trip; nulo = só o relé (a busca casa pelo relé)';
COMMENT ON COLUMN rele_oscilografias.log_mqtt_id IS 'NEXON-219: alerta protecao_rele em logs_mqtt (sem FK: o log pode ser expurgado)';
COMMENT ON COLUMN rele_oscilografias.origem IS 'NEXON-219: bandeirola | abertura_sem_comando | manual | varredura (busca de 15 min / rota do relé)';
COMMENT ON COLUMN rele_oscilografias.disparo_em IS 'NEXON-219: instante do trip detectado pela API (UTC); nulo = usar ts_inicio (+3 h)';
COMMENT ON COLUMN rele_oscilografias.progresso IS 'NEXON-219: 0–100 durante o download (de 10 em 10 %)';
COMMENT ON COLUMN rele_oscilografias.aberta_por IS 'NEXON-219: quem abriu a análise primeiro (vista_em = quando)';

COMMIT;
