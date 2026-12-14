-- URP6000: o relé informa qtd = 80 na memória de oscilografia (manual: "80 oscilografias de 48 ciclos",
-- embora o reg 0796 diga 0..15). A lista passa a varrer as 80 posições; posição que o relé recusar
-- volta como não lida (ok = 0), sem efeito colateral. Vale após regravar a TON.
-- Também tira da fila a entrada que já saiu da memória (idx 0 reaproveitado na GYN, 14/12).
BEGIN;
UPDATE iot_device_modelos
SET mapeamento = jsonb_set(mapeamento, '{oscilografia,max_idx}', '80'::jsonb), updated_at = now()
WHERE fabricante = 'Pextron' AND modelo = 'URP6000' AND mapeamento ? 'oscilografia';

UPDATE rele_oscilografias
SET status = 'erro', erro = 'Não está mais na memória do relé (posição reaproveitada por gravação nova)', updated_at = now()
WHERE catalog_id = 'pextron-urp6000' AND status = 'pendente' AND carimbo = 178125252788855;  -- palavras 0277 046b a201
COMMIT;
