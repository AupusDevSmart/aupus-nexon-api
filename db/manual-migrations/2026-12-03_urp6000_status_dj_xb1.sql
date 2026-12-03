-- URP6000 (Pextron): estado do disjuntor pela entrada XB1 (52a), lida no reg 0779 (E/S físicas,
-- D0..D4 = XB1..XB5, cap. 20 Tab. 20.29). GYN COMERCIO (03/12/2026): XB1 = STATUS DJ do VD4.
-- dj_fechado = XB1; dj_aberto = complemento (o NexON pinta o DJ com os dois: aberto=1/fechado=0).
-- Precisa do gerador com dataType 'BIT' (03/12/2026). Único projeto com URP6000 hoje: GYN.
-- Se o contato no XB1 for 52b (NF), trocar os "invert" entre os dois campos.
BEGIN;
UPDATE iot_device_modelos
SET mapeamento = jsonb_set(
      jsonb_set(mapeamento, '{ai_blocks}',
        (mapeamento->'ai_blocks') || '[{"func": 3, "start": 779, "count": 1, "label": "E/S físicas (XB1..XB5, RL1..RL5)"}]'::jsonb),
      '{ai_map}',
      (mapeamento->'ai_map') || jsonb_build_object(
        'dj_fechado', jsonb_build_object('block', jsonb_array_length(mapeamento->'ai_blocks'), 'offset', 0, 'dataType', 'BIT', 'bit', 0, 'mode', 'last'),
        'dj_aberto',  jsonb_build_object('block', jsonb_array_length(mapeamento->'ai_blocks'), 'offset', 0, 'dataType', 'BIT', 'bit', 0, 'invert', true, 'mode', 'last'))),
    updated_at = now()
WHERE mapeamento->>'catalog_id' = 'pextron-urp6000'
  AND NOT (mapeamento->'ai_map' ? 'dj_fechado');
SELECT modelo, jsonb_array_length(mapeamento->'ai_blocks') AS blocos, mapeamento->'ai_map'->'dj_fechado' AS fechado, mapeamento->'ai_map'->'dj_aberto' AS aberto
FROM iot_device_modelos WHERE mapeamento->>'catalog_id' = 'pextron-urp6000';
COMMIT;
