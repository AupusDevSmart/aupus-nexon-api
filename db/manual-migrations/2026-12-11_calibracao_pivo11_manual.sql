-- Pivô 11 (Fockink Supremo): calibração do ângulo forçada (11/12/2026).
-- A tela exige leitura feita na hora, e a TON não respondia pelo LoRa quando as coordenadas foram
-- tiradas. Par usado: leitura 352 (RS485, serial da TON, 10/12 ~18:51) + coordenadas da última
-- torre naquele momento (rascunho da tela). Sentido: direita/Avanço → encoder diminui (6→2 às 13:39
-- e 352→346 nas partidas de Avanço) ⇒ sentido −1 ("aumenta = anti-horário").
-- az = 132.52°, raio 383 m, zero = 124.52, invertido = true (contas de pivo-calibracao.util).
BEGIN;
UPDATE calibracao_angulo SET ativa = false, desativada_em = now(), motivo_desativacao = 'Nova calibração (manual)'
 WHERE equipamento_id = 'cmltz24sa029ojq563z1h9u1l' AND ativa;
INSERT INTO calibracao_angulo
  (id, equipamento_id, bruto_cal, sentido, centro_lat, centro_lon, ponta_lat, ponta_lon, az_cal,
   resolucao, zero, encoder_equipamento_id, leituras, origem, usuario_id, criado_em, ativa)
VALUES
  ('pivo11calmanual20261211aa', 'cmltz24sa029ojq563z1h9u1l', 352, -1, -14.829586, -47.716652, -14.831912, -47.714028, 132.52,
   360, 124.52, 'c6d68b96fa5a26d6d831ba4f56', '[352]'::jsonb, 'manual', NULL, now(), true);
UPDATE pivo_config SET parametros = COALESCE(parametros, '{}'::jsonb) || '{"correcao_angulo_zero":124.52,"encoder_invertido":true}'::jsonb, updated_at = now()
 WHERE equipamento_id = 'cmltz24sa029ojq563z1h9u1l';
COMMIT;
