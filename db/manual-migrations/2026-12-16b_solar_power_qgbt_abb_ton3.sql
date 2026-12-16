-- UFV SOLAR POWER (unidade cmhcfvf5k0001jqo8nff75bcv) — QGBT 1250 A / 800 VCA com ABB Emax 2 E1.2N 1250 (6Q1).
-- Pedido do usuário em 16/12/2026: trocar a TON1 (só leitura) por TON3 (relés) e deixar IO + unifilar configurados.
--   * Leitura do Ekip: TON3 → RS485 → nó "Rele" (catálogo abb-emax2), status → DJ 52.1 do unifilar.
--   * Comando: relés da TON3 nos bornes X3 do painel (projeto AJEL pág. 7), pulso 1 s:
--       RL1 → X3:1-2 "Liga disjuntor"   → ponto "52.1 Fechar"
--       RL2 → X3:3-4 "Desliga disjuntor" → ponto "52.1 Abrir"
--     (YO/YC ~300 VA de pico < 100 ms em 220 VCA ≈ 1,4 A; relé MKB-1M-05 5 A/250 VCA; ABB pede pulso ≥ 100 ms)
-- Replica o que fariam: save do diagrama (iot_projetos + iot_componentes + espelho modbus_bi),
-- modal "Configurar BOs" da TON (ton_bo + espelho ton_bo) e cadastro do equipamento.
BEGIN;

-- 1) TON: modelo TON1 → TON3 (6 relés). Mesmo ativo/tópico; nome acompanha o modelo.
UPDATE equipamentos SET tipo_equipamento = 'TON3', automacao = true, nome = 'TON3', updated_at = now()
 WHERE id = 'dd6425c80463c4e0a3230045a9';
UPDATE iot_componentes
   SET tipo = 'ton3', props = props || '{"name":"TON3","ota_hostname":"TON3"}'::jsonb, updated_at = now()
 WHERE id = '5848a5e9f51c2dc4b5c8151208';

-- 2) Nó do relé ABB: status do DJ → pontos do 52.1.
UPDATE iot_componentes
   SET props = props || '{"io_config":{"bi":{
         "dj_aberto":  {"ponto_id":"cmr41ik9s2ws2jqjcjxvcndgv","equipamento_id":"cmr415xls2whujqjcgqf4y890"},
         "dj_fechado": {"ponto_id":"cmr41ik9u2ws4jqjc6jqmfein","equipamento_id":"cmr415xls2whujqjcgqf4y890"},
         "dj_trip":    {"ponto_id":"cmr41ik9x2ws6jqjcrviwztv8","equipamento_id":"cmr415xls2whujqjcgqf4y890"}}}}'::jsonb,
       updated_at = now()
 WHERE id = 'e31b450514b07ac18b023c27b2';

-- 3) Diagrama (JSON do editor) com as mesmas mudanças (c4 = TON, c22 = relé).
UPDATE iot_projetos p
   SET diagrama = jsonb_set(p.diagrama, '{components}', (
         SELECT jsonb_agg(
           CASE c->>'id'
             WHEN 'c4'  THEN jsonb_set(c || '{"type":"ton3"}'::jsonb, '{props}', (c->'props') || '{"name":"TON3","ota_hostname":"TON3"}'::jsonb)
             WHEN 'c22' THEN jsonb_set(c, '{props,io_config}', (SELECT props->'io_config' FROM iot_componentes WHERE id = 'e31b450514b07ac18b023c27b2'))
             ELSE c END ORDER BY ord)
         FROM jsonb_array_elements(p.diagrama->'components') WITH ORDINALITY AS t(c, ord))),
       updated_at = now()
 WHERE id = '221e0e5000a4169e5043e26c1a';

-- 4) Espelho modbus_bi (o que resyncProjetoModbus faz no save).
DELETE FROM iot_vinculos WHERE fonte_tipo = 'modbus_bi' AND fonte_equipamento_id = '566fb3db282a3149889a1fb9a9';
INSERT INTO iot_vinculos (id, equipamento_ponto_id, fonte_tipo, fonte_equipamento_id, sinal, papel, params, ativo, origem) VALUES
  (substr(md5(random()::text), 1, 26), 'cmr41ik9s2ws2jqjcjxvcndgv', 'modbus_bi', '566fb3db282a3149889a1fb9a9', 'dj_aberto',  'aberto',  '{}', true, 'mirror'),
  (substr(md5(random()::text), 1, 26), 'cmr41ik9u2ws4jqjc6jqmfein', 'modbus_bi', '566fb3db282a3149889a1fb9a9', 'dj_fechado', 'fechado', '{}', true, 'mirror'),
  (substr(md5(random()::text), 1, 26), 'cmr41ik9x2ws6jqjcrviwztv8', 'modbus_bi', '566fb3db282a3149889a1fb9a9', 'dj_trip',    NULL,      '{}', true, 'mirror');

-- 5) Relés da TON3 → comandos do 52.1 (pulso 1000 ms) + espelho ton_bo.
INSERT INTO ton_bo (id, ton_id, bo_numero, equipamento_ponto_id, pulso_ms, ativo, created_at, updated_at) VALUES
  (substr(md5(random()::text), 1, 26), 'dd6425c80463c4e0a3230045a9', 1, 'cmr41ik9p2ws0jqjctwgbgaz4', 1000, true, now(), now()),
  (substr(md5(random()::text), 1, 26), 'dd6425c80463c4e0a3230045a9', 2, 'cmr41ik9c2wryjqjcpuig09ng', 1000, true, now(), now());
DELETE FROM iot_vinculos WHERE fonte_tipo = 'ton_bo' AND fonte_equipamento_id = 'dd6425c80463c4e0a3230045a9';
INSERT INTO iot_vinculos (id, equipamento_ponto_id, fonte_tipo, fonte_equipamento_id, canal, params, ativo, origem) VALUES
  (substr(md5(random()::text), 1, 26), 'cmr41ik9p2ws0jqjctwgbgaz4', 'ton_bo', 'dd6425c80463c4e0a3230045a9', 1, '{"pulso_ms":1000}', true, 'mirror'),
  (substr(md5(random()::text), 1, 26), 'cmr41ik9c2wryjqjcpuig09ng', 'ton_bo', 'dd6425c80463c4e0a3230045a9', 2, '{"pulso_ms":1000}', true, 'mirror');

-- 6) DJ 52.1 = o Emax 2 do QGBT (estava como Schneider).
UPDATE equipamentos SET fabricante = 'ABB', modelo = 'Emax 2 E1.2N 1250 (Ekip Touch LSI)', updated_at = now()
 WHERE id = 'cmr415xls2whujqjcgqf4y890';

COMMIT;
