-- Lab - NexON: a placa da bancada é TON4 V2 (não V1, como assumido na 2026-12-29d). Volta o nó c91 para
-- ton4v2 (mantém LoRa binário + endereço 1). O Remoto (BI07) segue inativo até ter fio na entrada 7.
BEGIN;
UPDATE iot_projetos SET updated_at = now(), diagrama = jsonb_set(diagrama, '{components}', (
  SELECT jsonb_agg(CASE WHEN c->>'id' = 'c91'
      THEN jsonb_set(c, '{type}', '"ton4v2"') || jsonb_build_object('props', (c->'props') || '{"name":"TON4v2","ota_hostname":"TON4V2"}'::jsonb)
      ELSE c END ORDER BY ord)
  FROM jsonb_array_elements(diagrama->'components') WITH ORDINALITY AS x(c, ord)))
 WHERE id = '9ef55b08099e4cba11875f137c';
UPDATE equipamentos SET nome = 'TON4v2', updated_at = now() WHERE id = 'f435b9cb4550ca70aed193f217';
SELECT c->>'id', c->>'type', c->'props'->>'lora_protocolo', c->'props'->>'lora_endereco'
  FROM iot_projetos, jsonb_array_elements(diagrama->'components') c WHERE id = '9ef55b08099e4cba11875f137c' AND c->>'id' = 'c91';
COMMIT;
