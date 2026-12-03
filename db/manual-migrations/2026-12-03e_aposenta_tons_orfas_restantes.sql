-- Restantes: 5 TONs (Chimarrão 2× TON4v2 sem placa, San German 2× TON1, Posto TON3 de bancada) que saíram do diagrama ANTES do fix 0e66dcd e ficaram vivas
-- (OK do usuário 03/12: "o que for órfão antigo pode tirar"). Mesma operação que o save do diagrama faz agora.
-- Guarda: só aposenta se a TON NÃO aparece em nenhum diagrama ativo.
BEGIN;
CREATE TEMP TABLE _alvo ON COMMIT DROP AS
SELECT e.id FROM equipamentos e
 WHERE trim(e.id) IN ('80c09791d6838ec02a5de38579','82590ddd4e1b0089e49178bdae','0a4ab4f15937dd8483715a71a2',
                      'cmsem5qz551vooeek0odhfvgm','cmsem5qz5cp4p16hh79rk2hcw')
   AND e.deleted_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM iot_projetos p WHERE p.deleted_at IS NULL AND p.diagrama::text LIKE '%'||trim(e.id)||'%');
UPDATE ton_bo SET equipamento_ponto_id = NULL, ativo = false, deleted_at = now(), updated_at = now() WHERE ton_id IN (SELECT id FROM _alvo) AND deleted_at IS NULL;
UPDATE ton_bi SET equipamento_ponto_id = NULL, ativo = false, deleted_at = now(), updated_at = now() WHERE ton_id IN (SELECT id FROM _alvo) AND deleted_at IS NULL;
UPDATE ton_ai SET equipamento_ponto_id = NULL, ativo = false, deleted_at = now(), updated_at = now() WHERE ton_id IN (SELECT id FROM _alvo) AND deleted_at IS NULL;
UPDATE iot_vinculos SET ativo = false, deleted_at = now(), updated_at = now() WHERE fonte_equipamento_id IN (SELECT id FROM _alvo) AND deleted_at IS NULL;
UPDATE equipamentos SET deleted_at = now(), mac_address = NULL, topico_mqtt = NULL, mqtt_habilitado = false, updated_at = now()
 WHERE id IN (SELECT id FROM _alvo);
SELECT count(*) AS aposentadas FROM _alvo;
COMMIT;
