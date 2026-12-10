-- Pivô 11: tira o ponto "Bombeamento" da BO1 da TON4-3 (pedido do usuário 10/12/2026).
-- Motivo: com um comando do pivô na TON4-3 e os demais na TON4v2, a calibração do encoder
-- (e a execução na TON) recusa: "comandos do pivô em mais de uma TON".
-- Efeito: o Pivô 11 deixa de comandar a bomba pela TON4-3 até religar (ponto fica sem BO).
-- A BO1 da TON4-3 fica livre. bombeamento jsonb legado (ton_id/bo_liga) não é alterado.
BEGIN;
UPDATE ton_bo SET equipamento_ponto_id = NULL, updated_at = now()
 WHERE id = 'cmqgx0o5j3zykjqvswr1m0il6' AND ton_id = 'cmqgntgwc3t64jqvsy389wob1'
   AND bo_numero = 1 AND equipamento_ponto_id = '84b812ea589ed04a327ef45774';
UPDATE iot_vinculos SET deleted_at = now(), ativo = false, updated_at = now()
 WHERE id = '3aea2a48eb80f2968b69215525' AND equipamento_ponto_id = '84b812ea589ed04a327ef45774'
   AND fonte_tipo = 'ton_bo' AND deleted_at IS NULL;
SELECT e.nome ton, b.bo_numero, p.nome ponto FROM ton_bo b JOIN equipamentos e ON e.id=b.ton_id
  LEFT JOIN equipamento_pontos p ON p.id=b.equipamento_ponto_id
 WHERE b.deleted_at IS NULL AND (b.ton_id='cmqgntgwc3t64jqvsy389wob1' OR p.equipamento_id='cmltz24sa029ojq563z1h9u1l') ORDER BY 1,2;
COMMIT;
