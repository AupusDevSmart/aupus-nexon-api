-- Tópico MQTT da TON da UFV Marina II = MARINA/GO/UFV2 (28/12/2026, pedido do usuário; ela será regravada).
-- Grava no projeto IoT (diagrama + componente) e no cadastro da TON, como o NexON faz ao salvar o projeto.
-- Inversores da Marina II NÃO mexidos aqui: no IoT os 4 apontam para o INV-01 (pendente de OK).
BEGIN;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM equipamentos WHERE topico_mqtt = 'MARINA/GO/UFV2' AND deleted_at IS NULL AND trim(id) <> 'eef2b76ff57d9d704526902a68') THEN
    RAISE EXCEPTION 'tópico MARINA/GO/UFV2 já usado por outro equipamento';
  END IF;
END $$;
UPDATE iot_projetos SET diagrama = (
    SELECT jsonb_set(diagrama::jsonb, '{components}', jsonb_agg(
      CASE WHEN c->>'type' LIKE 'ton%' THEN jsonb_set(c, '{props,mqtt_topic_base}', '"MARINA/GO/UFV2"') ELSE c END ORDER BY ord))
    FROM jsonb_array_elements(diagrama::jsonb->'components') WITH ORDINALITY AS x(c, ord)),
  updated_at = now()
WHERE trim(id) = '104ab7bbd85532d112a501317f';
UPDATE iot_componentes SET props = jsonb_set(props, '{mqtt_topic_base}', '"MARINA/GO/UFV2"'), updated_at = now()
WHERE projeto_id = '104ab7bbd85532d112a501317f' AND tipo LIKE 'ton%';
UPDATE equipamentos SET topico_mqtt = 'MARINA/GO/UFV2', mqtt_habilitado = true, updated_at = now()
WHERE trim(id) = 'eef2b76ff57d9d704526902a68';
SELECT e.nome, e.topico_mqtt, (SELECT c.props->>'mqtt_topic_base' FROM iot_componentes c WHERE c.projeto_id = '104ab7bbd85532d112a501317f' AND c.tipo LIKE 'ton%')
FROM equipamentos e WHERE trim(e.id) = 'eef2b76ff57d9d704526902a68';
COMMIT;
