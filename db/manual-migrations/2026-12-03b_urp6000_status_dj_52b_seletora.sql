-- Corrige 2026-12-03_urp6000_status_dj_xb1.sql: no CPM da GYN (Gimi OP 09027, folha 18) o STATUS
-- DISJUNTOR (ST52.2 -> XB1) vem do BGB1 15-16, contato NF (52b): XB1 = 1 com o DJ ABERTO
-- (é também a convenção do E 52 do Pextron). + seletora L-0-R: XB2 = REMOTO, XB3 = LOCAL (E LOCAL);
-- as duas em 0 = posição DESLIGADO.
BEGIN;
UPDATE iot_device_modelos
SET mapeamento = jsonb_set(mapeamento, '{ai_map}', (mapeamento->'ai_map') || jsonb_build_object(
      'dj_aberto',   jsonb_build_object('block', 3, 'offset', 0, 'dataType', 'BIT', 'bit', 0, 'mode', 'last'),
      'dj_fechado',  jsonb_build_object('block', 3, 'offset', 0, 'dataType', 'BIT', 'bit', 0, 'invert', true, 'mode', 'last'),
      'sel_remoto',  jsonb_build_object('block', 3, 'offset', 0, 'dataType', 'BIT', 'bit', 1, 'mode', 'last'),
      'sel_local',   jsonb_build_object('block', 3, 'offset', 0, 'dataType', 'BIT', 'bit', 2, 'mode', 'last'))),
    updated_at = now()
WHERE mapeamento->>'catalog_id' = 'pextron-urp6000'
  AND (mapeamento->'ai_blocks'->3->>'start')::int = 779;
SELECT mapeamento->'ai_map'->'dj_aberto' a, mapeamento->'ai_map'->'dj_fechado' f, mapeamento->'ai_map'->'sel_local' l
FROM iot_device_modelos WHERE mapeamento->>'catalog_id' = 'pextron-urp6000';
COMMIT;
