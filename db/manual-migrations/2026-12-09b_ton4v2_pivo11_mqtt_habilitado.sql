-- 09/12/2026 — complemento de 2026-12-09_pivos1a3_macs_ton2_ton4v2.sql: o TON4v2 do Pivô 11 ganhou
-- MAC + tópico de satélite, mas ficou com mqtt_habilitado = false -> o reconcile do backend não
-- assinava OLI/GO/CHIMARRAO/BOMBAS/satellite/98:A3:16:EB:E1:A0 (BIs/encoder não apareciam online).
BEGIN;
UPDATE equipamentos SET mqtt_habilitado = true, updated_at = now()
 WHERE id = 'd9f86e8ef27b4dcd3f10c53d18' AND mqtt_habilitado = false
   AND topico_mqtt = 'OLI/GO/CHIMARRAO/BOMBAS/satellite/98:A3:16:EB:E1:A0';
SELECT id, nome, mqtt_habilitado, topico_mqtt FROM equipamentos WHERE id = 'd9f86e8ef27b4dcd3f10c53d18';
COMMIT;
