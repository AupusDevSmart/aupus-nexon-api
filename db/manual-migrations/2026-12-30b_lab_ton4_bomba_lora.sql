-- Lab (projeto Bancada 9ef55b08…): bomba do PIV-01 numa TON4 V1 separada, igual ao Pivô 11 no campo.
-- Pedido do usuário 30/12: TON4 (V1) do bombeamento por LoRa binário — BO01 liga (mantida enquanto o
-- pivô quer água), BI01 = bomba ligada (fio BO01→BI01 na protoboard). BO02/BI02 ficam livres: o
-- protocolo binário não tem pulso de desligar (Parar = todas as BOs em 0).
--   1. Cadastro da TON (mesmos campos que o save do diagrama cria; satélite sem MAC = sem tópico).
--   2. Nó c108 'ton4' no diagrama, LoRa binário endereço 2, rádio ligado à TON2 (c105).
--   3. Ponto Bombeamento do PIV-01: TON4v2 BO01 → TON4-Bomba BO01 (ON/OFF, pulso 0).
--   4. Ponto de status Bomba_ligada no PIV-01 → TON4-Bomba BI01.
BEGIN;

CREATE TEMP TABLE _novo ON COMMIT DROP AS
  SELECT substr(md5(random()::text || clock_timestamp()::text), 1, 26)::bpchar AS ton,
         substr(md5(random()::text || clock_timestamp()::text || 'p'), 1, 26)::bpchar AS ponto,
         substr(md5(random()::text || clock_timestamp()::text || 'bi'), 1, 26)::bpchar AS bi;

-- 1. TON
INSERT INTO equipamentos (id, nome, classificacao, criticidade, tipo_equipamento, mqtt_habilitado, automacao,
                          topico_mqtt, unidade_id, tipo_equipamento_id, updated_at)
SELECT ton, 'TON4-Bomba', 'UC', '3', 'TON4', false, true, NULL,
       'cmkfs6jz100hd2f5wh5zcbqju', (SELECT id FROM tipos_equipamentos WHERE nome = 'TON' LIMIT 1), now()
  FROM _novo;

-- 2. Diagrama
UPDATE iot_projetos SET updated_at = now(), diagrama = jsonb_set(jsonb_set(jsonb_set(diagrama,
    '{components}', (diagrama->'components') || jsonb_build_array(jsonb_build_object(
      'id', 'c108', 'type', 'ton4', 'x', 760, 'y', 120,
      'props', jsonb_build_object('name', 'TON4-Bomba', 'ota_hostname', 'TON4BOMBA',
        'lora_protocolo', 'binario', 'lora_endereco', 2, 'mqtt_topic_base', 'AUPUS/BANCADA',
        'equipamento_id', (SELECT trim(ton) FROM _novo))))),
    '{connections}', (diagrama->'connections') || '[{"id":"conn109","from":{"port":"right","componentId":"c105"},"to":{"port":"left","componentId":"c108"},"style":"lora_radio"}]'::jsonb),
    '{nextId}', '110')
 WHERE id = '9ef55b08099e4cba11875f137c'
   AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(diagrama->'components') c WHERE c->>'id' = 'c108');

-- 3. Bombeamento do PIV-01 vai para a BO01 da TON4-Bomba
UPDATE ton_bo SET ton_id = (SELECT ton FROM _novo), bo_numero = 1, pulso_ms = 0, ativo = true, updated_at = now()
 WHERE equipamento_ponto_id = 'cmw287o16003pjqtn7cjcjpg6' AND deleted_at IS NULL;

-- 4. Bomba_ligada (status) na BI01 da TON4-Bomba
INSERT INTO equipamento_pontos (id, equipamento_id, tipo, nome, ordem, ativo, created_at, updated_at)
SELECT ponto, 'cmx66v8mv2zrvjqrz3tfiba5v', 'status', 'Bomba_ligada', 8, true, now(), now() FROM _novo;
INSERT INTO ton_bi (id, ton_id, bi_numero, equipamento_ponto_id, invertido, ativo)
SELECT bi, ton, 1, ponto, false, true FROM _novo;

SELECT e.id, e.nome, e.tipo_equipamento FROM equipamentos e JOIN _novo n ON e.id = n.ton;
SELECT p.nome, p.tipo, trim(b.ton_id) bo_ton, b.bo_numero, b.pulso_ms, trim(i.ton_id) bi_ton, i.bi_numero
  FROM equipamento_pontos p
  LEFT JOIN ton_bo b ON b.equipamento_ponto_id = p.id AND b.deleted_at IS NULL
  LEFT JOIN ton_bi i ON i.equipamento_ponto_id = p.id AND i.deleted_at IS NULL
 WHERE p.equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v' AND p.nome IN ('Bombeamento', 'Bomba_ligada');
SELECT c->>'id', c->>'type', c->'props'->>'name', c->'props'->>'lora_endereco'
  FROM iot_projetos, jsonb_array_elements(diagrama->'components') c
 WHERE id = '9ef55b08099e4cba11875f137c' AND c->>'id' = 'c108';
COMMIT;
