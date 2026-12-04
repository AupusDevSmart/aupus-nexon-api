-- GYN COMERCIO (04/12, em campo): a seletora L-0-R ficou ligada XB2 = LOCAL e XB3 = REMOTO
-- (contrário do 2026-12-03b). Registro 0779: D0=XB1, D1=XB2, D2=XB3. Função E LOCAL no relé = XB2.
BEGIN;
UPDATE iot_device_modelos
SET mapeamento = jsonb_set(mapeamento, '{ai_map}', (mapeamento->'ai_map') || jsonb_build_object(
      'sel_local',   jsonb_build_object('block', 3, 'offset', 0, 'dataType', 'BIT', 'bit', 1, 'mode', 'last'),
      'sel_remoto',  jsonb_build_object('block', 3, 'offset', 0, 'dataType', 'BIT', 'bit', 2, 'mode', 'last'))),
    updated_at = now()
WHERE mapeamento->>'catalog_id' = 'pextron-urp6000'
  AND (mapeamento->'ai_blocks'->3->>'start')::int = 779;
SELECT mapeamento->'ai_map'->'sel_local' l, mapeamento->'ai_map'->'sel_remoto' r
FROM iot_device_modelos WHERE mapeamento->>'catalog_id' = 'pextron-urp6000';
COMMIT;
