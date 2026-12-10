-- REVERTE 2026-12-10_pivo11_bombeamento_fora_ton4_3.sql: a BO1 da TON4-3 continua sendo o
-- "Bombeamento" do Pivô 11 (liga a bomba e atua segurança). O problema era só a trava da calibração.
BEGIN;
UPDATE ton_bo SET equipamento_ponto_id = '84b812ea589ed04a327ef45774', updated_at = now()
 WHERE id = 'cmqgx0o5j3zykjqvswr1m0il6' AND ton_id = 'cmqgntgwc3t64jqvsy389wob1'
   AND bo_numero = 1 AND equipamento_ponto_id IS NULL;
UPDATE iot_vinculos SET deleted_at = NULL, ativo = true, updated_at = now()
 WHERE id = '3aea2a48eb80f2968b69215525' AND equipamento_ponto_id = '84b812ea589ed04a327ef45774';
SELECT e.nome ton, b.bo_numero, b.pulso_ms, b.ativo, p.nome ponto FROM ton_bo b JOIN equipamentos e ON e.id=b.ton_id
  LEFT JOIN equipamento_pontos p ON p.id=b.equipamento_ponto_id WHERE b.id='cmqgx0o5j3zykjqvswr1m0il6';
SELECT id, ativo, deleted_at FROM iot_vinculos WHERE id='3aea2a48eb80f2968b69215525';
COMMIT;
