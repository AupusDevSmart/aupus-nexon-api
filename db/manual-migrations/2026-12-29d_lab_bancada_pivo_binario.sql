-- Lab - NexON, bancada do pivô no LoRa binário (29/12/2026, pedido do usuário: "deixe a topologia e o unifilar
-- do lab pronta pra eu descarregar firmware").
--
-- 1) O PIV-01 do unifilar (cmx66v8mv…, recriado em 02/12 por copiar/colar) está VAZIO; os 13 pontos, os vínculos
--    BO/BI da TON4, a config e a calibração ficaram no PIV-01 antigo (cmvuy3l1…, excluído em 02/12).
--    Move pontos + config + calibração para o do unifilar. O histórico (sequências, logs) fica no antigo.
-- 2) A placa da bancada é TON4 V1 (só BI1–6): o ponto Remoto (BI07, só na V2) fica INATIVO — senão a chave
--    leria LOCAL e o NexON recusaria ligar.
-- 3) Diagrama "Bancada": nó Pivô → PIV-01 do unifilar; TON4v2 → ton4 (V1); LoRa binário nas duas TONs,
--    endereço 1 na satélite.
BEGIN;

CREATE TABLE IF NOT EXISTS bkp_20261229_lab_bancada_diagrama AS
  SELECT * FROM iot_projetos WHERE id = '9ef55b08099e4cba11875f137c';
CREATE TABLE IF NOT EXISTS bkp_20261229_lab_bancada_pontos AS
  SELECT * FROM equipamento_pontos WHERE equipamento_id IN ('cmvuy3l1i7jx5jq9z7secirve', 'cmx66v8mv2zrvjqrz3tfiba5v');
CREATE TABLE IF NOT EXISTS bkp_20261229_lab_bancada_config AS
  SELECT * FROM pivo_config WHERE equipamento_id IN ('cmvuy3l1i7jx5jq9z7secirve', 'cmx66v8mv2zrvjqrz3tfiba5v');
CREATE TABLE IF NOT EXISTS bkp_20261229_lab_bancada_cal AS
  SELECT * FROM calibracao_angulo WHERE equipamento_id IN ('cmvuy3l1i7jx5jq9z7secirve', 'cmx66v8mv2zrvjqrz3tfiba5v');
CREATE TABLE IF NOT EXISTS bkp_20261229_lab_bancada_tonbi AS
  SELECT * FROM ton_bi WHERE ton_id = 'f435b9cb4550ca70aed193f217';

-- 1) pontos, config, calibração → PIV-01 do unifilar
UPDATE equipamento_pontos SET equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v', updated_at = now()
 WHERE equipamento_id = 'cmvuy3l1i7jx5jq9z7secirve' AND deleted_at IS NULL;

INSERT INTO pivo_config (equipamento_id, bloqueio_ponta, reservado, motobomba_equipamento_id, updated_at, updated_by, bombeamento, sequencia, parametros)
SELECT 'cmx66v8mv2zrvjqrz3tfiba5v', bloqueio_ponta, reservado, motobomba_equipamento_id, now(), updated_by, bombeamento, sequencia, parametros
  FROM pivo_config WHERE equipamento_id = 'cmvuy3l1i7jx5jq9z7secirve'
ON CONFLICT (equipamento_id) DO NOTHING;

UPDATE calibracao_angulo SET equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v'
 WHERE equipamento_id = 'cmvuy3l1i7jx5jq9z7secirve';

-- 2) Remoto (BI07) inativo na TON4 V1
UPDATE ton_bi b SET ativo = false, updated_at = now()
  FROM equipamento_pontos p
 WHERE p.id = b.equipamento_ponto_id AND b.ton_id = 'f435b9cb4550ca70aed193f217' AND b.deleted_at IS NULL
   AND p.tipo = 'status' AND lower(p.nome) LIKE '%remot%';

-- 3) diagrama
UPDATE iot_projetos SET updated_at = now(), diagrama = jsonb_set(diagrama, '{components}', (
  SELECT jsonb_agg(CASE c->>'id'
    WHEN 'c63'  THEN jsonb_set(c, '{props,equipamento_id}', '"cmx66v8mv2zrvjqrz3tfiba5v"')
    WHEN 'c91'  THEN jsonb_set(c, '{type}', '"ton4"')
                     || jsonb_build_object('props', (c->'props') || '{"name":"TON4","ota_hostname":"TON4","lora_protocolo":"binario","lora_endereco":1}'::jsonb)
    WHEN 'c105' THEN jsonb_set(c, '{props,lora_protocolo}', '"binario"')
    ELSE c END ORDER BY ord)
  FROM jsonb_array_elements(diagrama->'components') WITH ORDINALITY AS x(c, ord)))
 WHERE id = '9ef55b08099e4cba11875f137c';

UPDATE equipamentos SET nome = 'TON4', updated_at = now() WHERE id = 'f435b9cb4550ca70aed193f217';

-- conferência
SELECT 'pontos no PIV-01 do unifilar' AS o, count(*)::text FROM equipamento_pontos WHERE equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v' AND deleted_at IS NULL
UNION ALL SELECT 'config', count(*)::text FROM pivo_config WHERE equipamento_id = 'cmx66v8mv2zrvjqrz3tfiba5v'
UNION ALL SELECT 'BIs ativos TON4', count(*)::text FROM ton_bi WHERE ton_id = 'f435b9cb4550ca70aed193f217' AND deleted_at IS NULL AND ativo
UNION ALL SELECT 'BOs ativos TON4', count(*)::text FROM ton_bo WHERE ton_id = 'f435b9cb4550ca70aed193f217' AND deleted_at IS NULL AND ativo
UNION ALL SELECT 'nós', string_agg(c->>'id' || ':' || (c->>'type') || ':' || coalesce(c->'props'->>'lora_protocolo', '-') || ':' || coalesce(c->'props'->>'lora_endereco', '-') || ':' || coalesce(c->'props'->>'equipamento_id', '-'), ' | ')
  FROM iot_projetos, jsonb_array_elements(diagrama->'components') c WHERE id = '9ef55b08099e4cba11875f137c';

COMMIT;
