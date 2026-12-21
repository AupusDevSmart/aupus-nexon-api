-- NEXON-248 — grupo Alarmes no cadastro do equipamento.
--
-- equipamento_pontos.tipo passa a aceitar 'alarme'. Colunas novas, só para esse tipo:
--   codigo: identificador estável do ponto (catalogo-pontos.ts), usado em logs_mqtt e nas notificações;
--   evento: falha | alerta | falta_energia ("sem comunicação" é automático, não se cadastra).
--
-- Migração dos equipamentos existentes: NENHUMA linha é criada. O modal mostra os pontos padrão do
-- tipo desmarcados até a Aupus marcar, então nada passa a notificar sozinho.
--
-- Aplicar ANTES do deploy da API. Idempotente. Rollback (com a API antiga no ar):
--   DELETE FROM equipamento_pontos WHERE tipo = 'alarme';
--   ALTER TABLE equipamento_pontos DROP CONSTRAINT IF EXISTS equipamento_pontos_alarme_chk;
--   ALTER TABLE equipamento_pontos DROP COLUMN IF EXISTS codigo, DROP COLUMN IF EXISTS evento;

BEGIN;

ALTER TABLE equipamento_pontos ADD COLUMN IF NOT EXISTS codigo varchar(60);
ALTER TABLE equipamento_pontos ADD COLUMN IF NOT EXISTS evento varchar(20);

ALTER TABLE equipamento_pontos DROP CONSTRAINT IF EXISTS equipamento_pontos_alarme_chk;
ALTER TABLE equipamento_pontos ADD CONSTRAINT equipamento_pontos_alarme_chk
  CHECK (tipo <> 'alarme' OR (codigo IS NOT NULL AND evento IS NOT NULL AND evento IN ('falha', 'alerta', 'falta_energia')));

CREATE INDEX IF NOT EXISTS logs_mqtt_ponto_alarme_aberto_idx ON logs_mqtt (equipamento_id)
  WHERE tipo = 'alerta' AND resolvido_em IS NULL AND (dados_snapshot->>'kind') = 'ponto_alarme';

COMMIT;
