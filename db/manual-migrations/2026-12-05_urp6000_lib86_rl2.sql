-- GYN COMERCIO (05/12): status do bloqueio 86 vem do RL2 do URP6000 (fiação do projeto).
-- RL2 ATUADO (energizado) = 86 LIBERADO; RL2 desenergizado = 86 BLOQUEADO (fecha travado).
-- Registro 0779 (bloco 3 do ai_blocks): D8=RL1, D9=RL2, D10=RL3 (manual cap 20).
BEGIN;
UPDATE iot_device_modelos
SET mapeamento = jsonb_set(mapeamento, '{ai_map}', (mapeamento->'ai_map') || jsonb_build_object(
      'lib_86', jsonb_build_object('block', 3, 'offset', 0, 'dataType', 'BIT', 'bit', 9, 'mode', 'last'))),
    updated_at = now()
WHERE mapeamento->>'catalog_id' = 'pextron-urp6000'
  AND (mapeamento->'ai_blocks'->3->>'start')::int = 779;
SELECT mapeamento->'ai_map'->'lib_86' AS lib_86, mapeamento->'ai_map'->'sel_local' AS sel_local
FROM iot_device_modelos WHERE mapeamento->>'catalog_id' = 'pextron-urp6000';
COMMIT;
