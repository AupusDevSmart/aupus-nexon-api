-- URP6000: a memória de oscilografia (35000..47287) vem com os bytes de cada registrador trocados
-- (conferido na 1ª gravação baixada da GYN, 14/12: carimbo 7c82 046b a201 → 0x01a2_6b04_827c ms;
-- tensões somam ≈ 0 e fasores 0/−119/+121° só com a troca). O decodificador desinverte quando
-- oscilografia.bytes_invertidos = true. O carimbo BRUTO continua sendo a identidade da gravação.
BEGIN;
UPDATE iot_device_modelos
SET mapeamento = jsonb_set(mapeamento, '{oscilografia,bytes_invertidos}', 'true'::jsonb), updated_at = now()
WHERE fabricante = 'Pextron' AND modelo = 'URP6000' AND mapeamento ? 'oscilografia';

-- ts_inicio das linhas já gravadas: recalcula com a troca (hora do relé, sem fuso).
UPDATE rele_oscilografias o
SET ts_inicio = to_timestamp((
      (((o.carimbo >> 32) & 255) << 40) | ((((o.carimbo >> 32) >> 8) & 255) << 32) |
      (((o.carimbo >> 16) & 255) << 24) | ((((o.carimbo >> 16) >> 8) & 255) << 16) |
      ((o.carimbo & 255) << 8) | ((o.carimbo >> 8) & 255)
    ) / 1000.0) AT TIME ZONE 'UTC',
    updated_at = now()
WHERE o.catalog_id = 'pextron-urp6000';
COMMIT;
