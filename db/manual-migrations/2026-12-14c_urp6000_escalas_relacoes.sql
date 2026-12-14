-- URP6000 (Pextron): correções do mapa analógico, conferidas no manual cap. 20 e nos dados
-- reais da GYN COMERCIO (14/12, usina injetando com o DJ fechado).
--
-- 1) Potência ativa (0717..0722): o divisor é 1/256 para relé In = 5 A (1/1280 só no In = 1 A).
--    Com 1280, P saía 5× menor: P·5 = 85,5 W bate com 3 × 127,5 V × 0,225 A (FP ≈ 0,99).
-- 2) cos φ (0713..0715): complemento de 2 com divisor 1/256 ((lido − 65536)/256 quando > 32767),
--    não sinal-magnitude. O tipo COSFI dava −127,01 para cos = −0,99. Passa a ser S16.
-- 3) Relações do relé (0060 RTC FN, 0062 RTP): o manual manda o MESTRE multiplicar as leituras
--    por RTC/RTP. Passa a ler o bloco 0060..0062 → `rtc_fn`/`rtp`, e o servidor aplica na chegada.
-- 4) Acumuladores de energia 0818..0821 (kWh ind/cap, kvarh ind/cap), crus, que já vêm no
--    bloco 0812..0821. Servem para inferir o sinal do reativo (0816 não tem sinal).
--
-- Só vale para a TON depois de regravar o firmware (as escalas vão compiladas).

BEGIN;

UPDATE iot_device_modelos
SET mapeamento = jsonb_set(
      jsonb_set(
        jsonb_set(mapeamento, '{scales,power}', '256'::jsonb),
        '{ai_map}',
        (mapeamento->'ai_map')
          || jsonb_build_object(
               'cosfi_a', jsonb_build_object('block', 0, 'scale', 'cosfi', 'offset', 13, 'dataType', 'S16'),
               'cosfi_b', jsonb_build_object('block', 0, 'scale', 'cosfi', 'offset', 14, 'dataType', 'S16'),
               'cosfi_c', jsonb_build_object('block', 0, 'scale', 'cosfi', 'offset', 15, 'dataType', 'S16'),
               'acc_kwh_ind',   jsonb_build_object('block', 1, 'scale', 1, 'offset', 6, 'dataType', 'U16'),
               'acc_kwh_cap',   jsonb_build_object('block', 1, 'scale', 1, 'offset', 7, 'dataType', 'U16'),
               'acc_kvarh_ind', jsonb_build_object('block', 1, 'scale', 1, 'offset', 8, 'dataType', 'U16'),
               'acc_kvarh_cap', jsonb_build_object('block', 1, 'scale', 1, 'offset', 9, 'dataType', 'U16'),
               'rtc_fn', jsonb_build_object('block', 4, 'scale', 1, 'offset', 0, 'dataType', 'U16'),
               'rtp',    jsonb_build_object('block', 4, 'scale', 1, 'offset', 2, 'dataType', 'U16')
             )
      ),
      '{ai_blocks}',
      (mapeamento->'ai_blocks')
        || jsonb_build_array(jsonb_build_object('func', 3, 'count', 3, 'label', 'Relações RTC/RTP', 'start', 60))
    ),
    updated_at = now()
WHERE fabricante = 'Pextron' AND modelo = 'URP6000'
  AND jsonb_array_length(mapeamento->'ai_blocks') = 4;   -- idempotente: só aplica uma vez

COMMIT;
