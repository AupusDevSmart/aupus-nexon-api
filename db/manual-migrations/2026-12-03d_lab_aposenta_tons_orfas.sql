-- Lab - NexON: 10 TONs que saíram do diagrama ANTES do fix 0e66dcd e ficaram vivas
-- (OK do usuário 03/12: "lab é teste apenas"). Mesma operação que o save do diagrama faz agora.
-- Guarda: só aposenta se a TON NÃO aparece em nenhum diagrama ativo.
BEGIN;
CREATE TEMP TABLE _alvo ON COMMIT DROP AS
SELECT e.id FROM equipamentos e
 WHERE e.id IN ('9c8d026adeb44c77474b6a8979','02bfa92dcbce9657a9fb471a9a','828b22d36b85eda9951b0ed2ca',
                '280a4bad4c452ab3876489c674','442d8da28f1f401af61ffa0b3a','7a170837bb0556c4514564d155',
                '34660af95168ed0fb3d2886b71','a71855eebbb9eefb75213ab881','23fff1eea3da5d20e7d6b72d97',
                'b69c09c76fdfb905b25910fffa')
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
