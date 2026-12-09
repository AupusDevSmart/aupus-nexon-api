-- 09/12/2026 — Chimarrão bombeamento, projeto IoT "Pivos 1 a 3" (d7976de5b2d58d62b38e836035).
-- Pedido do usuário (troca da mestre):
--  1) Nó TON2 do diagrama ainda com o MAC da mestre antiga (98:A3:16:EB:D4:20); o equipamento
--     TON2-1 já está com 98:A3:16:EB:34:FC. As rotas LoRa das satélites saem do nó → corrige as
--     DUAS cópias (iot_componentes.props + iot_projetos.diagrama).
--  2) TON4v2 do Pivô 11 (placa 98:A3:16:EB:E1:A0) sem MAC; o MAC estava preso no TON4v2 da
--     bancada (AUPUS/BANCADA). Libera na bancada e grava no TON4v2 do pivô (+ tópico de satélite).
BEGIN;

-- 1) TON2: MAC novo no nó (2 cópias)
UPDATE iot_componentes
   SET props = jsonb_set(props, '{mac_address}', '"98:A3:16:EB:34:FC"'), updated_at = now()
 WHERE id = 'd748efc42e42750363a6918253' AND props->>'mac_address' = '98:A3:16:EB:D4:20';

UPDATE iot_projetos p
   SET diagrama = jsonb_set(p.diagrama, ARRAY['components', x.idx::text, 'props', 'mac_address'], '"98:A3:16:EB:34:FC"'),
       updated_at = now()
  FROM (SELECT ord - 1 AS idx FROM iot_projetos, jsonb_array_elements(diagrama->'components') WITH ORDINALITY a(c, ord)
         WHERE id = 'd7976de5b2d58d62b38e836035' AND c->>'id' = 'c11'
           AND c->'props'->>'mac_address' = '98:A3:16:EB:D4:20') x
 WHERE p.id = 'd7976de5b2d58d62b38e836035';

-- 2) E1:A0: sai da bancada, vai pro TON4v2 do Pivô 11
UPDATE equipamentos SET mac_address = NULL, updated_at = now()
 WHERE id = 'f435b9cb4550ca70aed193f217' AND mac_address = '98:A3:16:EB:E1:A0';

UPDATE equipamentos
   SET mac_address = '98:A3:16:EB:E1:A0',
       topico_mqtt = 'OLI/GO/CHIMARRAO/BOMBAS/satellite/98:A3:16:EB:E1:A0',
       updated_at = now()
 WHERE id = 'd9f86e8ef27b4dcd3f10c53d18' AND mac_address IS NULL;

UPDATE iot_componentes
   SET props = jsonb_set(props, '{mac_address}', '"98:A3:16:EB:E1:A0"'), updated_at = now()
 WHERE id = '2f4af8d6e901be44370982dc06';

UPDATE iot_projetos p
   SET diagrama = jsonb_set(p.diagrama, ARRAY['components', x.idx::text, 'props', 'mac_address'], '"98:A3:16:EB:E1:A0"'),
       updated_at = now()
  FROM (SELECT ord - 1 AS idx FROM iot_projetos, jsonb_array_elements(diagrama->'components') WITH ORDINALITY a(c, ord)
         WHERE id = 'd7976de5b2d58d62b38e836035' AND c->>'id' = 'c52') x
 WHERE p.id = 'd7976de5b2d58d62b38e836035';

-- conferência
SELECT c->>'id', c->>'type', c->'props'->>'mac_address'
  FROM iot_projetos, jsonb_array_elements(diagrama->'components') c
 WHERE id = 'd7976de5b2d58d62b38e836035' AND c->>'type' ILIKE 'ton%';
SELECT id, props->>'name', props->>'mac_address' FROM iot_componentes
 WHERE id IN ('d748efc42e42750363a6918253', '2f4af8d6e901be44370982dc06');
SELECT id, nome, mac_address, topico_mqtt FROM equipamentos
 WHERE id IN ('f435b9cb4550ca70aed193f217', 'd9f86e8ef27b4dcd3f10c53d18', 'cmqgnuj3l3t68jqvsjpmd63z4');
COMMIT;
