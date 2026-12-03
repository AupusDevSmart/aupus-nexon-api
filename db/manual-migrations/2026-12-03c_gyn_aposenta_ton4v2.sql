-- GYN COMERCIO: a TON4v2 (a5c00c…) foi excluída do diagrama ANTES do fix 0e66dcd, então ficou
-- viva com o DJ-MED Abrir/Fechar nas BO1/BO2. Mesma operação que o save do diagrama faz agora.
BEGIN;
UPDATE ton_bo SET equipamento_ponto_id = NULL, ativo = false, deleted_at = now(), updated_at = now() WHERE ton_id = 'a5c00c249620e8530efb3f9490' AND deleted_at IS NULL;
UPDATE ton_bi SET equipamento_ponto_id = NULL, ativo = false, deleted_at = now(), updated_at = now() WHERE ton_id = 'a5c00c249620e8530efb3f9490' AND deleted_at IS NULL;
UPDATE ton_ai SET equipamento_ponto_id = NULL, ativo = false, deleted_at = now(), updated_at = now() WHERE ton_id = 'a5c00c249620e8530efb3f9490' AND deleted_at IS NULL;
UPDATE iot_vinculos SET ativo = false, deleted_at = now(), updated_at = now() WHERE fonte_equipamento_id = 'a5c00c249620e8530efb3f9490' AND deleted_at IS NULL;
UPDATE equipamentos SET deleted_at = now(), mac_address = NULL, topico_mqtt = NULL, mqtt_habilitado = false, updated_at = now()
 WHERE id = 'a5c00c249620e8530efb3f9490' AND deleted_at IS NULL
   AND NOT EXISTS (SELECT 1 FROM iot_projetos p WHERE p.deleted_at IS NULL AND p.diagrama::text LIKE '%a5c00c249620e8530efb3f9490%');
COMMIT;
