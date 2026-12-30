-- Lab/Bancada: TON2 (dae08d348c6fd9d732016d9834) volta para a placa que está na casa do Diego.
-- Em 29/12 19:31 UTC a gravação pela USB trocou 98:A3:16:EB:46:A8 -> 98:A3:16:EB:12:40 (TON2 local, SN 12).
-- Pedido do usuário em 30/12 para retestar o LoRa com a TON2 remota após a troca de antena.
BEGIN;
UPDATE equipamentos
   SET mac_address = '98:A3:16:EB:46:A8', updated_at = now()
 WHERE id = 'dae08d348c6fd9d732016d9834'::bpchar
   AND upper(trim(mac_address)) = '98:A3:16:EB:12:40';
SELECT id, nome, mac_address, topico_mqtt FROM equipamentos WHERE id = 'dae08d348c6fd9d732016d9834'::bpchar;
COMMIT;
