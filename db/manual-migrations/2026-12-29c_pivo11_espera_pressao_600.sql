-- 29/12/2026 — Pivô 11: espera de pressão 360 -> 600 s.
-- 19, 20 e 24/12 a 1ª partida do dia falhou com "a pressão não subiu no tempo de espera" com a
-- bomba rodando os 6 min inteiros (~180 kW no Power_Meter_Pivo_3_11); a 2ª, com a linha cheia,
-- sobe em ~3 min. A TON recebe o "pivo cfg" novo na próxima partida (garantirConfig).
BEGIN;
UPDATE pivo_config
   SET sequencia = jsonb_set(sequencia, '{pressurizacao_s}', '600'::jsonb), updated_at = now()
 WHERE equipamento_id = 'cmltz24sa029ojq563z1h9u1l'
   AND (sequencia->>'pressurizacao_s')::int = 360;
SELECT trim(equipamento_id), sequencia FROM pivo_config WHERE equipamento_id = 'cmltz24sa029ojq563z1h9u1l';
COMMIT;
