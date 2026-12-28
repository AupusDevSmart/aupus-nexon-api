-- UFV Marina II: no projeto IoT os 4 inversores apontavam para o INV-01 (dados dos 4 caíam no INV-01).
-- Liga cada um ao seu equipamento pelo endereço Modbus (1→INV-01 … 4→INV-04) e grava o tópico no
-- formato do firmware: MARINA/GO/UFV2/Inversor_<end>/data (TON = MARINA/GO/UFV2, ver 2026-12-28b).
BEGIN;
CREATE TEMP TABLE m (addr text PRIMARY KEY, eq text NOT NULL) ON COMMIT DROP;
INSERT INTO m VALUES ('1','cmy7i8k330it8jqyc10di8w68'), ('2','cmy7i8nkb0iu2jqycz86gqj8h'), ('3','cmy7i8ugs0iuejqycqcv7d5dq'), ('4','cmy7i99pe0iv8jqyclvkdst97');

UPDATE iot_projetos SET diagrama = (
    SELECT jsonb_set(diagrama::jsonb, '{components}', jsonb_agg(
      CASE WHEN c->>'type' = 'inversor'
        THEN jsonb_set(c, '{props,equipamento_id}', to_jsonb((SELECT eq FROM m WHERE addr = c->'props'->>'modbus_address')))
        ELSE c END ORDER BY ord))
    FROM jsonb_array_elements(diagrama::jsonb->'components') WITH ORDINALITY AS x(c, ord)),
  updated_at = now()
WHERE trim(id) = '104ab7bbd85532d112a501317f';

UPDATE iot_componentes c SET
  equipamento_id = (SELECT eq FROM m WHERE addr = c.props->>'modbus_address'),
  props = jsonb_set(c.props, '{equipamento_id}', to_jsonb((SELECT eq FROM m WHERE addr = c.props->>'modbus_address'))),
  updated_at = now()
WHERE c.projeto_id = '104ab7bbd85532d112a501317f' AND c.tipo = 'inversor';

UPDATE equipamentos e SET topico_mqtt = 'MARINA/GO/UFV2/Inversor_' || m.addr || '/data', mqtt_habilitado = true, updated_at = now()
FROM m WHERE trim(e.id) = m.eq;

SELECT c.props->>'modbus_address', e.nome, e.topico_mqtt
FROM iot_componentes c JOIN equipamentos e ON e.id = c.equipamento_id
WHERE c.projeto_id = '104ab7bbd85532d112a501317f' AND c.tipo = 'inversor' ORDER BY 1;
SELECT x->'props'->>'modbus_address', x->'props'->>'equipamento_id' FROM iot_projetos p, jsonb_array_elements(p.diagrama::jsonb->'components') x
WHERE trim(p.id) = '104ab7bbd85532d112a501317f' AND x->>'type' = 'inversor' ORDER BY 1;
COMMIT;
