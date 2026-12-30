-- Lab PIV-01 com o mesmo perfil do Pivô 11 (painel Fockink Supremo), pedido do usuário 30/12/2026:
--   * pivo_config.parametros.painel_modelo = 'fockink_supremo';
--   * ponto de comando Pivo_ligado (K5, libera parte aérea) na BO07 da TON4v2, ON/OFF (pulso 0) — igual ao campo.
-- Gravação da TON4v2 leva o perfil + BO07 na configuração embutida (14º/15º args do pivo cfg).
-- Atenção na bancada: o NC do RL7 está na BI02 (tensão) — ligar o K5 derruba a tensão simulada.
BEGIN;
UPDATE pivo_config SET parametros = COALESCE(parametros, '{}'::jsonb) || '{"painel_modelo":"fockink_supremo"}'::jsonb
 WHERE equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v';

CREATE TEMP TABLE _n ON COMMIT DROP AS
  SELECT substr(md5(random()::text || clock_timestamp()::text), 1, 26)::bpchar AS ponto,
         substr(md5(random()::text || clock_timestamp()::text || 'bo'), 1, 26)::bpchar AS bo;
INSERT INTO equipamento_pontos (id, equipamento_id, tipo, nome, ordem, ativo, created_at, updated_at)
SELECT ponto, 'cmx66v8mv2zrvjqrz3tfiba5v', 'comando', 'Pivo_ligado', 7, true, now(), now() FROM _n
 WHERE NOT EXISTS (SELECT 1 FROM equipamento_pontos WHERE equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v' AND nome = 'Pivo_ligado' AND deleted_at IS NULL);
INSERT INTO ton_bo (id, ton_id, bo_numero, equipamento_ponto_id, pulso_ms, ativo)
SELECT bo, 'f435b9cb4550ca70aed193f217', 7, ponto, 0, true FROM _n
 WHERE EXISTS (SELECT 1 FROM equipamento_pontos WHERE id = (SELECT ponto FROM _n));

SELECT parametros->>'painel_modelo' FROM pivo_config WHERE equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v';
SELECT p.nome, trim(b.ton_id), b.bo_numero, b.pulso_ms FROM equipamento_pontos p JOIN ton_bo b ON b.equipamento_ponto_id = p.id
 WHERE p.equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v' AND p.nome = 'Pivo_ligado';
COMMIT;
